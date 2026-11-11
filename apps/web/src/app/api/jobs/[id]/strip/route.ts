import { z } from 'zod';
import { HttpError } from '@aim/core/events';
import { STRIP_MAX_LIMIT, STRIP_PAGE_SIZE } from '../../../../../lib/thumb-strip.ts';
import { requireSession } from '../../../../../server/auth.ts';
import { getDb } from '../../../../../server/db.ts';
import { handle, json } from '../../../../../server/http.ts';
import { getJob, parseRowId, thumbStripFiles, thumbStripTotal } from '../../../../../server/queries.ts';

export const runtime = 'nodejs';

/** `after`: the rowid of the last tile held (0 for the first page); `limit`: tiles wanted. */
const StripQuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(STRIP_MAX_LIMIT).default(STRIP_PAGE_SIZE),
});

/** The job page's thumbnail strip, a page at a time (R170): `{ items: StripFile[], total }`, rowid order, ignored files left out. */
export const GET = handle(async (req, ctx) => {
  await requireSession(req);
  const id = parseRowId((await ctx.params).id ?? '');
  const db = getDb();
  if (id === null || !getJob(db, id)) throw new HttpError(404, 'Job not found');
  const query = StripQuerySchema.parse(Object.fromEntries(new URL(req.url).searchParams));
  return json({ items: thumbStripFiles(db, id, query), total: thumbStripTotal(db, id) });
});
