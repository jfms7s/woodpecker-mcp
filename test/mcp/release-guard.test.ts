// The release guard through the path production uses: the MCP SDK parses the
// raw zod shape (src/mcp/server.ts registerTool), not test/woodpecker/fixtures'
// caller(). Pins that an SDK upgrade can't start forwarding unknown keys or
// coercing confirm, either of which would let a release start unconfirmed.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { createWoodpeckerHttpClient } from '../../src/http/client.js';
import { createServer } from '../../src/mcp/server.js';
import { createWoodpeckerClient } from '../../src/woodpecker/client.js';
import { createRepoResolver } from '../../src/woodpecker/repos.js';
import type { WpPipeline } from '../../src/woodpecker/types.js';
import { createWriteTools } from '../../src/woodpecker/write-tools.js';
import { useMockServer } from '../support/msw.js';
import { fakeClient, pipeline, repo } from '../woodpecker/fixtures.js';

const woodpecker = useMockServer();

async function connect(tools: Parameters<typeof createServer>[0]) {
  const server = createServer(tools);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([client.connect(ct), server.connect(st)]);
  return client;
}

/** Serves `original` as pipeline 42 and counts the restart requests that reach Woodpecker. */
async function restartable(original: WpPipeline, answer?: () => Response) {
  const restarts: string[] = [];
  woodpecker.use(
    http.get('http://wp.test/api/repos/lookup/jfms7s/budget-manager', () => HttpResponse.json(repo)),
    http.get('http://wp.test/api/repos/7/pipelines', () => HttpResponse.json([])),
    http.get('http://wp.test/api/repos/7/pipelines/42', () => HttpResponse.json(original)),
    http.post('http://wp.test/api/repos/7/pipelines/42', ({ request }) => {
      restarts.push(request.url);
      return answer?.() ?? HttpResponse.json(pipeline({ number: 43, status: 'pending' }));
    }),
  );
  const wp = createWoodpeckerClient(createWoodpeckerHttpClient({ baseUrl: 'http://wp.test', token: 't' }));
  const client = await connect(createWriteTools(wp, createRepoResolver(wp)));
  const call = async (args: Record<string, unknown> = {}) => {
    const result = await client.callTool({
      name: 'woodpecker_restart_pipeline',
      arguments: { repo: 'jfms7s/budget-manager', number: 42, ...args },
    });
    const [content] = result.content as Array<{ text: string }>;
    const text = content?.text ?? '';
    return { isError: result.isError === true, body: result.isError ? text : JSON.parse(text) };
  };
  return { call, restarts };
}

/** A fixture with fields this server's types don't allow, as a newer or odd Woodpecker could send them. */
const raw = (fields: Record<string, unknown>) => pipeline(fields as Partial<WpPipeline>);

