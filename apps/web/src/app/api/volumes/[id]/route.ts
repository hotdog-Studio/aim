import { VolumePatchSchema } from '@aim/core/rules';
import { forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

export const PATCH = forward({
  method: 'PATCH',
  path: ({ id }) => `/volumes/${encodeURIComponent(id)}`,
  body: VolumePatchSchema,
});

export const DELETE = forward({ method: 'DELETE', path: ({ id }) => `/volumes/${encodeURIComponent(id)}` });
