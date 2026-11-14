import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { HttpError } from '@aim/core/events';
import { SLOW_CALL_TIMEOUT_MS } from '@aim/core/util';
import { requireCsrf, requireSession } from './auth.ts';
import { configDir, workerUrl } from './env.ts';
import { WorkerDownError } from './errors.ts';
import { handle, json, readJson } from './http.ts';
import type { RouteHandler } from './http.ts';

export { WorkerDownError } from './errors.ts';

/** `fetch` options plus a timeout in ms: 10 s when omitted, 0 for none (the SSE stream). */
export type WorkerInit = RequestInit & { timeoutMs?: number };

const DEFAULT_TIMEOUT_MS = 10_000;
/** For worker calls that can take longer (R64): a plugin test against a slow remote, an unmount. */
export const SLOW_TIMEOUT_MS = SLOW_CALL_TIMEOUT_MS;
const DOWN_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND']);

let cachedToken: string | undefined;

/** The worker's bearer token from `<configDir>/worker.token`, cached until the worker answers 401. */
export async function workerToken(): Promise<string> {
  if (cachedToken !== undefined) return cachedToken;
  let token: string;
  try {
    token = (await readFile(join(configDir(), 'worker.token'), 'utf8')).trim();
  } catch (e) {
    // The worker writes the file when it first starts; until then it is not up.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new WorkerDownError('Worker token file not found');
    throw e;
  }
  if (token === '') throw new WorkerDownError('Worker token file is empty');
  cachedToken = token;
  return token;
}

export function resetWorkerClientForTests(): void {
  cachedToken = undefined;
}

const codeOf = (e: unknown): unknown => (e as { code?: unknown } | null | undefined)?.code;

/** A refused, reset or unresolvable connection; undici reports each as `TypeError('fetch failed')`. */
function isConnectionFailure(e: unknown): boolean {
  if (e instanceof TypeError && e.message === 'fetch failed') return true;
  const code = codeOf(e) ?? codeOf((e as { cause?: unknown } | null | undefined)?.cause);
  return typeof code === 'string' && DOWN_CODES.has(code);
}

/**
 * What a failed worker call throws: the caller's own abort untouched (the SSE relay ends on it),
 * our timeout or a dead connection as WorkerDownError (`handle` answers 503), anything else as is.
 */
function failureOf(e: unknown, caller: AbortSignal | undefined, timeout: AbortSignal | undefined): unknown {
  if (caller?.aborted) return e;
  if (timeout?.aborted) return new WorkerDownError('Worker did not answer in time', { cause: e });
  if (isConnectionFailure(e)) return new WorkerDownError('Worker is not reachable', { cause: e });
  return e;
}

