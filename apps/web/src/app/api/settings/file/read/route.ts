import { requireCsrf, requireSession } from '../../../../../server/auth.ts';
import { getDb } from '../../../../../server/db.ts';
import { handle, json, readJson } from '../../../../../server/http.ts';
import { readToList } from '../../../../../server/settings-file-list.ts';
import { SETTINGS_FILE_MAX_BYTES, SettingsFileReadBodySchema } from '../../../../../server/settings-file.ts';

export const runtime = 'nodejs';

/**
 * Reads a settings file into the list the owner ticks: 200 `{ head, revision, items, general, cards }`. A locked file with no password
 * is 400 `{ error: 'password' }`; a wrong password or a damaged file 400 `{ error: 'locked', message }`; a file that is not one 400
 * `{ error: 'file', message }`. Nothing is written. The body may be up to 8 MiB.
 */
export const POST = handle(async (req) => {
  const session = requireSession(req);
  requireCsrf(req, session);
  const body = await readJson(req, SettingsFileReadBodySchema, { maxBytes: SETTINGS_FILE_MAX_BYTES });
  return json(await readToList(getDb(), body));
});
