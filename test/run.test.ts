import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WoodpeckerMcpConfig } from '../src/config.js';
import type * as TransportModule from '../src/mcp/transport.js';
import { startStdio, type HttpHandle } from '../src/mcp/transport.js';
import { exitOnSignals, run, type ProcessControl } from '../src/run.js';

// stdio would take over the test runner's own stdin/stdout, so only that transport is faked.
vi.mock('../src/mcp/transport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof TransportModule>()),
  startStdio: vi.fn(async () => undefined),
}));

type Listener = () => void;

function fakeProcess() {
  const listeners = new Map<string, Listener>();
  const proc = {
    once: vi.fn((signal: string, listener: Listener) => listeners.set(signal, listener)),
    exit: vi.fn<(code: number) => void>(),
  } satisfies ProcessControl;
  return { proc, signal: (name: string) => listeners.get(name)?.() };
}

function config(transport: WoodpeckerMcpConfig['transport']): WoodpeckerMcpConfig {
  return { woodpecker: { baseUrl: 'http://wp.test', token: 't' }, transport, port: 0, token: 'mcp-token' };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('run', () => {
  it('starts only stdio by default and logs to stderr', async () => {
    const { proc } = fakeProcess();
    await expect(run(config('stdio'), proc)).resolves.toBeUndefined();
    expect(startStdio).toHaveBeenCalledTimes(1);
    expect(proc.once).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('woodpecker-mcp: 11 tools for http://wp.test');
  });

  it('serves http, exits cleanly on SIGTERM, and starts no stdio transport', async () => {
    const { proc, signal } = fakeProcess();
    const http = await run(config('http'), proc);
    expect(http).toBeDefined();
    expect(startStdio).not.toHaveBeenCalled();
    expect(proc.once.mock.calls.map(([name]) => name)).toEqual(['SIGTERM', 'SIGINT']);

    expect(console.error).toHaveBeenCalledWith('woodpecker-mcp: http transport listening on port 0');
    const health = await fetch(`http://localhost:${http?.port}/healthz`);
    expect(await health.text()).toBe('ok');
    const initialize = (authorization: string) =>
      fetch(`http://localhost:${http?.port}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: authorization,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
        }),
      });
    expect((await initialize('Bearer wrong')).status).toBe(401);
    const accepted = await initialize('Bearer mcp-token');
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toContain('"name":"woodpecker-mcp"');

    signal('SIGTERM');
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(0));
    await expect(fetch(`http://localhost:${http?.port}/healthz`)).rejects.toThrow();
  });

  it('starts both transports for "both"', async () => {
    const { proc, signal } = fakeProcess();
    const http = await run(config('both'), proc);
    expect(http).toBeDefined();
    expect(startStdio).toHaveBeenCalledTimes(1);
    signal('SIGINT');
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(0));
  });
});

describe('exitOnSignals', () => {
  it('exits 1 and logs the error when closing fails', async () => {
    const { proc, signal } = fakeProcess();
    const failure = new Error('close failed');
    const http: HttpHandle = { port: 1, close: () => Promise.reject(failure) };
    exitOnSignals(http, proc);
    signal('SIGINT');
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(1));
    expect(console.error).toHaveBeenCalledWith(failure);
  });

  it('forces exit 0 after five seconds when close hangs', () => {
    vi.useFakeTimers();
    const { proc, signal } = fakeProcess();
    const http: HttpHandle = { port: 1, close: () => new Promise<void>(() => undefined) };
    exitOnSignals(http, proc);
    signal('SIGTERM');
    vi.advanceTimersByTime(4999);
    expect(proc.exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(proc.exit).toHaveBeenCalledWith(0);
  });
});
