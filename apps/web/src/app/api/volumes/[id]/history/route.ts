import { SLOW_TIMEOUT_MS, forward } from '../../../../../server/worker-client.ts';

export const runtime = 'nodejs';

// Forgetting a large history is a long delete: past the 10 s default (C5-05).
export const DELETE = forward({
  method: 'DELETE',
  path: ({ id }) => `/volumes/${encodeURIComponent(id)}/history`,
  timeoutMs: SLOW_TIMEOUT_MS,
});
