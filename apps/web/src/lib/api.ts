export interface FieldError {
  path: string;
  message: string;
}

export class ApiError extends Error {
  status: number;
  errors?: FieldError[];
  constructor(status: number, message: string, errors?: FieldError[]) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    if (errors !== undefined) this.errors = errors;
  }
}

function csrfToken(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="aim-csrf"]');
  return meta?.content || undefined;
}

export async function api<T>(path: string, init: Omit<RequestInit, 'body'> & { json?: unknown } = {}): Promise<T> {
  const { json, headers: initHeaders, ...rest } = init;
  const headers = new Headers(initHeaders);
  const csrf = csrfToken();
  if (csrf) headers.set('X-AIM-CSRF', csrf);
  const req: RequestInit = { ...rest, headers, credentials: 'same-origin' };
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json');
    req.body = JSON.stringify(json);
  }
  const res = await fetch(path, req);
  if (!res.ok) {
    const body = (await res.json().catch(() => undefined)) as { error?: string; errors?: FieldError[] } | undefined;
    throw new ApiError(res.status, body?.error ?? res.statusText, body?.errors);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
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
 */
export async function sessionExpired(): Promise<boolean> {
  try {
    const res = await fetch('/api/state', { credentials: 'same-origin', signal: AbortSignal.timeout(SESSION_PROBE_MS) });
    return res.status === 401;
  } catch {
    return false;
  }
}
