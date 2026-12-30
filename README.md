# woodpecker-mcp

An MCP server for [Woodpecker CI](https://woodpecker-ci.org) (built against v3.19). It lets an LLM client read pipelines, steps, logs and pipeline config, and start, restart, cancel, approve, decline and release pipelines.

**Important:** every connected client can start, cancel and release pipelines. Releases, approvals and restarts of unapproved pipelines are gated: `woodpecker_start_release`, `woodpecker_approve_pipeline`, and a restart of a pipeline that carried `RELEASE_TAG` or may never have been approved (a pull request, from a fork, declined, blocked, errored, or canceled or killed before it started (those last three unless manual or cron), or with a status or event this server doesn't know) only preview unless called with `confirm=true`. Give the server a token from a **dedicated, non-admin Woodpecker user** (see [Identity](#identity)), never an admin's token.

## Tools

| Tool | What it does |
|---|---|
| `woodpecker_list_repos` | Repos the token's user can see, with default branch and last pipeline. |
| `woodpecker_list_pipelines` | A repo's pipelines, newest first; filter by branch, event or status. |
| `woodpecker_get_pipeline` | One pipeline (or `"latest"`) with workflows and steps; failures first. |
| `woodpecker_get_step_logs` | A step's log: last 200 lines by default, `grep`, `from_line`/`to_line`; capped at 1000 lines / 50,000 characters. |
| `woodpecker_get_pipeline_config` | The YAML a pipeline ran with. |
| `woodpecker_start_pipeline` | Manual run on a branch head, no variables. |
| `woodpecker_restart_pipeline` | Re-run a pipeline. Woodpecker does not ask for approval again, so release pipelines and pipelines that may never have been approved (see above) need `confirm=true`; without it you get a preview. Woodpecker refuses to restart a blocked pipeline: use `woodpecker_approve_pipeline`. |
| `woodpecker_cancel_pipeline` | Cancel a pending or running pipeline. |
| `woodpecker_approve_pipeline` | Approve a pipeline waiting for approval, which runs its config on the cluster with the repo's secrets. Without `confirm=true` it approves nothing and returns a preview (`approved: false`, the pipeline's event, author, commit and message, `fromFork`, and its branch; for a pull request that is `targetBranch`, the branch it merges into, with the source in `refspec`). The preview note says plainly when the code comes from a fork. |
| `woodpecker_decline_pipeline` | Decline a pipeline waiting for approval. |
| `woodpecker_start_release` | Manual run on the default branch with `RELEASE_TAG=vX.Y.Z`; previews unless `confirm=true`. |

`repo` is always `owner/name` or a numeric Woodpecker repo id. Every tool that targets one pipeline takes its pipeline number as `number` (a number or a numeric string such as `"21"`; `woodpecker_get_pipeline` also accepts `"latest"`).

## Configuration

| Variable | Required | Purpose |
|---|---|---|
| `WOODPECKER_URL` | yes | Base URL of the Woodpecker server, e.g. `http://woodpecker-server.woodpecker.svc.cluster.local`. |
| `WOODPECKER_TOKEN` | yes | Personal access token of the Woodpecker user the server acts as. |
| `WOODPECKER_MCP_TRANSPORT` | no | `stdio` (default), `http` or `both`. The image sets `http`. |
| `WOODPECKER_MCP_PORT` | no | HTTP port, default `3000`. |
| `WOODPECKER_MCP_TOKEN` | for `http`/`both` | Bearer token MCP clients must send. |

The HTTP transport serves MCP at `/mcp` (bearer auth) and an unauthenticated `/healthz` for probes.

## Identity

Woodpecker personal tokens have no scopes: a token can do whatever its user can. Use a separate forge account with **Write** access on the repos (Woodpecker then grants it push, which every tool here needs) and no admin rights. With `WOODPECKER_OPEN=false`, an admin adds that user in Woodpecker first. Then log in as it once and create its token under user settings.

## Run

```bash
docker run --rm -p 3000:3000 \
  -e WOODPECKER_URL=https://ci.example.com \
  -e WOODPECKER_TOKEN=bot-user-token \
  -e WOODPECKER_MCP_TOKEN=a-long-random-secret \
  ghcr.io/jfms7s/woodpecker-mcp:v0.1.1
```

Claude Code (`~/.claude.json`, `mcpServers`):

```json
"woodpecker": {
  "type": "http",
  "url": "https://woodpecker-mcp.example.com/mcp",
  "headers": { "Authorization": "Bearer a-long-random-secret" }
}
```

## Development

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

Tests mock all HTTP with msw; no Woodpecker server is needed.

## Mutation testing

[StrykerJS](https://stryker-mutator.io/) with the Vitest runner checks that the tests fail when the code changes. The config is `stryker.config.mjs`.

```bash
mkdir -p ~/.cache/mutation-tmp
TMPDIR=~/.cache/mutation-tmp npm run test:mutation
```

- **Scope:** all of `src/` except the entry point and the MCP server/transport glue (`src/index.ts`, `src/mcp/server.ts`, `src/mcp/transport.ts`). The list is in `stryker.config.mjs` and repeated in the workflow's `paths:` and diff step; change all three together.
- **Baseline:** 91.8% on 2026-12-20 after the survivor tests (813 mutants: 744 killed, 2 timed out, 64 survived, 3 not covered). First run 81.4% on 2026-12-05 (748 mutants: 607 killed, 2 timed out, 117 survived, 22 not covered; 56 static mutants ignored, no runtime errors; about a minute locally with concurrency 2).
- **Static mutants** (module-level values such as the zod schemas) are skipped with `ignoreStatic: true`: each one reruns the whole suite. The score is a lower bound because of `ignoreStatic`; the tracked survivors are confirmed without it.
- **Threshold:** `thresholds.break` is 86 (floor of the 2026-12-20 score minus 5): the run fails below it. Raise it as the score improves; don't lower it to get a red run through.
- **Report:** `reports/mutation/index.html` (and `mutation.json`). Runs are incremental: `reports/mutation/stryker-incremental.json` lets the next local run retest only what changed. Delete it for a clean run.
- **CI:** `.github/workflows/mutation.yml` runs the full scope every Tuesday at 05:17 UTC (and on demand with `gh workflow run mutation.yml`) and uploads the `mutation-report` artifact. On pull requests it mutates only the changed files in scope and only reports; it never blocks a merge.
- **Equivalent mutants:** when a surviving mutant can't change behaviour, disable it on the line above with a reason, for example `// Stryker disable next-line EqualityOperator: the list is never empty here`. Don't disable a mutant just because no test catches it; add the test.
