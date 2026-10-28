import { forward } from '../../../../../server/worker-client.ts';

export const runtime = 'nodejs';

export const DELETE = forward({ method: 'DELETE', path: ({ id }) => `/volumes/${encodeURIComponent(id)}/history` });