describe('restart of a pipeline that was never approved', () => {
  it.each<[string, WpPipeline]>([
    ['declined', pipeline({ event: 'push', status: 'declined' })],
    ['from a fork', pipeline({ event: 'push', from_fork: true })],
    ['a pull_request run', pipeline({ event: 'pull_request' })],
    ['a pull_request run canceled while blocked', pipeline({ event: 'pull_request', status: 'canceled' })],
    ['a pull_request_closed run', pipeline({ event: 'pull_request_closed' })],
    ['a pull_request_metadata run', pipeline({ event: 'pull_request_metadata' })],
    ['an unknown status', raw({ status: 'quarantined' })],
    ['no status', raw({ status: undefined })],
    ['an unknown event', raw({ event: 'merge_group' })],
    ['no event', raw({ event: undefined })],
    ['a null fork field', raw({ from_fork: null })],
    ['a string fork field', raw({ from_fork: 'false' })],
    // With require_approval=all_events these can be blocked, then canceled: they never started.
    ['a push canceled before it started', pipeline({ event: 'push', status: 'canceled', started: 0 })],
    ['a push killed before it started', pipeline({ event: 'push', status: 'killed', started: 0 })],
    ['a tag run canceled before it started', pipeline({ event: 'tag', status: 'canceled', started: 0 })],
    ['a release run killed before it started', pipeline({ event: 'release', status: 'killed', started: 0 })],
    ['a deployment canceled with no start time', raw({ event: 'deployment', status: 'canceled', started: undefined })],
    // A blocked run whose config fetch failed is an error that carries a start time.
    ['an errored push', pipeline({ event: 'push', status: 'error' })],
    ['an errored tag run', pipeline({ event: 'tag', status: 'error' })],
    ['an errored release run', pipeline({ event: 'release', status: 'error' })],
    ['an errored deployment', pipeline({ event: 'deployment', status: 'error' })],
    ['an errored push marked reviewed', raw({ event: 'push', status: 'error', reviewed: 1760000005 })],
  ])('%s: previews, and restarts only with confirm=true', async (_label, original) => {
    const { call, restarts } = await restartable(original);

    for (const args of [{}, { confirm: false }]) {
      const preview = await call(args);
      expect(preview.isError, String(preview.body)).toBe(false);
      expect(preview.body).toMatchObject({
        started: false,
        confirmRequired: true,
        restartOf: 42,
        repo: 'jfms7s/budget-manager',
        pipeline: { number: 42, commit: 'abcdef12', author: 'jfms7s', message: original.message },
      });
      expect(preview.body.note).toMatch(/Nothing was started.*confirm=true/s);
    }
    expect(restarts).toHaveLength(0);

    expect((await call({ confirm: true })).body).toMatchObject({ started: true, restartOf: 42 });
    expect(restarts).toHaveLength(1);
  });

  it('does not promise a restart of a blocked pipeline, which Woodpecker refuses', async () => {
    const { call, restarts } = await restartable(
      pipeline({ event: 'push', status: 'blocked', variables: { RELEASE_TAG: 'v1.2.3' } }),
      () => new HttpResponse('cannot restart a pipeline with status blocked', { status: 400 }),
    );

    for (const args of [{}, { confirm: false }]) {
      const { body } = await call(args);
      expect(body).toMatchObject({
        started: false,
        restartOf: 42,
        repo: 'jfms7s/budget-manager',
        pipeline: { number: 42, status: 'blocked', commit: 'abcdef12', releaseTag: 'v1.2.3' },
      });
      expect(body).not.toHaveProperty('confirmRequired');
      expect(body.note).toMatch(/Nothing was started.*woodpecker_approve_pipeline/s);
      expect(body.note).not.toMatch(/confirm=true|Restarting runs/);
    }
    expect(restarts).toHaveLength(0);

    const confirmed = await call({ confirm: true });
    expect(confirmed.isError).toBe(true);
    expect(confirmed.body).toMatch(/400/);
  });

  it('says what would run for a fork pull request', async () => {
    const { call } = await restartable(
      pipeline({ event: 'pull_request', status: 'declined', from_fork: true, refspec: 'patch-1:main' }),
    );
    const { body } = await call();
    expect(body.pipeline).toMatchObject({ targetBranch: 'main', refspec: 'patch-1:main', fromFork: true });
    expect(body.note).toMatch(/pull request into target branch main \(refspec patch-1:main\)/);
    expect(body.note).toMatch(/code comes from a fork, not from jfms7s\/budget-manager/);
    expect(body.note).toMatch(/from commit abcdef12 by jfms7s/);
  });

  it('a release that is also unapproved gets both previews, naming the original branch and commit', async () => {
    const { call, restarts } = await restartable(
      pipeline({ status: 'declined', from_fork: true, branch: 'patch-1', variables: { RELEASE_TAG: 'v1.2.3' } }),
    );
    const { body } = await call();
    expect(body).toMatchObject({
      started: false,
      confirmRequired: true,
      restartOf: 42,
      tag: 'v1.2.3',
      branch: 'patch-1',
      commit: 'abcdef12',
      previousRuns: [],
      pipeline: { status: 'declined', fromFork: true, releaseTag: 'v1.2.3' },
    });
    expect(body.note).toMatch(/re-runs the v1\.2\.3 release from commit abcdef12 on branch patch-1/);
    expect(body.note).not.toMatch(/\bmain\b/);
    expect(body.note).toMatch(/code comes from a fork/);
    expect(restarts).toHaveLength(0);
  });

  it('a finished release restart preview names the original branch and commit', async () => {
    const { call, restarts } = await restartable(
      pipeline({ branch: 'release-1', variables: { RELEASE_TAG: 'v1.2.3' } }),
    );
    const { body } = await call();
    expect(body).toMatchObject({ confirmRequired: true, branch: 'release-1', commit: 'abcdef12' });
    expect(body.note).toMatch(/Nothing was started.*confirm=true/s);
    expect(body.note).toMatch(/re-runs the v1\.2\.3 release from commit abcdef12 on branch release-1/);
    expect(body.note).not.toMatch(/\bmain\b/);
    expect(restarts).toHaveLength(0);
  });

  it.each<[string, Partial<WpPipeline>]>([
    ['push', { event: 'push' }],
    ['manual', { event: 'manual' }],
    ['failed push', { event: 'push', status: 'failure' }],
    ['canceled manual', { event: 'manual', status: 'canceled' }],
    ['cron', { event: 'cron' }],
    ['tag', { event: 'tag' }],
    ['release', { event: 'release' }],
    ['deployment', { event: 'deployment' }],
    ['explicitly non-fork push', { event: 'push', from_fork: false }],
    ['canceled-after-starting push', { event: 'push', status: 'canceled' }],
    ['killed-after-starting push', { event: 'push', status: 'killed' }],
    ['never-started canceled manual', { event: 'manual', status: 'canceled', started: 0 }],
    ['never-started killed cron', { event: 'cron', status: 'killed', started: 0 }],
    ['errored manual', { event: 'manual', status: 'error' }],
    ['errored cron', { event: 'cron', status: 'error' }],
  ])('a routine %s run restarts without confirm', async (_label, fields) => {
    const { call, restarts } = await restartable(pipeline(fields));
    expect((await call()).body).toMatchObject({ started: true, restartOf: 42 });
    expect(restarts).toHaveLength(1);
  });
});

