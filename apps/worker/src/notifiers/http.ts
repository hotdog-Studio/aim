import type { NotifyMessage, TestResult } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';

/**
 * A request still unanswered after this is aborted. The queue gives up on a send at 10 s
 * already; this stops the abandoned request itself, and bounds `test()`, which has no queue.
 */
const REQUEST_TIMEOUT_MS = 10_000;

const TEST_TITLE = 'AIM test notification';
const TEST_BODY = 'If you can read this, notifications work.';

/** `base` (one trailing slash dropped) and `rest`, joined by a slash. */
export function joinUrl(base: string, rest: string): string {
  const root = base.endsWith('/') ? base.slice(0, -1) : base;
  return `${root}/${rest}`;
}

/** Sends one request; a non-2xx answer throws `<status> <statusText>`. The answer's body is not used. */
export async function sendRequest(url: string, init: RequestInit): Promise<void> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  // Read to the end so the connection is released (the timeout covers the body too).
  await res.arrayBuffer();
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
}

/**
 * `body` as JSON; `headers` are laid over `Content-Type: application/json`, so they may replace it.
 * A header name or value fetch refuses is a rejection like any other failure.
 */
export async function sendJson(
  url: string,
  body: unknown,
  opts: { method?: string; headers?: Record<string, string> } = {},
): Promise<void> {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  for (const [name, value] of Object.entries(opts.headers ?? {})) headers.set(name, value);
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
export async function sendTest(send: (msg: NotifyMessage) => Promise<void>): Promise<TestResult> {
  try {
    await send(testMessage());
    return { ok: true, message: 'Test notification sent' };
  } catch (e) {
    return { ok: false, message: messageOf(e) };
  }
}
