import { HttpError } from '@aim/core/events';
import { requireSession } from '../../../../../server/auth.ts';
import { getDb } from '../../../../../server/db.ts';
import { handle, json } from '../../../../../server/http.ts';
import { getJob, jobLog, parseRowId } from '../../../../../server/queries.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req, ctx) => {
  await requireSession(req);
  const id = parseRowId((await ctx.params).id ?? '');
  const db = getDb();
  if (id === null || !getJob(db, id)) throw new HttpError(404, 'Job not found');
  const url = new URL(req.url);
  const rows = jobLog(db, id, url.searchParams.get('after') ?? undefined);
  if (url.searchParams.get('format') === 'text') {
    const text = rows.map((r) => `${r.ts} [${r.level}] ${r.line}`).join('\n');
    return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  return json(rows);
});
