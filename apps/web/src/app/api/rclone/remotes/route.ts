import { SLOW_TIMEOUT_MS, forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

/**
 * The remote picker. The first call starts rclone's service, which takes 0.15 s on an idle Windows PC and several seconds when its cores are
 * busy; the worker waits up to 25 s for it, so this waits 30 s, not the 10 s default, and the page is told what rclone said.
 */
export const GET = forward({ method: 'GET', path: () => '/rclone/remotes', timeoutMs: SLOW_TIMEOUT_MS });
