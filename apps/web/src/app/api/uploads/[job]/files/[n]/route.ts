import { HttpError } from '@aim/core/events';
import { MAX_CHUNK_BYTES } from '@aim/core/upload';
import { requireCsrf, requireSession } from '../../../../../../server/auth.ts';
import { handle } from '../../../../../../server/http.ts';
import { relay, workerStream } from '../../../../../../server/worker-client.ts';

export const runtime = 'nodejs';

/** `bytes <start>-<end>/<total>`, the end inclusive (RFC 9110 Content-Range). */
const BYTE_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;
const DIGITS = /^\d+$/;
const RAW = 'application/octet-stream';
/** nginx's "client closed request": the answer to a browser that went away, which nobody reads. */
const CLIENT_GONE = 499;

/**
 * R256: a chunk is raw bytes. A Content-Type other than application/octet-stream (parameters and
 * case aside) is 415, so a JSON body is never appended to a file; none at all is accepted (a
 * `Blob.slice()` carries no type) and forwarded as octet-stream, as the worker requires.
 */
function requireRawBody(req: Request): void {
  const type = req.headers.get('content-type');
  if (type !== null && type.split(';')[0].trim().toLowerCase() !== RAW) {
    throw new HttpError(415, `Chunks must be sent as ${RAW}`);
  }
}

/** The Content-Range header and the bytes it spans, when it is a well-formed byte range (start ≤ end < total), else 400. */
function contentRange(req: Request): { header: string; span: number } {
  const header = req.headers.get('content-range') ?? '';
  const [start = Number.NaN, end = Number.NaN, total = Number.NaN] = BYTE_RANGE.exec(header)?.slice(1).map(Number) ?? [];
  // A header that does not match leaves NaN, which fails both comparisons.
  const ordered = start <= end && end < total;
  if (!ordered) throw new HttpError(400, "Content-Range must be 'bytes <start>-<end>/<total>'");
  return { header, span: end - start + 1 };
}

/**
 * The declared Content-Length, checked before a byte is read: none 411, past MAX_CHUNK_BYTES 413, and not the
 * `span` of the Content-Range 400 (SW-B-11 b: the worker would otherwise wait on, or cut off, a body of another size).
 */
function contentLength(req: Request, span: number): string {
  const header = req.headers.get('content-length');
  if (header === null || !DIGITS.test(header)) throw new HttpError(411, 'Content-Length required');
  if (Number(header) > MAX_CHUNK_BYTES) throw new HttpError(413, 'Chunk too large');
  if (Number(header) !== span) throw new HttpError(400, 'Content-Length must equal the size of the Content-Range');
  return header;
}

/**
 * One chunk of an uploaded file: session and CSRF, then the content type and the two headers checked
 * before anything is forwarded, then the raw body piped to the worker as it arrives, never buffered
 * here (it sits outside the 1 MiB JSON cap). The worker's status and JSON are relayed unchanged: 200
 * `{ offset, done, mismatch? }`, 416 `{ error, offset }`, 409 `{ error, queued? }`, 413, 404.
 *
 * R257: a browser that goes away mid-chunk (a phone that slept) is routine, not an error. Its
 * `req.signal` has already aborted the worker's request; the route ends quietly with a 499 nobody
 * reads instead of logging a 500.
 */
export const PUT = handle(async (req, ctx) => {
  const session = await requireSession(req);
  requireCsrf(req, session);
  requireRawBody(req);
  const range = contentRange(req);
  const length = contentLength(req, range.span);
  const { job, n } = await ctx.params;
  try {
    const res = await workerStream(`/uploads/${encodeURIComponent(job)}/files/${encodeURIComponent(n)}`, {
      method: 'PUT',
      headers: { 'content-type': RAW, 'content-range': range.header, 'content-length': length },
      body: req.body,
      signal: req.signal,
    });
    return await relay(res);
  } catch (e) {
    if (req.signal.aborted) return new Response(null, { status: CLIENT_GONE });
    throw e;
  }
});
