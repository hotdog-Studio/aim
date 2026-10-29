import { z } from 'zod';
import type { Notifier, NotifierType, NotifyMessage, TestResult } from '@aim/core/plugins';
import { HeaderValueSchema, joinUrl, sendJson, sendTest } from './http.ts';

export const GotifyConfigSchema = z.object({
  server: z.url({ protocol: /^https?$/ }),
  app_token: HeaderValueSchema.min(1).meta({ secret: true }),
  priority_default: z.number().int().default(5),
  priority_problem: z.number().int().default(8),
});
export type GotifyConfig = z.infer<typeof GotifyConfigSchema>;

/**
 * Pushes through one Gotify application; a problem gets its own priority. The app token goes in
 * the `X-Gotify-Key` header, so no proxy's access log records it with the URL (R113).
 */
class GotifyNotifier implements Notifier {
  private readonly cfg: GotifyConfig;

  constructor(cfg: GotifyConfig) {
    this.cfg = cfg;
  }

  validate(): Promise<string[]> {
    return Promise.resolve([]);
  }

  test(): Promise<TestResult> {
    return sendTest((msg) => this.send(msg));
  }

  async send(msg: NotifyMessage): Promise<void> {
    const priority = msg.priority === 'high' ? this.cfg.priority_problem : this.cfg.priority_default;
    await sendJson(
      joinUrl(this.cfg.server, 'message'),
      { title: msg.title, message: msg.body, priority },
      { headers: { 'X-Gotify-Key': this.cfg.app_token } },
    );
  }
}

export const gotifyNotifier: NotifierType<typeof GotifyConfigSchema> = {
  pluginKind: 'notifier',
  typeId: 'gotify',
  displayName: 'Gotify',
  config: GotifyConfigSchema,
  create: (_instanceId, config) => new GotifyNotifier(config),
};
