import { MAX_MANIFEST_BYTES, UploadManifestSchema } from '@aim/core/upload';
import type { UploadCheck } from '@aim/core/upload';
import { requireCsrf, requireSession } from '../../../../server/auth.ts';
import { handle, json, readJson } from '../../../../server/http.ts';
import { SLOW_TIMEOUT_MS, workerJson } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

/**
 * Classifies a manifest against the card's history; nothing is created. The manifest has its own
 * cap (MAX_MANIFEST_BYTES, above the 1 MiB JSON cap) and every relpath is checked here before the
 * worker sees it; classifying 10,000 files gets the worker's slow timeout.
 */
export const POST = handle(async (req) => {
  const session = await requireSession(req);
  requireCsrf(req, session);
  const manifest = await readJson(req, UploadManifestSchema, { maxBytes: MAX_MANIFEST_BYTES });
  const check = await workerJson<UploadCheck>('/uploads/check', {
    method: 'POST',
    body: JSON.stringify(manifest),
    timeoutMs: SLOW_TIMEOUT_MS,
  });
  return json(check);
});
