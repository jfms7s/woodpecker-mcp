import { z } from 'zod';
import { hasStatus } from '../http/errors.js';
import { defineTool, type ToolDefinition } from '../mcp/types.js';
import type { WoodpeckerClient } from './client.js';
import { confirmInput, pipelineInput, repoInput } from './inputs.js';
import { loadPipeline } from './pipelines.js';
import { RELEASE_TAG_PATTERN, defaultBranchOf, previewRelease, releaseMessage } from './release.js';
import type { RepoResolver } from './repos.js';
import { summarisePipeline } from './shape.js';
import { PIPELINE_STATUSES, RELEASE_VARIABLE, type WpPipeline, type WpRepo } from './types.js';

const WRITE = { readOnlyHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { ...WRITE, destructiveHint: true, idempotentHint: false } as const;
const DESTRUCTIVE_IDEMPOTENT = { ...WRITE, destructiveHint: true, idempotentHint: true } as const;

/** One pipeline plus the confirm flag that gates the risky actions. */
const CONFIRMED_PIPELINE_INPUT = { ...pipelineInput, confirm: confirmInput };

/** Events that build the repo's own code. A pull request event, or one this server doesn't know, is not here. */
const OWN_CODE_EVENTS: ReadonlySet<string> = new Set(['push', 'tag', 'release', 'deployment', 'cron', 'manual']);
/** Every known status except `blocked` and `declined`, the two that say the pipeline was not approved. */
const RESTARTABLE_STATUSES: ReadonlySet<string> = new Set(
  PIPELINE_STATUSES.filter((status) => status !== 'blocked' && status !== 'declined'),
);

/** Woodpecker sends `from_fork` only when true (`omitempty`), so absent means no; any other value counts as a fork. */
function isFromFork(found: WpPipeline): boolean {
  return found.from_fork !== undefined && found.from_fork !== false;
}

/**
 * With `require_approval: all_events` any event but these two can be `blocked` (server/pipeline/gated.go, v3.19.0).
 * Canceling it then leaves `canceled` or `killed` with no start time; a failed config fetch leaves `error` with one.
 * Nothing else in the API tells such a run from an approved one (`reviewed` is copied to restarts, even of a
 * declined run).
 */
function mayHaveLeftBlockedUnapproved(found: WpPipeline): boolean {
  if (found.event === 'manual' || found.event === 'cron') return false;
  if (found.status === 'error') return true;
  return (found.status === 'canceled' || found.status === 'killed') && !found.started;
}

/** A restart does not ask for approval again, so anything that may never have been approved needs confirm. */
function mayBeUnapproved(found: WpPipeline): boolean {
  return (
    !RESTARTABLE_STATUSES.has(found.status) ||
    !OWN_CODE_EVENTS.has(found.event) ||
    isFromFork(found) ||
    mayHaveLeftBlockedUnapproved(found)
  );
}

/** Woodpecker answers 500, not 404, for a branch that doesn't exist (the poller's finding on 3.18.1). */
async function trigger(
  start: () => Promise<WpPipeline | undefined>,
  repo: WpRepo,
  branch: string,
): Promise<WpPipeline | undefined> {
  try {
    return await start();
  } catch (error) {
    if (hasStatus(error, 404)) {
      throw new Error(`Woodpecker answered 404: branch "${branch}" was not found in ${repo.full_name}.`);
    }
    if (hasStatus(error, 500)) {
      throw new Error(
        `Woodpecker answered 500 for branch "${branch}" in ${repo.full_name}; the branch may not exist (Woodpecker answers 500 for a missing branch).`,
      );
    }
    throw error;
  }
}

function notStarted(repo: WpRepo, what: string) {
  return {
    started: false,
    message: `No workflow in ${repo.full_name} runs on a manual event for ${what}; nothing was started.`,
  };
}

async function requireBlocked(client: WoodpeckerClient, repo: WpRepo, number: number): Promise<WpPipeline> {
  const found = await loadPipeline(client, repo, number);
  if (found.status !== 'blocked') {
    throw new Error(`Pipeline ${number} in ${repo.full_name} is ${found.status}, not waiting for approval.`);
  }
  return found;
}

/**
 * What approving or restarting `found` would run. For pull request events Woodpecker stores the target (base)
 * branch in `branch`; the source is only in `refspec` ("source:target"), so the preview labels it `targetBranch`
 * there.
 */
function describeRun(repo: WpRepo, found: WpPipeline) {
  const { branch, ...summary } = summarisePipeline(found);
  const pullRequest = found.event?.startsWith('pull_request') === true;
  const fromFork = isFromFork(found);
  const what = pullRequest
    ? `a pull request into target branch ${branch}${found.refspec ? ` (refspec ${found.refspec})` : ''}`
    : `a ${found.event} pipeline on branch ${branch}`;
  return {
    pipeline: {
      ...summary,
      ...(pullRequest ? { targetBranch: branch } : { branch }),
      ...(found.refspec ? { refspec: found.refspec } : {}),
      fromFork,
      ...(found.forge_url ? { forgeUrl: found.forge_url } : {}),
      message: found.message,
      ref: found.ref,
    },
    subject:
      `Pipeline ${found.number} is ${what}. ` +
      (fromFork ? `Its code comes from a fork, not from ${repo.full_name}. ` : ''),
    config: `its config (from commit ${found.commit.slice(0, 8)} by ${found.author}) on the cluster with ${repo.full_name}'s secrets`,
  };
}

function previewApproval(repo: WpRepo, blocked: WpPipeline) {
  const { pipeline, subject, config } = describeRun(repo, blocked);
  return {
    approved: false,
    confirmRequired: true,
    repo: repo.full_name,
    pipeline,
    note: `Nothing was approved. ${subject}Approving runs ${config}. Call again with confirm=true to approve it.`,
  };
}

/** A release, an unapproved pipeline, or both: the preview then carries what each of the two has to say. */
async function previewRestart(
  client: WoodpeckerClient,
  repo: WpRepo,
  original: WpPipeline,
  tag: string | undefined,
) {
  if (original.status === 'blocked') {
    const { pipeline, subject } = describeRun(repo, original);
    return {
      started: false,
      repo: repo.full_name,
      pipeline,
      note:
        `Nothing was started. ${subject}It is blocked, waiting for approval, and Woodpecker refuses to restart ` +
        'a blocked pipeline. Use woodpecker_approve_pipeline instead; it previews what would run first.',
    };
  }
  const release = tag === undefined ? undefined : await previewRelease(client, repo, tag, original);
  if (!mayBeUnapproved(original)) return release;
  const { pipeline, subject, config } = describeRun(repo, original);
  const warning =
    `${subject}Its status is ${original.status} and it may never have been approved. ` +
    `Restarting runs ${config}, and Woodpecker does not ask for approval again.`;
  return {
    ...release,
    started: false,
    confirmRequired: true,
    repo: repo.full_name,
    pipeline,
    note: release
      ? `${release.note} ${warning}`
      : `Nothing was started. ${warning} Call again with confirm=true to restart it.`,
  };
}

export function createWriteTools(client: WoodpeckerClient, repos: RepoResolver): ToolDefinition[] {
  return [
    defineTool({
      name: 'woodpecker_start_pipeline',
      description:
        'Start a manual pipeline on the head of a branch: the same run the poller starts for a new commit. No variables are passed; use woodpecker_start_release for a release.',
      inputSchema: { repo: repoInput, branch: z.string().min(1).describe('Branch to build') },
      annotations: { ...WRITE, destructiveHint: false, idempotentHint: false },
      handler: async ({ repo, branch }) => {
        const target = await repos.resolve(repo);
        const started = await trigger(() => client.createPipeline(target.id, { branch }), target, branch);
        return started
          ? { started: true, pipeline: summarisePipeline(started) }
          : notStarted(target, `branch "${branch}"`);
      },
    }),
    defineTool({
      name: 'woodpecker_restart_pipeline',
      description:
        "Re-run a whole pipeline on the same commit with its original variables. Without confirm=true this only previews a release (a pipeline that carried RELEASE_TAG) or a pipeline that may never have been approved: a pull request, one from a fork, a declined or blocked one, one (other than manual or cron) that errored, or that was canceled or killed before it started, or one with a status or event this server doesn't know. Woodpecker refuses to restart a blocked pipeline; approve it instead.",
      inputSchema: CONFIRMED_PIPELINE_INPUT,
      annotations: DESTRUCTIVE,
      handler: async ({ repo, number, confirm }) => {
        const target = await repos.resolve(repo);
        const original = await loadPipeline(client, target, number);
        // Woodpecker serialises variables with `omitempty` (server/model/pipeline.go, v3.19.0): an absent
        // `variables` means the run had none, so it is not a release. A release always carries RELEASE_TAG.
        const tag = original.variables?.[RELEASE_VARIABLE];
        if (!confirm && (tag !== undefined || mayBeUnapproved(original))) {
          return { restartOf: number, ...(await previewRestart(client, target, original, tag)) };
        }
        const restarted = await client.restartPipeline(target.id, number);
        return restarted
          ? { started: true, restartOf: number, pipeline: summarisePipeline(restarted) }
          : {
              started: false,
              restartOf: number,
              message: `Woodpecker started nothing for pipeline ${number} in ${target.full_name}: no workflow matched.`,
            };
      },
    }),
    defineTool({
      name: 'woodpecker_cancel_pipeline',
      description: 'Cancel a pending or running pipeline.',
      inputSchema: pipelineInput,
      annotations: DESTRUCTIVE_IDEMPOTENT,
      handler: async ({ repo, number }) => {
        const target = await repos.resolve(repo);
        const current = await loadPipeline(client, target, number);
        await client.cancelPipeline(target.id, number);
        return { canceled: true, repo: target.full_name, number, previousStatus: current.status };
      },
    }),
    defineTool({
      name: 'woodpecker_approve_pipeline',
      description:
        "Approve a pipeline that is blocked waiting for approval, so it runs its config on the cluster with the repo's secrets. Without confirm=true this only previews the blocked pipeline (event, author, commit, message, branch, and for a pull request its target branch, refspec and whether it comes from a fork) and approves nothing.",
      inputSchema: CONFIRMED_PIPELINE_INPUT,
      annotations: DESTRUCTIVE,
      handler: async ({ repo, number, confirm }) => {
        const target = await repos.resolve(repo);
        const blocked = await requireBlocked(client, target, number);
        if (!confirm) return previewApproval(target, blocked);
        const approved = await client.approvePipeline(target.id, number);
        return { approved: true, pipeline: summarisePipeline(approved ?? blocked) };
      },
    }),
    defineTool({
      name: 'woodpecker_decline_pipeline',
      description: 'Decline a pipeline that is blocked waiting for approval, so it never runs.',
      inputSchema: pipelineInput,
      annotations: DESTRUCTIVE_IDEMPOTENT,
      handler: async ({ repo, number }) => {
        const target = await repos.resolve(repo);
        const blocked = await requireBlocked(client, target, number);
        const declined = await client.declinePipeline(target.id, number);
        return { declined: true, pipeline: summarisePipeline(declined ?? blocked) };
      },
    }),
    defineTool({
      name: 'woodpecker_start_release',
      description:
        'Start the release pipeline for an existing vX.Y.Z tag: a manual run on the default branch with RELEASE_TAG set, exactly as the poller starts it. Without confirm=true it only previews, listing earlier runs of the same tag.',
      inputSchema: {
        repo: repoInput,
        tag: z.string().regex(RELEASE_TAG_PATTERN, 'tag must look like vX.Y.Z').describe('Release tag, e.g. v1.2.3'),
        confirm: confirmInput,
      },
      annotations: DESTRUCTIVE,
      handler: async ({ repo, tag, confirm }) => {
        const target = await repos.resolve(repo);
        if (!confirm) return previewRelease(client, target, tag);
        const branch = defaultBranchOf(target);
        const started = await trigger(
          () =>
            client.createPipeline(target.id, {
              branch,
              variables: { [RELEASE_VARIABLE]: tag },
              message: releaseMessage(tag),
            }),
          target,
          branch,
        );
        return started
          ? { started: true, pipeline: summarisePipeline(started) }
          : notStarted(target, `branch "${branch}" with ${RELEASE_VARIABLE}=${tag}`);
      },
    }),
  ];
}
