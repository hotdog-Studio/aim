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

export const PUT = handle(async (req) => {
  const session = await requireSession(req);
  requireCsrf(req, session);
  const result = await saveSettings(getDb(), await readJson(req, z.unknown()));
  if (!result.ok) return json({ error: 'validation', errors: result.errors }, { status: 400 });
  return json({ ok: true });
});
