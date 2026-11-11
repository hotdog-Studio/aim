import { z } from 'zod';
import type { NotifyMessage } from '@aim/core/plugins';
import { httpUrl } from '../http-url.ts';
import { httpNotifier, joinUrl, sendJson } from './http.ts';

/** An Apprise API configuration key: letters, digits, `_` and `-`, at most `KEY_MAX`. */
const KEY_CHARS = /^[\w-]+$/;
const KEY_MAX = 64;

export const AppriseConfigSchema = z
  .object({
    url: httpUrl().meta({ title: 'Apprise API address', description: 'Where the Apprise API server answers, such as http://apprise:8000' }),
    key: z
      .string()
      .trim()
      .max(KEY_MAX)
      .refine((key) => key === '' || KEY_CHARS.test(key), 'Letters, digits, _ and - only')
      .default('')
      .meta({
        title: 'Config key',
        description: 'A configuration saved on the Apprise server (POST /notify/<key>); leave empty to send to the Apprise URLs below instead',
      }),
    urls: z
      .string()
      .trim()
      .default('')
      .meta({
        secret: true,
        title: 'Apprise URLs',
        description: 'The services to notify, separated by commas or spaces, such as ntfys://ntfy.sh/aim; ignored when a config key is set',
      }),
  })
  .refine((cfg) => cfg.key !== '' || cfg.urls !== '', { path: ['urls'], message: 'Give a config key, or the Apprise URLs to notify' });
export type AppriseConfig = z.infer<typeof AppriseConfigSchema>;

/**
 * Posts one message to an Apprise API server (G-010): `<url>/notify/<key>` for a configuration the server holds, else the stateless
 * `<url>/notify` with the Apprise URLs in the body. A message with problems is a `failure`, any other `info`; Apprise has no
 * click action, so the job link goes under the text. Redirects are not followed and a failure names only the status
 * (`sendRequest`): the URLs hold the credentials of the services behind them.
 */
async function post(cfg: AppriseConfig, msg: NotifyMessage): Promise<void> {
  const body = msg.url === undefined ? msg.body : `${msg.body}\n${msg.url}`;
  const message = { title: msg.title, body, type: msg.priority === 'high' ? 'failure' : 'info', format: 'text' };
  if (cfg.key === '') {
    await sendJson(joinUrl(cfg.url, 'notify'), { urls: cfg.urls, ...message });
    return;
  }
  await sendJson(joinUrl(cfg.url, `notify/${cfg.key}`), message);
}

export const appriseNotifier = httpNotifier({
  typeId: 'apprise',
  displayName: 'Apprise',
  config: AppriseConfigSchema,
  send: post,
});
