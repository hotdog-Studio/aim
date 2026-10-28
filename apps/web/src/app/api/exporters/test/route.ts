import { PluginTestBodySchema } from '@aim/core/events';
import { forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

export const POST = forward({
  method: 'POST',
  path: () => '/plugins/test',
  body: PluginTestBodySchema.omit({ kind: true }).transform((b) => ({ kind: 'exporter' as const, ...b })),
});
