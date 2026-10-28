import { z } from 'zod';
import { requireCsrf, requireSession } from '../../../server/auth.ts';
import { getDb } from '../../../server/db.ts';
import { handle, json, readJson } from '../../../server/http.ts';
import { readSettingsMasked, saveSettings } from '../../../server/settings.ts';

export const runtime = 'nodejs';

export const GET = handle(async (req) => {
  await requireSession(req);
  return json(await readSettingsMasked(getDb()));
});

/**
 * Saves the whole document: 200 `{ ok: true, reloaded }` once it is written (`reloaded: false`
 * when the worker was down for the reload, R85), 400 `{ error: 'validation', errors }`, or 503
 * when the worker was down before the write, and nothing was saved.
 */
export const PUT = handle(async (req) => {
  const session = await requireSession(req);
  requireCsrf(req, session);
  const result = await saveSettings(getDb(), await readJson(req, z.unknown()));
  if (!result.ok) return json({ error: 'validation', errors: result.errors }, { status: 400 });
  return json({ ok: true, reloaded: result.reloaded });
});
