import { HttpError, JobFilesQuerySchema } from '@aim/core/events';
import { requireSession } from '../../../../../server/auth.ts';
import { getDb } from '../../../../../server/db.ts';
import { handle, json } from '../../../../../server/http.ts';
import { exporterIdsOf, getJob, jobFilesCsv, jobFilesTree, listJobFiles, parseRowId } from '../../../../../server/queries.ts';

export const runtime = 'nodejs';

/** Larger than any card; the tree and the csv ignore pagination. */
const EVERYTHING = 1_000_000_000;

export const GET = handle(async (req, ctx) => {
  await requireSession(req);
  const id = parseRowId((await ctx.params).id ?? '');
  const db = getDb();
  const job = id === null ? null : getJob(db, id);
  if (id === null || !job) throw new HttpError(404, 'Job not found');
  const query = JobFilesQuerySchema.parse(Object.fromEntries(new URL(req.url).searchParams));

  if (query.format === 'csv') {
    const { items } = listJobFiles(db, id, { ...query, page: 1, per_page: EVERYTHING });
    return new Response(jobFilesCsv(items, exporterIdsOf(job)), {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="job-${id}-files.csv"`,
      },
    });
  }
  if (query.view === 'tree') {
    const { items, counts } = listJobFiles(db, id, { ...query, page: 1, per_page: EVERYTHING });
    return json({ tree: jobFilesTree(items), counts });
  }
  const { items, total, counts } = listJobFiles(db, id, query);
  return json({ items, total, counts, page: query.page, per_page: query.per_page });
});
