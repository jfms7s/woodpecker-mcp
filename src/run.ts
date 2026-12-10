import type { WoodpeckerMcpConfig } from './config.js';
import { createServer } from './mcp/server.js';
import { startHttp, startStdio, type HttpHandle } from './mcp/transport.js';
import { buildTools } from './tools.js';

/** The slice of `process` that shutdown needs, so tests can drive it without real signals. */
export interface ProcessControl {
  once(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
  exit(code: number): void;
}

/**
 * PID 1 in a container gets no default signal disposition: without these
 * handlers SIGTERM is ignored and every rollout waits out the grace period.
 */
export function exitOnSignals(http: HttpHandle, proc: ProcessControl): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    proc.once(signal, () => {
      const forceExit = setTimeout(() => proc.exit(0), 5000);
      forceExit.unref();
      void http.close().then(
        () => proc.exit(0),
        (error: unknown) => {
          console.error(error);
          proc.exit(1);
        },
      );
    });
  }
}

/** Starts the configured transports; resolves with the HTTP listener when there is one. */
export async function run(
  config: WoodpeckerMcpConfig,
  proc: ProcessControl = process,
): Promise<HttpHandle | undefined> {
  const tools = buildTools(config);

  // stdout carries the MCP protocol on the stdio transport, so log to stderr.
  console.error(`woodpecker-mcp: ${tools.length} tools for ${config.woodpecker.baseUrl}`);

  let http: HttpHandle | undefined;
  if (config.transport === 'http' || config.transport === 'both') {
    http = await startHttp(() => createServer(tools), {
      port: config.port,
      token: config.token as string,
    });
    console.error(`woodpecker-mcp: http transport listening on port ${config.port}`);
    exitOnSignals(http, proc);
  }

  if (config.transport === 'stdio' || config.transport === 'both') {
    await startStdio(createServer(tools));
  }
  return http;
}
