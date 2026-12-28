import { readFile } from 'node:fs/promises';
import { HttpError } from '@aim/core/events';
import { thumbPath, thumbStorePath } from '@aim/core/media';
import { requireSession } from '../../../../server/auth.ts';
import { getDb } from '../../../../server/db.ts';
import { configDir } from '../../../../server/env.ts';
import { handle } from '../../../../server/http.ts';
import { parseRowId, thumbSource } from '../../../../server/queries.ts';
import type { ThumbSource } from '../../../../server/queries.ts';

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
 * The file a thumbnail source is kept in: its job's folder when `thumb` is 1, else the store's file of its checksum at the size
 * `thumb` says. A checksum the store refuses (a null, or a value in the table that is no checksum) has no file: the 404.
 */
function thumbFile(source: ThumbSource): string {
  if (source.thumb === 1) return thumbPath(configDir(), source.jobId, source.rowid);
  if (source.checksum === null) throw notFound(); // the store is kept by checksum: a row without one has no file
  try {
    return thumbStorePath(configDir(), source.thumb, source.checksum);
  } catch (e) {
    if (e instanceof RangeError) throw notFound();
    throw e;
  }
}

/**
 * A file's thumbnail: its own; for a file skipped as already imported the importing job's; else one made of a file with the same
 * content (by checksum). The file of a checksum and a size is that content's thumbnail, so a rowid never shows another image
 * and the browser keeps it for a year.
 */
export const GET = handle(async (req, ctx) => {
  requireSession(req);
  const rowid = parseRowId((await ctx.params).rowid ?? '');
  const source = rowid === null ? null : thumbSource(getDb(), rowid);
  if (source === null) throw notFound();
  const webp = await readThumb(thumbFile(source));
  return new Response(webp, {
    headers: { 'content-type': 'image/webp', 'cache-control': 'private, max-age=31536000, immutable' },
  });
});
