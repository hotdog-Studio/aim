import { ZodError } from 'zod';
import type { z } from 'zod';
import { HttpError } from '@aim/core/events';
import { sessionOf } from './auth.ts';
import { DatabaseNotReadyError, WorkerDownError } from './errors.ts';

export type RouteHandler = (
  req: Request,
  ctx: { params: Promise<Record<string, string>> },
) => Promise<Response>;

export function json(data: unknown, init?: ResponseInit): Response {
  return Response.json(data, init);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    const extra = isPlainObject(err.body) ? err.body : {};
    return json({ error: err.message, ...extra }, { status: err.status });
  }
  if (err instanceof ZodError) {
    const errors = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    return json({ error: 'validation', errors }, { status: 400 });
  }
  if (err instanceof WorkerDownError) {
    return json({ error: 'Import service restarting' }, { status: 503 });
  }
  // The first start of a fresh install: the worker has not made the database's folder yet. Nothing is logged: it is not a fault.
  if (err instanceof DatabaseNotReadyError) {
    return json({ error: 'AIM is starting' }, { status: 503 });
  }
  console.error(err);
  return json({ error: 'Internal error' }, { status: 500 });
}

/**
 * Wraps a route handler so every thrown error becomes a JSON response. `fn`
 * may be synchronous (a plain SQLite read needs no `await`); a throw from
 * either kind is mapped.
 */
export function handle(
  fn: (...args: Parameters<RouteHandler>) => Response | Promise<Response>,
): RouteHandler {
  return async (req, ctx) => {
    try {
      return withRefreshCookie(req, await fn(req, ctx));
    } catch (err) {
      // An error answer carries the refresh too: the session may have slid before the throw.
      return withRefreshCookie(req, errorResponse(err));
    }
  };
}

/**
 * Appends the slid session's refresh cookie (ruling R57) unless the response already sets or
 * clears the session cookie itself (logout), which wins.
 */
function withRefreshCookie(req: Request, res: Response): Response {
  const refresh = sessionOf(req)?.refreshCookie;
  const sets = res.headers.getSetCookie();
  if (refresh && !sets.some((c) => c.startsWith('aim_session='))) res.headers.append('set-cookie', refresh);
  return res;
}

/**
 * The largest body `readJson` reads unless a route allows more (1 MB); a longer one is 413, so no
 * POST, not even an unauthenticated login, is buffered whole.
 */
export const MAX_BODY_BYTES = 1024 * 1024;

const tooLarge = (): HttpError => new HttpError(413, 'Body too large');

/** One chunk of the body; a stream that fails (the client went away) is a 400, as before the cap. */
async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ReadableStreamReadResult<Uint8Array>> {
  try {
    return await reader.read();
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

/**
 * The body as text, read no further than `maxBytes`: a larger declared Content-Length is
 * refused before reading, a longer stream as soon as it passes the cap. Unless `json`, the first
 * chunk that holds a byte is 415 (the stream is cancelled): an empty body has no type to check (R759).
 */
async function readBodyText(req: Request, maxBytes: number, json: boolean): Promise<string> {
  if (Number(req.headers.get('content-length')) > maxBytes) throw tooLarge();
  if (req.body === null) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let r = await readChunk(reader); !r.done; r = await readChunk(reader)) {
    if (!json && r.value.byteLength > 0) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(415, 'Content-Type must be application/json');
    }
    size += r.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(r.value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Whether the request names `application/json` (parameters such as a charset allowed). Any other
 * type, or none, is 415: a cross-site page can send text/plain, form and multipart bodies with no
 * preflight, and only a JSON content type forces one the app never grants (C5-02).
 */
function isJson(req: Request): boolean {
  const type = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  return type === 'application/json';
}

/**
 * Parses the JSON body (at most `maxBytes`, MAX_BODY_BYTES by default; the upload manifest routes
 * allow MAX_MANIFEST_BYTES) against `schema`; a schema failure throws the ZodError for `handle`.
 * With `optional`, an empty body parses as `{}`. A body with bytes in it must come with
 * `Content-Type: application/json` (415 otherwise); an empty one (no body, or a stream that reads zero
 * bytes) is bodiless whatever its Content-Type: 400, or `{}` when `optional` (R759).
 */
export async function readJson<T>(
  req: Request,
  schema: z.ZodType<T>,
  opts: { optional?: boolean; maxBytes?: number } = {},
): Promise<T> {
  const text = await readBodyText(req, opts.maxBytes ?? MAX_BODY_BYTES, isJson(req));
  if (text === '' && opts.optional) return schema.parse({});
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  return schema.parse(body);
}

/**
 * The rightmost non-empty X-Forwarded-For entry (the one the nearest proxy appended;
 * earlier entries are client-controlled), else 'local'.
 */
export function clientIp(req: Request): string {
  const parts = (req.headers.get('x-forwarded-for') ?? '').split(',').map((p) => p.trim());
  return parts.findLast((p) => p !== '') ?? 'local';
}
