import { z } from 'zod';
import type { NotifyMessage } from '@aim/core/plugins';
import { httpUrl } from '../http-url.ts';
import { HeaderValueSchema, httpNotifier, joinUrl, sendJson } from './http.ts';

export const GotifyConfigSchema = z.object({
  server: httpUrl(),
  app_token: HeaderValueSchema.min(1).meta({ secret: true }),
  priority_default: z.number().int().default(5),
  priority_problem: z.number().int().default(8),
});
export type GotifyConfig = z.infer<typeof GotifyConfigSchema>;

/**
 * Pushes through one Gotify application; a problem gets its own priority. The app token goes in
 * the `X-Gotify-Key` header, so no proxy's access log records it with the URL (R113).
 */
async function push(cfg: GotifyConfig, msg: NotifyMessage): Promise<void> {
  const priority = msg.priority === 'high' ? cfg.priority_problem : cfg.priority_default;
  await sendJson(
    joinUrl(cfg.server, 'message'),
    { title: msg.title, message: msg.body, priority },
    { headers: { 'X-Gotify-Key': cfg.app_token } },
  );
}

export const gotifyNotifier = httpNotifier({
  typeId: 'gotify',
  displayName: 'Gotify',
  config: GotifyConfigSchema,
  send: push,
});
