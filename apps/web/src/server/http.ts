import { ZodError } from 'zod';
import type { z } from 'zod';
import { HttpError } from '@aim/core/events';
import { sessionOf } from './auth.ts';
import { WorkerDownError } from './errors.ts';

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
      const res = await fn(req, ctx);
      const refresh = sessionOf(req)?.refreshCookie;
      if (refresh) res.headers.append('set-cookie', refresh);
      return res;
    } catch (err) {
      return errorResponse(err);
    }
  };
}

/** Parses the JSON body against `schema`; a schema failure throws the ZodError for `handle`. */
export async function readJson<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  return schema.parse(body);
}

/** The first X-Forwarded-For entry (the reverse proxy's client), else 'local'. */
export function clientIp(req: Request): string {
  const first = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return first || 'local';
}
