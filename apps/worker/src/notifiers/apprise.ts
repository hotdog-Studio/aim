import { z } from 'zod';
import type { NotifyMessage } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { httpUrl, scrubUserinfo } from '../http-url.ts';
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
        // Whoever holds the key can send through the configuration saved under it, as with a token.
        secret: true,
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
  try {
    await send(cfg, msg);
  } catch (e) {
    // The key is part of the address and the URLs hold other services' logins: whatever an error quotes of them goes.
    // The secrets first: the login scrub would cut the front off a URL and leave a remainder no secret matches.
    throw new Error(scrubUserinfo(withoutSecrets(messageOf(e), [cfg.key, ...urlSecrets(cfg.urls)])));
  }
}

/** Parts shorter than this are never removed: a one-letter fragment of a URL would eat letters out of every message. */
const MIN_PART = 4;

/**
 * What of the Apprise URLs an error must not repeat: the whole text, each URL, and what follows each URL's `scheme://` (the account
 * and token), but no fragment under `MIN_PART` characters and never a bare scheme name.
 */
function urlSecrets(urls: string): string[] {
  const each = urls.split(/[\s,]+/).filter((url) => url !== '');
  const afterScheme = each.map((url) => url.slice(url.indexOf('://') + 3));
  const logins = afterScheme.filter((rest) => rest.includes('@')).map((rest) => rest.slice(0, rest.lastIndexOf('@')));
  return [urls, ...each, ...afterScheme, ...logins].filter((part) => part.length >= MIN_PART);
}

/** `text` with every occurrence of each non-empty `secrets` entry removed, longest first (the whole list before its parts). */
function withoutSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets.filter((s) => s !== '').toSorted((a, b) => b.length - a.length)) out = out.split(secret).join('…');
  return out;
}

async function send(cfg: AppriseConfig, msg: NotifyMessage): Promise<void> {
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
