import { HttpError } from '@aim/core/events';
import { requireSession } from '../../../../server/auth.ts';
import { getDb } from '../../../../server/db.ts';
import { handle, json } from '../../../../server/http.ts';
import { getJob, parseRowId } from '../../../../server/queries.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req, ctx) => {
  await requireSession(req);
  const id = parseRowId((await ctx.params).id ?? '');
  const job = id === null ? null : getJob(getDb(), id);
  if (!job) throw new HttpError(404, 'Job not found');
  return json(job);
});
