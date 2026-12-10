import type { WoodpeckerConnection } from '../config.js';
import { WoodpeckerApiError } from './errors.js';

type QueryValue = string | number | boolean | undefined | null;
export type QueryParams = Record<string, QueryValue>;

export interface WoodpeckerHttpClient {
  get<T>(path: string, query?: QueryParams): Promise<T>;
  /**
   * Deliberately takes no query parameters: on a pipeline restart Woodpecker
   * turns every unknown query key into a pipeline variable, so a query here
   * could smuggle RELEASE_TAG past the release guard.
   */
  post<T>(path: string, body?: unknown): Promise<T | undefined>;
}

const MAX_DETAIL = 200;

function truncate(text: string): string {
  const clean = text.trim();
  return clean.length > MAX_DETAIL ? `${clean.slice(0, MAX_DETAIL)}...` : clean;
}

function buildQuery(query: QueryParams | undefined): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    params.append(key, String(value));
  }
  const serialised = params.toString();
  return serialised ? `?${serialised}` : '';
}

/** Statuses whose cause is known regardless of the body Woodpecker sends. */
const STATUS_DETAILS: Readonly<Record<number, string>> = {
  401: 'Woodpecker rejected the token; check WOODPECKER_TOKEN and that the bot user still exists',
  403: 'the bot user lacks the permission this needs; pipeline actions need Write access on the GitHub repo',
};

/** The `message` (or else `error`) field of a JSON error body, when it is a non-empty string. */
function jsonMessage(raw: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  const message = record.message ?? record.error;
  return typeof message === 'string' && message.length > 0 ? message : undefined;
}

function extractDetail(status: number, raw: string): string {
  const known = STATUS_DETAILS[status];
  if (known) return known;
  if (!raw.trim()) return status >= 500 ? 'server error with no response body' : 'no response body';
  return truncate(jsonMessage(raw) ?? raw);
}

/** The innermost message of a fetch rejection: undici hides the OS error (ECONNREFUSED...) in `cause`. */
function networkDetail(cause: unknown): string {
  const inner = cause instanceof Error && cause.cause instanceof Error ? cause.cause : cause;
  return inner instanceof Error ? inner.message : String(inner);
}

interface RawResult {
  status: number;
  value: unknown;
}

/** Decodes a successful response: no content and blank bodies are `undefined`, anything else must be JSON. */
async function readBody(response: Response, method: string, apiPath: string): Promise<RawResult> {
  const { status } = response;
  if (status === 204) return { status, value: undefined };

  const text = await response.text();
  if (!text.trim()) return { status, value: undefined };

  try {
    return { status, value: JSON.parse(text) as unknown };
  } catch {
    throw new WoodpeckerApiError({
      method,
      path: apiPath,
      status,
      detail: `response was not valid JSON: ${truncate(text)}`,
    });
  }
}

export function createWoodpeckerHttpClient(connection: WoodpeckerConnection): WoodpeckerHttpClient {
  const { baseUrl, token } = connection;

  async function send(method: 'GET' | 'POST', apiPath: string, url: string, body: unknown): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      return await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (cause) {
      throw new WoodpeckerApiError({ baseUrl, method, path: apiPath, detail: networkDetail(cause) });
    }
  }

  async function request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    query?: QueryParams,
  ): Promise<RawResult> {
    const apiPath = `/api${path}`;
    const response = await send(method, apiPath, `${baseUrl}${apiPath}${buildQuery(query)}`, body);

    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      throw new WoodpeckerApiError({
        method,
        path: apiPath,
        status: response.status,
        detail: extractDetail(response.status, raw),
      });
    }

    return readBody(response, method, apiPath);
  }

  return {
    async get<T>(path: string, query?: QueryParams): Promise<T> {
      const { status, value } = await request('GET', path, undefined, query);
      if (value === undefined) {
        throw new WoodpeckerApiError({
          method: 'GET',
          path: `/api${path}`,
          status,
          detail: 'empty response where JSON was expected',
        });
      }
      return value as T;
    },
    async post<T>(path: string, body?: unknown): Promise<T | undefined> {
      const { value } = await request('POST', path, body);
      return value as T | undefined;
    },
  };
}