describe('release guard through the MCP SDK', () => {
  it('start_pipeline: unknown keys never reach createPipeline', async () => {
    const createPipeline = vi.fn(async () => pipeline({ number: 43 }));
    const wp = fakeClient({ createPipeline });
    const client = await connect(createWriteTools(wp, createRepoResolver(wp)));
    const result = await client.callTool({
      name: 'woodpecker_start_pipeline',
      arguments: {
        repo: 'jfms7s/budget-manager',
        branch: 'main',
        variables: { RELEASE_TAG: 'v9.9.9' },
        RELEASE_TAG: 'v9.9.9',
        event: 'tag',
        message: 'release v9.9.9',
      },
    });
    expect(result.isError).toBeFalsy();
    expect(createPipeline).toHaveBeenCalledWith(7, { branch: 'main' });
  });

  it('restart_pipeline: release needs confirm, confirm as string is rejected', async () => {
    const restartPipeline = vi.fn(async () => pipeline({ number: 44 }));
    const wp = fakeClient({
      getPipeline: vi.fn(async () => pipeline({ variables: { RELEASE_TAG: 'v1.2.3' } })),
      listPipelines: vi.fn(async () => []),
      restartPipeline,
    });
    const client = await connect(createWriteTools(wp, createRepoResolver(wp)));
    const r1 = await client.callTool({
      name: 'woodpecker_restart_pipeline',
      arguments: { repo: 'jfms7s/budget-manager', number: 42, variables: { x: 'y' }, RELEASE_TAG: 'v1' },
    });
    expect(r1.isError).toBeFalsy();
    expect(restartPipeline).not.toHaveBeenCalled();
    const r2 = await client.callTool({
      name: 'woodpecker_restart_pipeline',
      arguments: { repo: 'jfms7s/budget-manager', number: 42, confirm: 'true' },
    });
    expect(r2.isError).toBe(true);
    expect(restartPipeline).not.toHaveBeenCalled();
    const r3 = await client.callTool({
      name: 'woodpecker_restart_pipeline',
      arguments: { repo: 'jfms7s/budget-manager', number: 42, confirm: 1 },
    });
    expect(r3.isError).toBe(true);
    expect(restartPipeline).not.toHaveBeenCalled();
  });

  it('approve_pipeline: no approve request reaches Woodpecker without confirm=true', async () => {
    const approvals: string[] = [];
    woodpecker.use(
      http.get('http://wp.test/api/repos/lookup/jfms7s/budget-manager', () => HttpResponse.json(repo)),
      http.get('http://wp.test/api/repos/7/pipelines/42', () =>
        HttpResponse.json(pipeline({ status: 'blocked', event: 'pull_request' })),
      ),
      http.post('http://wp.test/api/repos/7/pipelines/42/approve', ({ request }) => {
        approvals.push(request.url);
        return HttpResponse.json(pipeline({ status: 'pending', event: 'pull_request' }));
      }),
    );
    const wp = createWoodpeckerClient(createWoodpeckerHttpClient({ baseUrl: 'http://wp.test', token: 't' }));
    const client = await connect(createWriteTools(wp, createRepoResolver(wp)));
    const call = (args: Record<string, unknown>) =>
      client.callTool({
        name: 'woodpecker_approve_pipeline',
        arguments: { repo: 'jfms7s/budget-manager', number: 42, ...args },
      });

    const preview = await call({});
    expect(preview.isError).toBeFalsy();
    const [text] = preview.content as Array<{ text: string }>;
    expect(JSON.parse(text?.text ?? '')).toMatchObject({ approved: false, confirmRequired: true });
    expect((await call({ confirm: false })).isError).toBeFalsy();
    for (const confirm of ['true', 1, 'yes']) {
      expect((await call({ confirm })).isError, JSON.stringify(confirm)).toBe(true);
    }
    expect(approvals).toHaveLength(0);

    const approved = await call({ confirm: true });
    expect(approved.isError).toBeFalsy();
    expect(approvals).toHaveLength(1);
  });

  it('start_release: confirm must be boolean true', async () => {
    const createPipeline = vi.fn(async () => pipeline({ number: 50 }));
    const wp = fakeClient({ createPipeline, listPipelines: vi.fn(async () => []) });
    const client = await connect(createWriteTools(wp, createRepoResolver(wp)));
    for (const confirm of ['true', 1, 'yes', {}, [true]]) {
      const r = await client.callTool({
        name: 'woodpecker_start_release',
        arguments: { repo: 'jfms7s/budget-manager', tag: 'v1.2.3', confirm },
      });
      expect(r.isError, JSON.stringify(confirm)).toBe(true);
    }
    expect(createPipeline).not.toHaveBeenCalled();
  });
});
