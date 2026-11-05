import { forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

/** What a resuming browser reads: the job's status and phase and each wanted file's received offset. */
export const GET = forward({ method: 'GET', path: ({ job }) => `/uploads/${encodeURIComponent(job)}` });
