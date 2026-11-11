import { PluginTestBodySchema } from '@aim/core/events';
import type { PluginTestBody } from '@aim/core/events';
import { z } from 'zod';
import { requireCsrf, requireSession } from './auth.ts';
import { getDb } from './db.ts';
import { handle, readJson } from './http.ts';
import type { RouteHandler } from './http.ts';
import { restoreTestConfig } from './settings.ts';
import { SLOW_TIMEOUT_MS, relay, workerFetch } from './worker-client.ts';

/** `{ type, config, id? }`: `id` names the saved instance whose masked secrets `config` may carry. */
export const PluginTestRouteBodySchema = PluginTestBodySchema.omit({ kind: true }).extend({ id: z.string().min(1).optional() });

/**
 * POST /api/exporters/test and /api/notifiers/test. The browser only ever holds a saved secret's
 * mask, so with an `id` the masked values are first restored from that stored instance (ruling
 * R66); without one the config goes as sent. The worker's `POST /plugins/test` gets
 * `{ kind, type, config }`, with 30 s to answer (a slow remote, R64), and its status and JSON
 * are relayed as `forward` relays them.
 */
export function pluginTestRoute(kind: PluginTestBody['kind']): RouteHandler {
  return handle(async (req) => {
    const session = requireSession(req);
    requireCsrf(req, session);
    const { id, type, config } = await readJson(req, PluginTestRouteBodySchema);
    const tested = id === undefined ? config : await restoreTestConfig(getDb(), kind, id, { type, config });
    const body: PluginTestBody = { kind, type, config: tested };
    return relay(await workerFetch('/plugins/test', { method: 'POST', body: JSON.stringify(body), timeoutMs: SLOW_TIMEOUT_MS }));
  });
}
