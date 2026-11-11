import { VolumePatchSchema } from '@aim/core/rules';
import { SLOW_TIMEOUT_MS, forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

export const PATCH = forward({
  method: 'PATCH',
  path: ({ id }) => `/volumes/${encodeURIComponent(id)}`,
  body: VolumePatchSchema,
});

// Deleting a card with a large history removes every one of its rows: past the 10 s default (C5-05).
export const DELETE = forward({
  method: 'DELETE',
  path: ({ id }) => `/volumes/${encodeURIComponent(id)}`,
  timeoutMs: SLOW_TIMEOUT_MS,
});
