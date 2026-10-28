import { forward } from '../../../../../server/worker-client.ts';

export const runtime = 'nodejs';

export const POST = forward({ method: 'POST', path: ({ id }) => `/devices/${encodeURIComponent(id)}/unmount` });
