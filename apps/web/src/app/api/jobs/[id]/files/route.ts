import { HttpError, JobFilesQuerySchema } from '@aim/core/events';
import { requireSession } from '../../../../../server/auth.ts';
import { getDb } from '../../../../../server/db.ts';
import { handle, json } from '../../../../../server/http.ts';
import {
  allJobFiles,
  getJob,
  jobFileCounts,
  jobFilesCsv,
  jobFilesTree,
  listJobFiles,
  pageOfRow,
  parseRowId,
} from '../../../../../server/queries.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req, ctx) => {
  await requireSession(req);
  const id = parseRowId((await ctx.params).id ?? '');
  const db = getDb();
  const job = id === null ? null : getJob(db, id);
  if (id === null || !job) throw new HttpError(404, 'Job not found');
  const query = JobFilesQuerySchema.parse(Object.fromEntries(new URL(req.url).searchParams));

  // The csv and the tree take every matching file and ignore paging.
  if (query.format === 'csv') {
    const exporters = job.exporter_summary.map(({ exporter_id, type }) => ({ id: exporter_id, type }));
    return new Response(jobFilesCsv(allJobFiles(db, id, query), exporters), {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="job-${id}-files.csv"`,
      },
    });
  }
  if (query.view === 'tree') {
    return json({ tree: jobFilesTree(allJobFiles(db, id, query)), counts: jobFileCounts(db, id) });
  }
  // `around` asks for the page that holds that file, the first page when the list leaves it out (R122).
  const page = query.around === undefined ? query.page : (pageOfRow(db, id, query.around, query) ?? 1);
  const { items, total, counts } = listJobFiles(db, id, { ...query, page });
  return json({ items, total, counts, page, per_page: query.per_page });
});
