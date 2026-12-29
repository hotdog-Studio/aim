import { requireCsrf, requireSession } from '../../../../server/auth.ts';
import { getDb } from '../../../../server/db.ts';
import { handle, json, readJson } from '../../../../server/http.ts';
import { SettingsFileSaveBodySchema, saveToFile } from '../../../../server/settings-file.ts';

export const runtime = 'nodejs';

/**
 * Builds a settings file from what this AIM holds now. The body is `{ secrets: false }` or `{ secrets: true, password }`. Answers 200
 * `{ name, file, left_out, left_out_fields }`: the file as an object for the browser to download (with `secrets`, only its head is readable),
 * the instances a file without keys left out because this AIM cannot describe their type, and the links and names it left out because they
 * can work as a password. A password under 8 characters is 400
 * `{ error: 'validation', errors }`. 503 when the worker is down (a file without keys needs its plugin list).
 */
export const POST = handle(async (req) => {
  const session = requireSession(req);
  requireCsrf(req, session);
  return json(await saveToFile(getDb(), await readJson(req, SettingsFileSaveBodySchema)));
});
