import { SLOW_TIMEOUT_MS, forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

/**
 * The remote picker. The first call starts rclone's service, which takes 0.15 s on an idle Windows PC and several seconds when its cores are
 * busy; the worker waits up to 20 s for it and then ends the child, so this waits 30 s, not the 10 s default: the worker's answer (a 503 with
 * rclone's own words when the start fails, which this relays as it is for the picker to print) arrives before this timer, which would
 * otherwise end the call as this server's own 503 "Import service restarting".
 */
export const GET = forward({ method: 'GET', path: () => '/rclone/remotes', timeoutMs: SLOW_TIMEOUT_MS });
