import { z } from 'zod';
import { NOTIFY_EVENTS } from '@aim/core/notifications';
import type { NotifyEventName } from '@aim/core/notifications';
import type { NotifyMessage } from '@aim/core/plugins';
import { httpUrl } from '../http-url.ts';
import { HeaderValueSchema, httpNotifier, joinUrl, sendJson } from './http.ts';

/**
 * One optional integer per event: the object form (not a record) so Settings draws a field for each, left empty to keep the event's
 * level. Strict, so a misspelt event is refused instead of silently never matching.
 */
const PriorityByEventSchema = z
  .strictObject(
    Object.fromEntries(NOTIFY_EVENTS.map((name) => [name, z.number().int().optional()])) as Record<NotifyEventName, z.ZodOptional<z.ZodNumber>>,
  )
  // After `optional()`: a title set before it is not on the optional wrapper the field is, and Settings would label the field by its key.
  .optional()
  .meta({
    title: 'Priority per event',
    description: 'Gotify priority of each event; an event left empty uses Priority default, or Priority problem for a job with problems',
  });

export const GotifyConfigSchema = z.object({
  server: httpUrl(),
  app_token: HeaderValueSchema.min(1).meta({ secret: true }),
  priority_default: z.number().int().default(5),
  priority_problem: z.number().int().default(8),
  priority_by_event: PriorityByEventSchema,
});
export type GotifyConfig = z.infer<typeof GotifyConfigSchema>;

/**
 * Pushes through one Gotify application. The priority is the event's own when `priority_by_event` names it (G-006), else the
 * problem level for a message with problems and the default level for any other. The app token goes in
 * the `X-Gotify-Key` header, so no proxy's access log records it with the URL (R113).
 */
async function push(cfg: GotifyConfig, msg: NotifyMessage): Promise<void> {
  const level = msg.priority === 'high' ? cfg.priority_problem : cfg.priority_default;
  const priority = cfg.priority_by_event?.[msg.event.name] ?? level;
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
