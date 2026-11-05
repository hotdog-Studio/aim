import { HttpError } from '@aim/core/events';
import { MAX_CHUNK_BYTES } from '@aim/core/upload';
import { requireCsrf, requireSession } from '../../../../../../server/auth.ts';
import { handle } from '../../../../../../server/http.ts';
import { relay, workerStream } from '../../../../../../server/worker-client.ts';

export const runtime = 'nodejs';

/** `bytes <start>-<end>/<total>`, the end inclusive (RFC 9110 Content-Range). */
const BYTE_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;
const DIGITS = /^\d+$/;

/** The Content-Range header when it is a well-formed byte range (start ≤ end < total), else 400. */
function contentRange(req: Request): string {
  const header = req.headers.get('content-range') ?? '';
  const [start = Number.NaN, end = Number.NaN, total = Number.NaN] = BYTE_RANGE.exec(header)?.slice(1).map(Number) ?? [];
  // A header that does not match leaves NaN, which fails both comparisons.
  const ordered = start <= end && end < total;
  if (!ordered) throw new HttpError(400, "Content-Range must be 'bytes <start>-<end>/<total>'");
  return header;
}

/** The declared Content-Length, checked before a byte is read: none 411, past MAX_CHUNK_BYTES 413. */
function contentLength(req: Request): string {
  const header = req.headers.get('content-length');
  if (header === null || !DIGITS.test(header)) throw new HttpError(411, 'Content-Length required');
  if (Number(header) > MAX_CHUNK_BYTES) throw new HttpError(413, 'Chunk too large');
  return header;
}

/**
 * One chunk of an uploaded file: session and CSRF, then the two headers checked before anything is
 * forwarded, then the raw body piped to the worker as it arrives, never buffered here (it sits
 * outside the 1 MiB JSON cap). The worker's status and JSON are relayed unchanged: 200
 * `{ offset, done, mismatch? }`, 416 `{ error, offset }`, 409 `{ error, queued? }`, 413, 404.
 */
export const PUT = handle(async (req, ctx) => {
  const session = await requireSession(req);
  requireCsrf(req, session);
  const range = contentRange(req);
  const length = contentLength(req);
  const { job, n } = await ctx.params;
  const res = await workerStream(`/uploads/${encodeURIComponent(job)}/files/${encodeURIComponent(n)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream', 'content-range': range, 'content-length': length },
    body: req.body,
    signal: req.signal,
  });
  return relay(res);
});
