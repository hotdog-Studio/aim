import { MarkReadBodySchema } from '@aim/core/events';
import { forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

// The worker is the only writer of `notifications` (R318). It answers `{ unread }`.
export const POST = forward({ method: 'POST', path: () => '/notifications/read', body: MarkReadBodySchema });
