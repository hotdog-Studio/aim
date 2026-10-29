import { readFile } from 'node:fs/promises';
import { HttpError } from '@aim/core/events';
import { thumbPath } from '@aim/core/media';
import { requireSession } from '../../../../server/auth.ts';
import { getDb } from '../../../../server/db.ts';
import { configDir } from '../../../../server/env.ts';
import { handle } from '../../../../server/http.ts';
import { parseRowId, thumbSource } from '../../../../server/queries.ts';

export const runtime = 'nodejs';

const notFound = (): HttpError => new HttpError(404, 'Thumbnail not found');

/** The stored WebP. A flagged row can still have none: "Clear thumbnails" may race a job's thumbnail step. */
async function readThumb(file: string): Promise<Buffer<ArrayBuffer>> {
  try {
    return await readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw notFound();
    throw e;
  }
}

/**
 * A file's thumbnail: its own, or for a file skipped as already imported the one the importing
 * job made. A rowid never shows another image, so the browser keeps it for a year.
 */
export const GET = handle(async (req, ctx) => {
  await requireSession(req);
  const rowid = parseRowId((await ctx.params).rowid ?? '');
  const source = rowid === null ? null : thumbSource(getDb(), rowid);
  if (source === null) throw notFound();
  const webp = await readThumb(thumbPath(configDir(), source.jobId, source.rowid));
  return new Response(webp, {
    headers: { 'content-type': 'image/webp', 'cache-control': 'private, max-age=31536000, immutable' },
  });
});
