import { HttpError } from '@aim/core/events';
import { requireSession } from '../../../../../../server/auth.ts';
import { getDb } from '../../../../../../server/db.ts';
import { handle, json } from '../../../../../../server/http.ts';
import { getJobFile, parseRowId } from '../../../../../../server/queries.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req, ctx) => {
  await requireSession(req);
  const params = await ctx.params;
  const jobId = parseRowId(params.id ?? '');
  const rowid = parseRowId(params.rowid ?? '');
  const file = jobId === null || rowid === null ? null : getJobFile(getDb(), jobId, rowid);
  if (!file) throw new HttpError(404, 'File not found');
  return json(file);
});
