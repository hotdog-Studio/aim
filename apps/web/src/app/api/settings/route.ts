import { z } from 'zod';
import { requireCsrf, requireSession } from '../../../server/auth.ts';
import { getDb } from '../../../server/db.ts';
import { handle, json, readJson } from '../../../server/http.ts';
import { readSettingsMasked, saveSettings } from '../../../server/settings.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req) => {
  requireSession(req);
  return json(await readSettingsMasked(getDb()));
});

/**
 * Saves the whole document, plus an optional top-level `revision` (the one it was built on): 200
 * `{ ok: true, reloaded, revision }` once it is written (`reloaded: false` when the worker did
 * not reload it, R85; `revision` is the new one; `warnings` is added when an enabled instance needs
 * a tool that is not installed, Task 190), 400 `{ error: 'validation', errors }`, 409
 * `{ error: 'stale', settings, revision }` when the stored document moved on (nothing is saved;
 * `settings` is what GET answers now), or 503 when the worker was down before the write, and
 * nothing was saved.
 */
export const PUT = handle(async (req) => {
  const session = requireSession(req);
  requireCsrf(req, session);
  const result = await saveSettings(getDb(), await readJson(req, z.unknown()));
  if (!result.ok) {
    if ('stale' in result) return json({ error: 'stale', settings: result.settings, revision: result.revision }, { status: 409 });
    return json({ error: 'validation', errors: result.errors }, { status: 400 });
  }
  return json({ ok: true, reloaded: result.reloaded, revision: result.revision, ...(result.warnings === undefined ? {} : { warnings: result.warnings }) });
});
