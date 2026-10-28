import { JobsQuerySchema } from '@aim/core/events';
import { requireSession } from '../../../server/auth.ts';
import { getDb } from '../../../server/db.ts';
import { handle, json } from '../../../server/http.ts';
import { listJobs } from '../../../server/queries.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req) => {
  await requireSession(req);
  const query = JobsQuerySchema.parse(Object.fromEntries(new URL(req.url).searchParams));
  return json(listJobs(getDb(), query));
});
