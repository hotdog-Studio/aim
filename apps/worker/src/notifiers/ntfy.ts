import { z } from 'zod';
import type { NotifyMessage } from '@aim/core/plugins';
import { httpUrl } from '../http-url.ts';
import { HeaderValueSchema, httpNotifier, joinUrl, sendRequest } from './http.ts';

export const NtfyConfigSchema = z.object({
  server: httpUrl().default('https://ntfy.sh'),
  topic: z.string().min(1).meta({ omit_from_file: true }),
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

function headersOf(cfg: NtfyConfig, msg: NotifyMessage): Record<string, string> {
  // ntfy takes the message's own priority names, `default` and `high`.
  const headers: Record<string, string> = { Title: headerText(msg.title), Priority: msg.priority };
  if (msg.url !== undefined) headers.Click = msg.url;
  // An empty token is a form left blank, not a credential.
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  return headers;
}

/** Publishes to one topic: the body as the message, the rest as ntfy headers. */
async function publish(cfg: NtfyConfig, msg: NotifyMessage): Promise<void> {
  const url = joinUrl(cfg.server, encodeURIComponent(cfg.topic));
  await sendRequest(url, { method: 'POST', headers: headersOf(cfg, msg), body: msg.body });
}

export const ntfyNotifier = httpNotifier({
  typeId: 'ntfy',
  displayName: 'ntfy',
  config: NtfyConfigSchema,
  send: publish,
});
