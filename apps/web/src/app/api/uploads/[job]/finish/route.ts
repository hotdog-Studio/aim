import { forward } from '../../../../../server/worker-client.ts';

export const runtime = 'nodejs';

/** Goes on with what has arrived (the rest becomes `not_received`); the worker's 204 relayed. */
export const POST = forward({ method: 'POST', path: ({ job }) => `/uploads/${encodeURIComponent(job)}/finish` });
