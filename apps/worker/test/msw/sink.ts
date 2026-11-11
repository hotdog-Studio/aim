import { delay, http, HttpResponse } from 'msw';
import type { RequestHandler } from 'msw';

/** One request the sink or the fake Gotify received. */
export interface SinkRequest {
  /** ISO time the request arrived, from the sink's clock. */
  at: string;
  method: string;
  path: string;
  query: Record<string, string>;
  /** The headers a person wants to see; the rest are not recorded. */
  headers: Record<string, string>;
  body: string;
}

export interface SinkState {
  requests: SinkRequest[];
  /** Replaces `Date.now()` as the clock (a test injects a fixed one, R501). */
  now: () => number;
}

export function sinkState(now: () => number = Date.now): SinkState {
  return { requests: [], now };
}

const SHOWN_HEADERS = ['content-type', 'x-aim-event', 'x-aim-signature', 'x-aim-idempotency-key', 'x-gotify-key', 'authorization', 'user-agent'];

const escaped = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

async function record(state: SinkState, request: Request): Promise<SinkRequest> {
  const url = new URL(request.url);
  const entry: SinkRequest = {
    at: new Date(state.now()).toISOString(),
    method: request.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    headers: Object.fromEntries(SHOWN_HEADERS.flatMap((name) => (request.headers.has(name) ? [[name, request.headers.get(name)!]] : []))),
    body: await request.text(),
  };
  state.requests.push(entry);
  return entry;
}

/** The recorded requests, newest first, as a page a browser shows. */
function page(state: SinkState): Response {
  const rows = state.requests.toReversed().map((r) => `<li><b>${escaped([r.at, r.method, r.path].join(' '))}</b><pre>${escaped(JSON.stringify({ query: r.query, headers: r.headers, body: r.body }, null, 2))}</pre></li>`);
  const html = `<!doctype html><meta charset="utf-8"><title>Demo sink</title><h1>Demo sink: ${state.requests.length} requests</h1><p>Newest first. <code>DELETE /</code> clears the list.</p><ul>${rows.join('')}</ul>`;
  return new HttpResponse(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

/**
 * A webhook sink (Task 179, SH-09): records every POST or PUT at any path and answers 200 `{ ok: true }`, after `?delay=<ms>` when the
 * request carries one (so a "sending..." row can be held), `GET /` lists what it holds as a page, `GET /requests` as JSON and
 * `DELETE /` clears it.
 */
export function sinkHandlers(state: SinkState): RequestHandler[] {
  return [
    http.get('*/requests', () => HttpResponse.json(state.requests)),
    http.get('*/', () => page(state)),
    http.delete('*/', () => {
      state.requests.length = 0;
      return new HttpResponse(null, { status: 204 });
    }),
    http.all('*', async ({ request }) => {
      if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'DELETE') return new HttpResponse(null, { status: 404 });
      const entry = await record(state, request);
      const wait = Number(entry.query.delay ?? 0);
      if (Number.isFinite(wait) && wait > 0) await delay(Math.min(wait, 60_000));
      return HttpResponse.json({ ok: true });
    }),
  ];
}

/**
 * Gotify's `POST /message` (Task 179, SH-09): the app token travels in `X-Gotify-Key` and is checked against `appToken`; a
 * message is recorded and answered as Gotify answers it. `GET /message` lists what it holds, for a person.
 */
export function gotifyHandlers(state: SinkState, appToken: string): RequestHandler[] {
  return [
    http.post('*/message', async ({ request }) => {
      if (request.headers.get('x-gotify-key') !== appToken) return HttpResponse.json({ error: 'Unauthorized', errorCode: 401, errorDescription: 'you need to provide a valid access token or user credentials to access this api' }, { status: 401 });
      const entry = await record(state, request);
      const sent = JSON.parse(entry.body || '{}') as { title?: string; message?: string; priority?: number };
      return HttpResponse.json({ id: state.requests.length, appid: 1, message: sent.message ?? '', title: sent.title ?? '', priority: sent.priority ?? 0, date: entry.at });
    }),
    http.get('*/message', () => HttpResponse.json({ messages: state.requests.toReversed() })),
  ];
}
