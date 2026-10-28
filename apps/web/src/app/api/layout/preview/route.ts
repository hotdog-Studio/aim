import { LayoutPreviewBodySchema } from '@aim/core/events';
import { forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

export const POST = forward({ method: 'POST', path: () => '/layout/preview', body: LayoutPreviewBodySchema });
