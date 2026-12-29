import { requireCsrf, requireSession } from '../../../../../server/auth.ts';
import { getDb } from '../../../../../server/db.ts';
import { handle, json, readJson } from '../../../../../server/http.ts';
import { applyFromFile } from '../../../../../server/settings-file-apply.ts';
import { SETTINGS_FILE_MAX_BYTES, SettingsFileApplyBodySchema } from '../../../../../server/settings-file.ts';

export const runtime = 'nodejs';

/**
 * Brings in the ticked items of a settings file through the checks a save on the Settings page runs. 200 `{ ok, revision, reloaded,
 * came_in, switched_off, left_out, cards }` once the document is written; 409 `{ error: 'stale', list }` when the stored document moved
 * on since the list was made (nothing is saved); 400 `{ error: 'validation', items, cards, errors }` when the check refuses (nothing is
 * saved), or the read's 400s for the file; 503 when the worker was down before the write. The body may be up to 8 MiB.
 */
export const POST = handle(async (req) => {
  const session = requireSession(req);
  requireCsrf(req, session);
  const result = await applyFromFile(getDb(), await readJson(req, SettingsFileApplyBodySchema, { maxBytes: SETTINGS_FILE_MAX_BYTES }));
  if (result.kind === 'stale') return json({ error: 'stale', list: result.list }, { status: 409 });
  if (result.kind === 'refused') return json({ error: 'validation', items: result.items, cards: result.cards, errors: result.errors }, { status: 400 });
  return json(result.answer);
});
