import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWoodpeckerHttpClient } from '../../src/http/client.js';
import { WoodpeckerApiError } from '../../src/http/errors.js';
import { captureGetUrl, useMockServer } from '../support/msw.js';

const server = useMockServer();
afterEach(() => vi.restoreAllMocks());

const client = createWoodpeckerHttpClient({ baseUrl: 'http://wp.test', token: 'bot-token' });

async function failure(promise: Promise<unknown>): Promise<WoodpeckerApiError> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(WoodpeckerApiError);
  return error as WoodpeckerApiError;
}

describe('createWoodpeckerHttpClient', () => {
  it('sends the bearer token and prefixes /api', async () => {
    let auth: string | null = null;
    server.use(
      http.get('http://wp.test/api/user/repos', ({ request }) => {
        auth = request.headers.get('Authorization');
        return HttpResponse.json([{ id: 1 }]);
      }),
    );
    await expect(client.get('/user/repos')).resolves.toEqual([{ id: 1 }]);
    expect(auth).toBe('Bearer bot-token');
  });

  it('serialises query parameters and drops undefined and null', async () => {
    const seen = captureGetUrl(server, 'http://wp.test/api/repos/7/pipelines');
    await client.get('/repos/7/pipelines', {
      page: 2,
      perPage: 50,
      branch: undefined,
      event: null,
    });
    const { url } = seen;
    expect(url?.searchParams.get('page')).toBe('2');
    expect(url?.searchParams.get('perPage')).toBe('50');
    expect(url?.searchParams.has('branch')).toBe(false);
    expect(url?.searchParams.has('event')).toBe(false);
  });

  it('posts a JSON body and never adds a query string', async () => {
    let seen: { body: unknown; search: string; type: string | null } | undefined;
    server.use(
      http.post('http://wp.test/api/repos/7/pipelines', async ({ request }) => {
        seen = {
          body: await request.json(),
          search: new URL(request.url).search,
          type: request.headers.get('Content-Type'),
        };
        return HttpResponse.json({ number: 43 });
      }),
    );
    await expect(client.post('/repos/7/pipelines', { branch: 'main' })).resolves.toEqual({
      number: 43,
    });
    expect(seen).toEqual({ body: { branch: 'main' }, search: '', type: 'application/json' });
  });

  it('posts with no body at all when none is given', async () => {
    let raw: string | undefined;
    server.use(
      http.post('http://wp.test/api/repos/7/pipelines/42', async ({ request }) => {
        raw = await request.text();
        return HttpResponse.json({ number: 44 });
      }),
    );
    await client.post('/repos/7/pipelines/42');
    expect(raw).toBe('');
  });

  it('returns undefined for 204 No Content', async () => {
    server.use(
      http.post(
        'http://wp.test/api/repos/7/pipelines',
        () => new HttpResponse(null, { status: 204 }),
      ),
    );
    await expect(client.post('/repos/7/pipelines', { branch: 'main' })).resolves.toBeUndefined();
  });

  it('returns null bodies as null so callers can treat them as empty lists', async () => {
    server.use(http.get('http://wp.test/api/repos/7/pipelines', () => HttpResponse.json(null)));
    await expect(client.get('/repos/7/pipelines')).resolves.toBeNull();
  });

  it('explains a 401 in terms of the token', async () => {
    server.use(
      http.get('http://wp.test/api/user/repos', () => new HttpResponse(null, { status: 401 })),
    );
    const error = await failure(client.get('/user/repos'));
    expect(error.status).toBe(401);
    expect(error.message).toMatch(/rejected the token.*WOODPECKER_TOKEN/);
  });

  it('explains a 403 in terms of the bot user permission', async () => {
    server.use(
      http.post(
        'http://wp.test/api/repos/7/pipelines',
        () => new HttpResponse(null, { status: 403 }),
      ),
    );
    const error = await failure(client.post('/repos/7/pipelines', { branch: 'main' }));
    expect(error.message).toMatch(/Write access on the GitHub repo/);
  });

  it('uses a plain-text error body as the detail', async () => {
    server.use(
      http.post('http://wp.test/api/repos/7/pipelines', () =>
        HttpResponse.text('failed to load branch head', { status: 500 }),
      ),
    );
    const error = await failure(client.post('/repos/7/pipelines', { branch: 'gone' }));
    expect(error.message).toBe(
      'Woodpecker returned 500 for POST /api/repos/7/pipelines: failed to load branch head',
    );
  });

  it('uses a JSON message field as the detail', async () => {
    server.use(
      http.get('http://wp.test/api/repos/7/pipelines/9', () =>
        HttpResponse.json({ message: 'pipeline not found' }, { status: 404 }),
      ),
    );
    const error = await failure(client.get('/repos/7/pipelines/9'));
    expect(error.detail).toBe('pipeline not found');
  });

  it('rejects an empty GET body', async () => {
    server.use(
      http.get('http://wp.test/api/user/repos', () => new HttpResponse('', { status: 200 })),
    );
    const error = await failure(client.get('/user/repos'));
    expect(error.detail).toMatch(/empty response/);
  });

  it('rejects a body that is not JSON', async () => {
    server.use(
      http.get('http://wp.test/api/user/repos', () => HttpResponse.text('<html>', { status: 200 })),
    );
    const error = await failure(client.get('/user/repos'));
    expect(error.detail).toMatch(/not valid JSON/);
  });
  it('says when an error carries no body, naming a server error for 5xx', async () => {
    server.use(
      http.get(
        'http://wp.test/api/repos/7/pipelines/1',
        () => new HttpResponse(null, { status: 502 }),
      ),
      http.get(
        'http://wp.test/api/repos/7/pipelines/2',
        () => new HttpResponse('  ', { status: 404 }),
      ),
    );
    expect((await failure(client.get('/repos/7/pipelines/1'))).detail).toBe(
      'server error with no response body',
    );
    expect((await failure(client.get('/repos/7/pipelines/2'))).detail).toBe('no response body');
  });

  it('falls back to a JSON error field, then to the raw body', async () => {
    server.use(
      http.get('http://wp.test/api/repos/7/pipelines/1', () =>
        HttpResponse.json({ error: 'repo is inactive' }, { status: 400 }),
      ),
      http.get('http://wp.test/api/repos/7/pipelines/2', () =>
        HttpResponse.json({ message: '' }, { status: 400 }),
      ),
      http.get('http://wp.test/api/repos/7/pipelines/3', () =>
        HttpResponse.json({ code: 7 }, { status: 400 }),
      ),
      http.get('http://wp.test/api/repos/7/pipelines/4', () =>
        HttpResponse.json('quoted', { status: 400 }),
      ),
    );
    expect((await failure(client.get('/repos/7/pipelines/1'))).detail).toBe('repo is inactive');
    expect((await failure(client.get('/repos/7/pipelines/2'))).detail).toBe('{"message":""}');
    expect((await failure(client.get('/repos/7/pipelines/3'))).detail).toBe('{"code":7}');
    expect((await failure(client.get('/repos/7/pipelines/4'))).detail).toBe('"quoted"');
  });

  it('trims and truncates a long error detail to 200 characters', async () => {
    const long = 'x'.repeat(250);
    server.use(
      http.get('http://wp.test/api/repos/7/pipelines/1', () =>
        HttpResponse.json({ message: long }, { status: 400 }),
      ),
      http.get('http://wp.test/api/repos/7/pipelines/2', () =>
        HttpResponse.text(`  ${long}  `, { status: 400 }),
      ),
    );
    const expected = `${'x'.repeat(200)}...`;
    expect((await failure(client.get('/repos/7/pipelines/1'))).detail).toBe(expected);
    expect((await failure(client.get('/repos/7/pipelines/2'))).detail).toBe(expected);
  });

  it('truncates the body echoed back for invalid JSON', async () => {
    server.use(
      http.get('http://wp.test/api/user/repos', () =>
        HttpResponse.text('y'.repeat(300), { status: 200 }),
      ),
    );
    const error = await failure(client.get('/user/repos'));
    expect(error.detail).toBe(`response was not valid JSON: ${'y'.repeat(200)}...`);
    expect(error.status).toBe(200);
  });

  it('returns undefined for an empty POST body, while GET rejects a 204', async () => {
    server.use(
      http.post(
        'http://wp.test/api/repos/7/pipelines/42/cancel',
        () => new HttpResponse('', { status: 200 }),
      ),
      http.get('http://wp.test/api/user/repos', () => new HttpResponse(null, { status: 204 })),
    );
    await expect(client.post('/repos/7/pipelines/42/cancel')).resolves.toBeUndefined();
    const error = await failure(client.get('/user/repos'));
    expect(error.status).toBe(204);
    expect(error.message).toBe(
      'Woodpecker returned 204 for GET /api/user/repos: empty response where JSON was expected',
    );
  });

  it('wraps a fetch failure without a cause, using its own message', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('fetch failed'));
    const error = await failure(client.get('/user/repos'));
    expect(error.status).toBeUndefined();
    expect(error.message).toBe(
      'Cannot reach Woodpecker at http://wp.test for GET /api/user/repos: fetch failed',
    );
  });

  it('wraps a non-Error fetch rejection as text', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce('socket hang up');
    const error = await failure(client.get('/user/repos'));
    expect(error.detail).toBe('socket hang up');
  });

  it('names a server error from 500 up, and a plain empty body below it', async () => {
    server.use(
      http.get(
        'http://wp.test/api/repos/7/pipelines/1',
        () => new HttpResponse(null, { status: 500 }),
      ),
      http.get(
        'http://wp.test/api/repos/7/pipelines/2',
        () => new HttpResponse(null, { status: 499 }),
      ),
    );
    expect((await failure(client.get('/repos/7/pipelines/1'))).detail).toBe(
      'server error with no response body',
    );
    expect((await failure(client.get('/repos/7/pipelines/2'))).detail).toBe('no response body');
  });

  it('keeps a detail of exactly 200 characters whole', async () => {
    const exact = 'x'.repeat(200);
    server.use(
      http.get('http://wp.test/api/user/repos', () => HttpResponse.text(exact, { status: 400 })),
    );
    expect((await failure(client.get('/user/repos'))).detail).toBe(exact);
  });

  it('uses a non-string or non-object JSON error body as raw text', async () => {
    server.use(
      http.get('http://wp.test/api/repos/7/pipelines/1', () =>
        HttpResponse.json({ message: 5 }, { status: 400 }),
      ),
      http.get('http://wp.test/api/repos/7/pipelines/2', () =>
        HttpResponse.json(null, { status: 400 }),
      ),
      http.get('http://wp.test/api/repos/7/pipelines/3', () =>
        HttpResponse.json(12, { status: 400 }),
      ),
    );
    expect((await failure(client.get('/repos/7/pipelines/1'))).detail).toBe('{"message":5}');
    expect((await failure(client.get('/repos/7/pipelines/2'))).detail).toBe('null');
    expect((await failure(client.get('/repos/7/pipelines/3'))).detail).toBe('12');
  });

  it('prefers message over error in a JSON error body', async () => {
    server.use(
      http.get('http://wp.test/api/user/repos', () =>
        HttpResponse.json({ message: 'from message', error: 'from error' }, { status: 400 }),
      ),
    );
    expect((await failure(client.get('/user/repos'))).detail).toBe('from message');
  });

  it('sends no Content-Type for a POST without a body', async () => {
    let seen: { type: string | null; body: string } | undefined;
    server.use(
      http.post('http://wp.test/api/repos/7/pipelines/42/cancel', async ({ request }) => {
        seen = { type: request.headers.get('Content-Type'), body: await request.text() };
        return new HttpResponse(null, { status: 204 });
      }),
    );
    await client.post('/repos/7/pipelines/42/cancel');
    expect(seen?.type).toBeNull();
    expect(seen?.body).toBe('');
  });

  it('keeps the status detail when the error body cannot be read', async () => {
    const unreadable = {
      ok: false,
      status: 500,
      text: () => Promise.reject(new Error('stream broke')),
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(unreadable as unknown as Response);
    const error = await failure(client.get('/user/repos'));
    expect(error.message).toBe(
      'Woodpecker returned 500 for GET /api/user/repos: server error with no response body',
    );
  });

  it('treats a whitespace-only 200 body as empty: undefined for POST, an error for GET', async () => {
    server.use(
      http.post(
        'http://wp.test/api/repos/7/pipelines/42/cancel',
        () => new HttpResponse(' \n ', { status: 200 }),
      ),
      http.get('http://wp.test/api/user/repos', () => new HttpResponse(' \n ', { status: 200 })),
    );
    await expect(client.post('/repos/7/pipelines/42/cancel')).resolves.toBeUndefined();
    const error = await failure(client.get('/user/repos'));
    expect(error.status).toBe(200);
    expect(error.detail).toBe('empty response where JSON was expected');
  });

  it('wraps a fetch failure whose cause is not an Error with the failure itself', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: 'plain cause' }),
    );
    const error = await failure(client.get('/user/repos'));
    expect(error.detail).toBe('fetch failed');
  });

  it('reports the innermost cause of a fetch failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.1:80') }),
    );
    expect((await failure(client.get('/user/repos'))).detail).toBe(
      'connect ECONNREFUSED 10.0.0.1:80',
    );
  });
});
