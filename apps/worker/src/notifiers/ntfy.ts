import { z } from 'zod';
import type { Notifier, NotifierType, NotifyMessage, TestResult } from '@aim/core/plugins';
import { HeaderValueSchema, joinUrl, sendRequest, sendTest } from './http.ts';

export const NtfyConfigSchema = z.object({
  server: z.url({ protocol: /^https?$/ }).default('https://ntfy.sh'),
  topic: z.string().min(1),
  token: HeaderValueSchema.optional().meta({ secret: true }),
});
export type NtfyConfig = z.infer<typeof NtfyConfigSchema>;

const PLAIN_ASCII = /^[\x20-\x7e]*$/;

/**
 * A header value fetch can send: printable ASCII as is, anything else (an accented card name, the
 * date range's en dash) as an RFC 2047 encoded word, which ntfy decodes.
 */
function headerText(text: string): string {
  return PLAIN_ASCII.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

/** Publishes to one topic: the body as the message, the rest as ntfy headers. */
class NtfyNotifier implements Notifier {
  private readonly cfg: NtfyConfig;

  constructor(cfg: NtfyConfig) {
    this.cfg = cfg;
  }

  validate(): Promise<string[]> {
    return Promise.resolve([]);
  }

  test(): Promise<TestResult> {
    return sendTest((msg) => this.send(msg));
  }

  async send(msg: NotifyMessage): Promise<void> {
    const url = joinUrl(this.cfg.server, encodeURIComponent(this.cfg.topic));
    await sendRequest(url, { method: 'POST', headers: this.headers(msg), body: msg.body });
  }

  private headers(msg: NotifyMessage): Record<string, string> {
    const headers: Record<string, string> = {
      Title: headerText(msg.title),
      Priority: msg.priority === 'high' ? 'high' : 'default',
    };
    if (msg.url !== undefined) headers.Click = msg.url;
    // An empty token is a form left blank, not a credential.
    if (this.cfg.token) headers.Authorization = `Bearer ${this.cfg.token}`;
    return headers;
  }
}

export const ntfyNotifier: NotifierType<typeof NtfyConfigSchema> = {
  pluginKind: 'notifier',
  typeId: 'ntfy',
  displayName: 'ntfy',
  config: NtfyConfigSchema,
  create: (_instanceId, config) => new NtfyNotifier(config),
};
