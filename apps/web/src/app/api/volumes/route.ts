import { requireSession } from '../../../server/auth.ts';
import { getDb } from '../../../server/db.ts';
import { handle, json } from '../../../server/http.ts';
import { listVolumes, readStoredSettings } from '../../../server/queries.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req) => {
  await requireSession(req);
  const db = getDb();
  return json(listVolumes(db, readStoredSettings(db)));
});
