import { JobsQuerySchema } from '@aim/core/events';
import { requireSession } from '../../../server/auth.ts';
import { getDb } from '../../../server/db.ts';
import { timeZone } from '../../../server/env.ts';
import { handle, json } from '../../../server/http.ts';
import { listJobs } from '../../../server/queries.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req) => {
  await requireSession(req);
  const query = JobsQuerySchema.parse(Object.fromEntries(new URL(req.url).searchParams));
  // A date-only from/to is a calendar day in TZ, as on the /jobs page (R80).
  return json(listJobs(getDb(), query, timeZone()));
});
