import { isRecord } from './json.ts';
import type { FieldError } from '@aim/core/util';

export class ApiError extends Error {
  status: number;
  errors?: FieldError[];
  /** The answer's other fields: a refused chunk's `offset` (416), a queued upload's `queued` (409). */
  details?: Record<string, unknown>;
  constructor(status: number, message: string, errors?: FieldError[], details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    if (errors !== undefined) this.errors = errors;
    if (details !== undefined) this.details = details;
  }
}

/** The page's CSRF token from its `aim-csrf` meta tag; undefined outside a browser or without one. */
export function csrfToken(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="aim-csrf"]');
  return meta?.content || undefined;
}

/**
 * Marks a request the page sends on its own (a timer, a reconnect, a probe), not for a person's action:
 * the server still authenticates it in full but does not slide the session for it (the owner's D60).
 */
export const AUTOMATIC_HEADER = 'X-AIM-Automatic';

/** The caller's headers plus X-AIM-CSRF when the page carries a token. */
function withCsrf(init: HeadersInit | undefined): Headers {
  const headers = new Headers(init);
  const csrf = csrfToken();
  if (csrf) headers.set('X-AIM-CSRF', csrf);
  return headers;
}

/**
 * What a refusal says: the body's `error` when it is text, else the status text, else "AIM answered <status>"
 * (HTTP/2 has no reason phrase, so a proxy's HTML 502 would otherwise read as an empty message; C5-06).
 */
export function refusalText(error: unknown, res: Response): string {
  const text = typeof error === 'string' ? error : res.statusText;
  return text || `AIM answered ${res.status}`;
}

/** A refusal as ApiError: the body's `error` (else the status text or "AIM answered <status>"), its field `errors`, any other fields on `details`. */
async function refusalOf(res: Response): Promise<ApiError> {
  const body: unknown = await res.json().catch(() => undefined);
  const fields: Record<string, unknown> = isRecord(body) ? body : {};
  const { error, errors, ...details } = fields;
  const message = refusalText(error, res);
  return new ApiError(res.status, message, errors as FieldError[] | undefined, Object.keys(details).length > 0 ? details : undefined);
}

/** A 2xx answer's JSON (undefined for a 204); anything else throws its ApiError. */
async function answerOf<T>(res: Response): Promise<T> {
  if (!res.ok) throw await refusalOf(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function api<T>(
  path: string,
  init: Omit<RequestInit, 'body'> & { json?: unknown; automatic?: boolean } = {},
): Promise<T> {
  const { json, automatic, headers: initHeaders, ...rest } = init;
  const headers = withCsrf(initHeaders);
  if (automatic) headers.set(AUTOMATIC_HEADER, '1');
  const req: RequestInit = { ...rest, headers, credentials: 'same-origin' };
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json');
    req.body = JSON.stringify(json);
  }
  return answerOf<T>(await fetch(path, req));
}

/**
 * A request whose body is not JSON (an upload chunk), sent with the CSRF header and the session
 * cookie as `api()` sends them: the parsed JSON answer (undefined for a 204), else ApiError with the
 * body's `error` as its message and the body's other fields (`offset`, `queued`) on `details`.
 */
export async function apiRaw<T>(
  path: string,
  init: { method: string; body?: BodyInit; headers?: HeadersInit; signal?: AbortSignal },
): Promise<T> {
  const { headers, ...rest } = init;
  return answerOf<T>(await fetch(path, { ...rest, headers: withCsrf(headers), credentials: 'same-origin' }));
}

const UNREACHABLE = 'Cannot reach AIM. Try again.';
/** How long the session probe waits for `/api/state`. */
const SESSION_PROBE_MS = 5000;

/**
 * What to tell the user about a failed call, one line each. A refusal with field errors gives
 * each field's message, prefixed by its path below `scope` (a path equal to `scope` gets no
 * prefix: `'rules.clock_offset'` reads `clock_offset: …` and `'rules'` just the message). Any
 * other refusal gives its own message, and a call that got no answer from AIM says so.
 */
export function errorMessages(err: unknown, scope?: string): string[] {
  if (!(err instanceof ApiError)) return [UNREACHABLE];
  if (!err.errors?.length) return [err.message];
  return err.errors.map(({ path, message }) => {
    let field = path;
    if (scope !== undefined && path === scope) field = '';
    else if (scope !== undefined && path.startsWith(`${scope}.`)) field = path.slice(scope.length + 1);
    return field ? `${field}: ${message}` : message;
  });
}

/**
 * Whether the session is gone: `/api/state` answers 401. Any other answer, or no answer at all
 * (offline, the web app restarting, nothing within 5 s), is not proof of that, so it is false.
 * `automatic` marks a probe the page sends on its own (the event hub's), which must not slide the session (D60);
 * the default is a person's page load (the top bar's), which does.
 */
export async function sessionExpired(opts: { automatic?: boolean } = {}): Promise<boolean> {
  try {
    const res = await fetch('/api/state', {
      credentials: 'same-origin',
      signal: AbortSignal.timeout(SESSION_PROBE_MS),
      ...(opts.automatic ? { headers: { [AUTOMATIC_HEADER]: '1' } } : {}),
    });
    return res.status === 401;
  } catch {
    return false;
  }
}
