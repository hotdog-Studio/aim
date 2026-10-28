import { forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

export const GET = forward({ method: 'GET', path: () => '/rclone/remotes' });
