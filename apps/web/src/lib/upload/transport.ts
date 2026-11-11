import type { ManifestFile, UploadCheck, UploadOffsets } from '@aim/core/upload';
import { ApiError, csrfToken, errorMessages, refusalText } from '../api.ts';
import type { FieldError } from '../api.ts';
import { ignore } from './util.ts';

// How an upload talks to AIM: the calls over the engine's own fetch, and what their answers and
// refusals mean to the engine and its transfer.

export const SIGNED_OUT = 'Signed out. Log in again to continue.';

/** A chunk that gets no answer within `chunkTimeoutMs` is abandoned and asked about again (a connection that went quiet never fails by itself). */
export const CHUNK_BASE_TIMEOUT_MS = 30_000;
/** The slowest rate a chunk is waited for: 32 KiB/s, so an 8 MiB chunk gets about five minutes. */
export const MIN_CHUNK_BYTES_PER_S = 32 * 1024;

/** The rate the worker is allowed to hash a finished file at when it answers the chunk that completed it: 16 MiB/s (R906). */
export const HASH_BYTES_PER_S = 16 * 1024 * 1024;

/**
 * How long a chunk of `bytes` may go unanswered: a base wait, plus the time its bytes need at `MIN_CHUNK_BYTES_PER_S`.
 * The chunk that completes a file (`whole` is the file's size) is answered only after the worker has hashed the whole
 * file, so it also gets `whole` at `HASH_BYTES_PER_S` (R906). Whole milliseconds.
 */
export const chunkTimeoutMs = (bytes: number, whole = 0): number =>
  Math.ceil(CHUNK_BASE_TIMEOUT_MS + (bytes * 1000) / MIN_CHUNK_BYTES_PER_S + (whole * 1000) / HASH_BYTES_PER_S);

/** What the check and the create are sent: the card, any exporter override, and the manifest. */
export interface ManifestBody {
  card: { id: string; name: string };
  exporters?: string[];
  files: ManifestFile[];
}

/** POST /api/uploads's answer: the new job, and the files of the manifest it wants. */
export interface CreatedUpload {
  job_id: number;
  send: number[];
}

/** A chunk's answer: where the server's copy of the file ends, whether it is whole, and whether its checksum failed. */
export interface ChunkAnswer {
  offset: number;
  done: boolean;
  mismatch?: boolean;
}

/** A chunk of a file: its bytes and their `Content-Range`; `whole` is the file's size when this chunk completes it. */
export interface Chunk {
  bytes: Blob;
  range: string;
  whole?: number;
}

interface Request {
  method: 'GET' | 'POST' | 'PUT';
  json?: unknown;
  chunk?: Chunk;
  signal?: AbortSignal;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function requestOf({ method, json, chunk, signal }: Request): RequestInit {
  const headers = new Headers();
  const csrf = csrfToken();
  if (csrf !== undefined) headers.set('X-AIM-CSRF', csrf);
  const init: RequestInit = { method, headers, credentials: 'same-origin' };
  if (signal !== undefined) init.signal = signal;
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json');
    init.body = JSON.stringify(json);
  }
  if (chunk !== undefined) {
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Content-Range', chunk.range);
    init.body = chunk.bytes;
  }
  return init;
}

/** What `apiRaw` answers (a 2xx's JSON, undefined for a 204, else ApiError with `details`), over the engine's own fetch. */
async function answerOf<T>(res: Response): Promise<T> {
  if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;
  const body: unknown = await res.json().catch(ignore);
  const { error, errors, ...details }: Record<string, unknown> = isRecord(body) ? body : {};
  throw new ApiError(res.status, refusalText(error, res), errors as FieldError[] | undefined, details);
}

/**
 * The upload API's calls, each with the CSRF header, over the fetch the engine was given. A call
 * that is refused rejects with an ApiError carrying the answer's details; one that gets no answer,
 * with whatever fetch rejected with.
 */
export class UploadTransport {
  private readonly fetcher: typeof fetch;

  constructor(fetcher: typeof fetch) {
    this.fetcher = fetcher;
  }

  /** POST /api/uploads/check: which files are new, already imported or ignored. */
  check(body: ManifestBody): Promise<UploadCheck> {
    return this.call('/api/uploads/check', { method: 'POST', json: body });
  }

  /** POST /api/uploads: the job that receives the files. */
  create(body: ManifestBody): Promise<CreatedUpload> {
    return this.call('/api/uploads', { method: 'POST', json: body });
  }

  /** GET /api/uploads/{job}: the job's status and phase, and each file's offset. */
  offsets(jobId: number): Promise<UploadOffsets> {
    return this.call(`/api/uploads/${jobId}`, { method: 'GET' });
  }

  /**
   * PUT /api/uploads/{job}/files/{n}: one chunk of file n, aborted by `signal`, or by a `TimeoutError` when no
   * answer comes within `chunkTimeoutMs` of its size (the caller sees a lost answer and asks for the offsets).
   */
  async chunk(jobId: number, n: number, chunk: Chunk, signal: AbortSignal): Promise<ChunkAnswer> {
    const own = new AbortController();
    const stop = (): void => own.abort(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => own.abort(new DOMException('The chunk got no answer in time.', 'TimeoutError')), chunkTimeoutMs(chunk.bytes.size, chunk.whole));
    try {
      return await this.call(`/api/uploads/${jobId}/files/${n}`, { method: 'PUT', chunk, signal: own.signal });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  }

  /** POST /api/uploads/{job}/finish: the browser has sent all it can. */
  finish(jobId: number): Promise<void> {
    return this.call(`/api/uploads/${jobId}/finish`, { method: 'POST' });
  }

  /** POST /api/jobs/{job}/cancel. */
  cancel(jobId: number): Promise<void> {
    return this.call(`/api/jobs/${jobId}/cancel`, { method: 'POST' });
  }

  private async call<T>(path: string, request: Request): Promise<T> {
    return answerOf<T>(await this.fetcher(path, requestOf(request)));
  }
}

/** The job takes chunks. */
export const receiving = (o: UploadOffsets): boolean => o.status === 'running' && o.phase === 'receiving';
/** The job does not take chunks yet: queued, or running but still mounting or scanning. */
export const waiting = (o: UploadOffsets): boolean =>
  o.status === 'queued' || (o.status === 'running' && (o.phase === 'mounting' || o.phase === 'scanning'));

/** A lost answer or a 5xx: worth asking for the offsets again. */
export const isTransient = (err: unknown): boolean => !(err instanceof ApiError) || err.status >= 500;
export const isQueued = (err: unknown): boolean => err instanceof ApiError && err.status === 409 && err.details?.queued === true;
/** A 409 without `queued`: a chunk still arriving or being hashed, a file that failed, or a job that stopped receiving (R260). */
export const conflictOf = (err: unknown): ApiError | undefined => (err instanceof ApiError && err.status === 409 ? err : undefined);
/** A 416's offset: where the server's copy of the file ends. */
export function refusedOffset(err: unknown): number | undefined {
  const offset = err instanceof ApiError && err.status === 416 ? err.details?.offset : undefined;
  return typeof offset === 'number' ? offset : undefined;
}
/** A 401, or a 403 (the CSRF token of an older session, after a login in another tab): this page is signed out. */
export const signedOut = (err: unknown): boolean => err instanceof ApiError && (err.status === 401 || err.status === 403);
/** One line for the panel: signed out for a 401 or 403, else the server's message (the first field error) or "Cannot reach AIM". */
export const messageOf = (err: unknown): string => (signedOut(err) ? SIGNED_OUT : (errorMessages(err)[0] ?? ''));
