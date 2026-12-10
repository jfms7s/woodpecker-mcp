import { HttpResponse, http } from 'msw';
import { setupServer, type SetupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll } from 'vitest';

/** An msw server for the calling test file that fails on any request no handler covers. */
export function useMockServer(): SetupServer {
  const server = setupServer();
  beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());
  return server;
}

/** Answers GETs to `url` with an empty list and records the last request URL. */
export function captureGetUrl(server: SetupServer, url: string): { url?: URL } {
  const seen: { url?: URL } = {};
  server.use(
    http.get(url, ({ request }) => {
      seen.url = new URL(request.url);
      return HttpResponse.json([]);
    }),
  );
  return seen;
}
