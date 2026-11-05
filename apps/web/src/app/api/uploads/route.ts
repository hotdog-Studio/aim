import { MAX_MANIFEST_BYTES, UploadManifestSchema } from '@aim/core/upload';
import { requireCsrf, requireSession } from '../../../server/auth.ts';
import { handle, json, readJson } from '../../../server/http.ts';
import { SLOW_TIMEOUT_MS, workerJson } from '../../../server/worker-client.ts';

export const runtime = 'nodejs';

/**
 * Starts an upload job from the same manifest the check call took (same cap, same relpath check):
 * 202 `{ job_id, send }`, the numbers of the files the browser sends. The worker classifies again
 * and writes the whole inventory, so it gets the slow timeout.
 */
export const POST = handle(async (req) => {
  const session = await requireSession(req);
  requireCsrf(req, session);
  const manifest = await readJson(req, UploadManifestSchema, { maxBytes: MAX_MANIFEST_BYTES });
  const created = await workerJson<{ job_id: number; send: number[] }>('/uploads', {
    method: 'POST',
    body: JSON.stringify(manifest),
    timeoutMs: SLOW_TIMEOUT_MS,
  });
  return json(created, { status: 202 });
});
