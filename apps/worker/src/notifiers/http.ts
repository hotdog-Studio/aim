import { z } from 'zod';
import type { NotifierType, NotifyMessage, TestResult } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';

/**
 * A request still unanswered after this is aborted. The queue gives up on a send at 10 s
 * already; this stops the abandoned request itself, and bounds `test()`, which has no queue.
 */
const REQUEST_TIMEOUT_MS = 10_000;

const TEST_TITLE = 'AIM test notification';
const TEST_BODY = 'If you can read this, notifications work.';

/** What an HTTP header value may hold: tab, printable ASCII and obs-text, no control character. */
const HEADER_VALUE = /^[\t\x20-\x7e\u0080-\u00ff]*$/;
/** An HTTP header name: an RFC 7230 token. */
const HEADER_NAME = /^[\w!#$%&'*+.^`|~-]+$/;

/** A header value in a notifier's settings: trimmed (a pasted token's newline goes), then no control character. */
export const HeaderValueSchema = z.string().trim().regex(HEADER_VALUE, 'Not a valid header value');

/** A notifier's custom headers: each name an HTTP token, each value as `HeaderValueSchema`. */
export const HeaderRecordSchema = z.record(z.string().regex(HEADER_NAME), HeaderValueSchema, {
  error: (issue) => (issue.code === 'invalid_key' ? 'Not a valid header name' : undefined),
});

/** `base` with `segment` appended to its path; a query string `base` has is kept. */
export function joinUrl(base: string, segment: string): string {
  const url = new URL(base);
  url.pathname = url.pathname.endsWith('/') ? url.pathname + segment : `${url.pathname}/${segment}`;
  url.hash = '';
  return url.href;
}

/**
 * `entries` as fetch headers. A name or value fetch refuses fails naming the header only: fetch's
 * own error repeats the value, which may be a token, into the notification log.
 */
export function headersOf(entries: Readonly<Record<string, string>>): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(entries)) {
    try {
      headers.set(name, value);
    } catch {
      throw new Error(`Header ${JSON.stringify(name)} has an invalid value`);
    }
  }
  return headers;
}

/** One request as a notifier sends it. */
export interface HttpRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** Aborts the request, its answer's body included, after this long. Default 10 s. */
  readonly timeoutMs?: number;
}

/**
 * Sends one request; a non-2xx answer throws `<status> <statusText>`. A redirect is not followed (C3-02, as for the exporters, R590):
 * fetch would re-send a 301/302/303 answer to a POST as a body-less GET that passes `res.ok`, recorded as delivered, and would carry
 * a custom header (`X-Gotify-Key`, a webhook's own) to another origin. A 3xx fails and tells the user to set the final address.
 * The answer's body is read to the end so the connection is released, and not used: once a 2xx came, the message was
 * delivered, so a body that breaks off is no failure, and no retry pushes it twice.
 */
export async function sendRequest(url: string, req: HttpRequest): Promise<void> {
  const headers = headersOf(req.headers);
  const res = await fetch(url, {
    method: req.method,
    headers,
    body: req.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(req.timeoutMs ?? REQUEST_TIMEOUT_MS),
  });
  // The timeout covers the body too; whatever it ends with, the status has decided.
  await res.arrayBuffer().catch(() => undefined);
  const status = `${res.status} ${res.statusText}`.trim();
  if (res.status >= 300 && res.status < 400) throw new Error(`${status} — set the final address`);
  if (!res.ok) throw new Error(status);
}

/**
 * `body` as JSON; `headers` are laid over `Content-Type: application/json`, so they may replace it.
 * A header name or value fetch refuses is a rejection like any other failure.
 */
export async function sendJson(
  url: string,
  body: unknown,
  opts: { method?: string; headers?: Readonly<Record<string, string>> } = {},
): Promise<void> {
  const headers = { 'Content-Type': 'application/json', ...opts.headers };
  await sendRequest(url, { method: opts.method ?? 'POST', headers, body: JSON.stringify(body) });
}

/** The fixed test message, on a synthetic `system.error` event. */
function testMessage(): NotifyMessage {
  return {
    event: { name: 'system.error', at: new Date().toISOString(), message: TEST_TITLE },
    title: TEST_TITLE,
    body: TEST_BODY,
    priority: 'default',
  };
}

/** Sends the test message through `send`; a failure is a not-ok result, never a throw. */
async function sendTest(send: (msg: NotifyMessage) => Promise<void>): Promise<TestResult> {
  try {
    await send(testMessage());
    return { ok: true, message: 'Test notification sent' };
  } catch (e) {
    return { ok: false, message: messageOf(e) };
  }
}

/** What a built-in HTTP notifier type supplies: its names, its settings schema and one send. */
export interface HttpNotifierDef<C extends z.ZodType> {
  readonly typeId: string;
  readonly displayName: string;
  readonly config: C;
  /** Delivers `msg` with the instance's parsed settings; rejects on any failure. */
  send(cfg: z.infer<C>, msg: NotifyMessage): Promise<void>;
}

/**
 * The notifier type around `def.send`, shared by ntfy, Gotify and the webhook: its settings need
 * no check beyond the schema, so `validate()` finds nothing and never contacts the server, and
 * `test()` sends the fixed test message.
 */
export function httpNotifier<C extends z.ZodType>(def: HttpNotifierDef<C>): NotifierType<C> {
  return {
    pluginKind: 'notifier',
    typeId: def.typeId,
    displayName: def.displayName,
    config: def.config,
    create: (_instanceId, cfg) => {
      const send = (msg: NotifyMessage): Promise<void> => def.send(cfg, msg);
      return { validate: () => Promise.resolve([]), test: () => sendTest(send), send };
    },
  };
}
