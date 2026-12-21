import { SLOW_TIMEOUT_MS, forward } from '../../../../../server/worker-client.ts';

export const runtime = 'nodejs';

// An unmount can take longer than the default 10 s.
export const POST = forward({
  method: 'POST',
  path: ({ id }) => `/devices/${encodeURIComponent(id)}/unmount`,
  timeoutMs: SLOW_TIMEOUT_MS,
});