/** One request with the bearer token. A body is labelled JSON; a bodiless one carries no type. */
function send(url: string, init: RequestInit, token: string): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${token}`);
  if (init.body != null && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(url, { ...init, headers });
}

/** A worker that refuses the token just read from its file: a 502, since the web cannot fix it. */
const tokenRejected = (): HttpError => new HttpError(502, 'Import service rejected the worker token');

/**
 * Calls the worker's loopback API at `workerUrl() + path`. A 401 means the token was rotated: the
 * file is read again and the request sent once more (so a body must be re-sendable, e.g. a string);
 * a second 401 is a 502. Down or timed out: WorkerDownError.
 */
export async function workerFetch(path: string, init: WorkerInit = {}): Promise<Response> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...rest } = init;
  const caller = rest.signal ?? undefined;
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const signals = [caller, timeout].filter((s) => s !== undefined);
  const request: RequestInit = { ...rest, signal: signals.length > 0 ? AbortSignal.any(signals) : undefined };
  const url = workerUrl() + path;
  try {
    const first = await send(url, request, await workerToken());
    if (first.status !== 401) return first;
    await first.body?.cancel();
    cachedToken = undefined;
    const retried = await send(url, request, await workerToken());
    if (retried.status !== 401) return retried;
    await retried.body?.cancel();
    throw tokenRejected();
  } catch (e) {
    throw failureOf(e, caller, timeout);
  }
}

/**
 * One streamed request to the worker: `body` (an upload chunk's `req.body`) is piped through as it
 * arrives (`duplex: 'half'`, which undici needs for a stream body) and never buffered, so it cannot
 * be sent twice: a 401 drops the cached token for the next request and is a 502 at once. No timeout:
 * a 16 MiB chunk from a slow phone takes as long as it takes, and `signal` (the browser's request)
 * ends it. The caller's headers go as given (no JSON label); the worker's answer is passed back as
 * is. Down: WorkerDownError.
 */
export async function workerStream(
  path: string,
  init: { method: string; headers: HeadersInit; body: ReadableStream<Uint8Array> | null; signal?: AbortSignal },
): Promise<Response> {
  const { headers: given, signal, ...rest } = init;
  const headers = new Headers(given);
  try {
    headers.set('authorization', `Bearer ${await workerToken()}`);
    const res = await fetch(workerUrl() + path, { ...rest, headers, signal, duplex: 'half' } as RequestInit);
    if (res.status !== 401) return res;
    await res.body?.cancel();
    cachedToken = undefined;
    throw tokenRejected();
  } catch (e) {
    throw failureOf(e, signal, undefined);
  }
}

/** The body as parsed JSON, its text when it is not JSON, undefined when empty. A cut-off body: WorkerDownError. */
async function bodyOf(res: Response, caller?: AbortSignal | null): Promise<unknown> {
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    if (caller?.aborted) throw e;
    throw new WorkerDownError('Worker response was cut off', { cause: e });
  }
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Ruling R48: the worker's `error` text, 'validation' for its `{ errors }`, else the bare status. */
function errorMessage(status: number, body: unknown): string {
  const b = typeof body === 'object' && body !== null ? (body as { error?: unknown; errors?: unknown }) : {};
  if (typeof b.error === 'string') return b.error;
  if (b.errors !== undefined) return 'validation';
  return `Worker returned ${status}`;
}

/** `workerFetch` and its body: a 204 resolves undefined, a non-2xx throws HttpError(status, message, body). */
export async function workerJson<T>(path: string, init?: WorkerInit): Promise<T> {
  const res = await workerFetch(path, init);
  const body = await bodyOf(res, init?.signal);
  if (!res.ok) throw new HttpError(res.status, errorMessage(res.status, body), body);
  return body as T;
}

export interface ForwardOptions {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** The worker path, with any query, for this request's route params and URL. */
  path: (params: Record<string, string>, url: URL) => string;
  /** Validates the JSON body; the schema's OUTPUT is what the worker receives. None: the worker gets no body. */
  body?: z.ZodType;
  /** Whether the CSRF header is checked; every method but GET by default. */
  mutating?: boolean;
  /** An empty request body is parsed as `{}` (a schema whose fields are all optional, ruling R63). */
  optionalBody?: boolean;
  /** How long the worker has to answer, in ms (`workerFetch`'s 10 s when omitted, R64). */
  timeoutMs?: number;
}

/** The worker's status and body as this route's response: JSON relayed as is, an empty body (204) as none. */
export async function relay(res: Response): Promise<Response> {
  const data = await bodyOf(res);
  return data === undefined ? new Response(null, { status: res.status }) : json(data, { status: res.status });
}

/**
 * A command route: session, CSRF when mutating, body validation, then the worker's status and JSON
 * relayed as they are (its `{ error }` and `{ errors }` bodies are what the UI shows).
 */
export function forward(opts: ForwardOptions): RouteHandler {
  const mutating = opts.mutating ?? opts.method !== 'GET';
  return handle(async (req, ctx) => {
    const session = requireSession(req);
    if (mutating) requireCsrf(req, session);
    const params = await ctx.params;
    const body = opts.body
      ? JSON.stringify(await readJson(req, opts.body, { optional: opts.optionalBody }))
      : undefined;
    const res = await workerFetch(opts.path(params, new URL(req.url)), { method: opts.method, body, timeoutMs: opts.timeoutMs });
    return relay(res);
  });
}
