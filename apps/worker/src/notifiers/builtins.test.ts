import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { delay, http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { migrateDb, openDb, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { NotifyMessage } from '@aim/core/plugins';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { builtinRegistry } from '../plugins/load.ts';
import { GotifyConfigSchema, gotifyNotifier } from './gotify.ts';
import { sendRequest } from './http.ts';
import { NtfyConfigSchema, ntfyNotifier } from './ntfy.ts';
import { WebhookConfigSchema, webhookNotifier } from './webhook.ts';

const NTFY = 'https://ntfy.test';
const GOTIFY = 'https://gotify.test';
const HOOK = 'https://hooks.test/api/webhook/aim';

/** One request as the mock server received it; header names are lower case. */
interface Captured {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterAll(() => server.close());

let requests: Captured[];
/** The mock server's answer; with `brokenBody` its body breaks off before the first byte. */
let answer: { status: number; statusText: string; brokenBody?: boolean; headers?: Record<string, string> };

/** A body whose read fails, as a connection reset after the status line would. */
const brokenBody = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error('socket reset'));
    },
  });

beforeEach(() => {
  requests = [];
  answer = { status: 200, statusText: 'OK' };
  server.resetHandlers(
    ...['https://ntfy.sh', NTFY, GOTIFY, 'https://hooks.test'].map((origin) =>
      http.all(`${origin}/*`, async ({ request }) => {
        requests.push({
          method: request.method,
          url: request.url,
          headers: Object.fromEntries(request.headers),
          body: await request.text(),
        });
        const { brokenBody: broken, ...init } = answer;
        return new HttpResponse(broken ? brokenBody() : '{}', init);
      }),
    ),
  );
});

const AT = '2026-10-29T10:00:00.000Z';

const JOB: Omit<JobRow, 'settings_snapshot'> = {
  id: 42,
  volume_id: 'v1',
  trigger: 'auto',
  exporters: null,
  status: 'partial',
  phase: null,
  files_total: 14,
  files_done: 12,
  files_skipped: 0,
  files_failed: 2,
  files_ignored: 0,
  files_partial: 0,
  bytes_total: 6_400_000_000,
  bytes_done: 6_400_000_000,
  photos: 12,
  videos: 2,
  audio: 0,
  date_min: '2026-10-01T09:00:00',
  date_max: '2026-10-03T18:00:00',
  message: null,
  started_at: '2026-10-29T09:00:00.000Z',
  finished_at: '2026-10-29T09:04:12.000Z',
  retry_of: null,
};

/** A partial job, as the queue renders it with `AIM_PUBLIC_URL` set. */
const PROBLEM: NotifyMessage = {
  event: { name: 'job.problem', at: AT, job: JOB },
  title: 'AIM: Card A imported',
  body: '12 files (6.4 GB) in 4 min 12 s. 2 failed.',
  url: 'https://aim.local/jobs/42',
  priority: 'high',
};

/** A card event: no job, no link. */
const DETECTED: NotifyMessage = {
  event: { name: 'card.detected', at: AT },
  title: 'AIM: card detected',
  body: 'Card A',
  priority: 'default',
};

const TEST_TITLE = 'AIM test notification';
const TEST_BODY = 'If you can read this, notifications work.';

const ntfy = (config: Record<string, unknown>) => ntfyNotifier.create('phone', NtfyConfigSchema.parse(config));
const gotify = (config: Record<string, unknown> = {}) =>
  gotifyNotifier.create('desk', GotifyConfigSchema.parse({ server: GOTIFY, app_token: 'app-token', ...config }));
const webhook = (config: Record<string, unknown> = {}) =>
  webhookNotifier.create('ha', WebhookConfigSchema.parse({ url: HOOK, ...config }));

const only = (): Captured => {
  expect(requests).toHaveLength(1);
  return requests[0]!;
};

describe('built-in notifiers', () => {
  it('are registered as built-ins whose token, app token and headers are secret', () => {
    const reg = builtinRegistry();
    const described = reg.describe().filter((d) => d.kind === 'notifier');
    expect(described.map((d) => [d.typeId, d.displayName, d.builtin, d.supportsTest])).toEqual([
      ['ntfy', 'ntfy', true, true],
      ['gotify', 'Gotify', true, true],
      ['webhook', 'Webhook', true, true],
      ['apprise', 'Apprise', true, true],
    ]);
    const properties = (typeId: string) =>
      described.find((d) => d.typeId === typeId)!.schema.properties as Record<string, Record<string, unknown>>;
    expect(properties('ntfy').token).toMatchObject({ type: 'string', secret: true });
    expect(properties('ntfy').topic!.secret).toBeUndefined();
    expect(properties('gotify').app_token).toMatchObject({ type: 'string', secret: true });
    expect(properties('gotify').server!.secret).toBeUndefined();
    expect(properties('webhook').headers).toMatchObject({ type: 'object', secret: true });
    expect(properties('webhook').url!.secret).toBeUndefined();
    expect(reg.errors).toEqual([]);
  });

  it('fill their defaults and reject settings that cannot be sent to', () => {
    expect(NtfyConfigSchema.parse({ topic: 'aim' })).toEqual({ server: 'https://ntfy.sh', topic: 'aim' });
    expect(NtfyConfigSchema.safeParse({ topic: '' }).success).toBe(false);
    expect(NtfyConfigSchema.safeParse({ server: 'ntfy', topic: 'aim' }).success).toBe(false);
    expect(GotifyConfigSchema.parse({ server: GOTIFY, app_token: 'A' })).toEqual({
      server: GOTIFY,
      app_token: 'A',
      priority_default: 5,
      priority_problem: 8,
    });
    expect(GotifyConfigSchema.safeParse({ server: GOTIFY, app_token: '' }).success).toBe(false);
    expect(GotifyConfigSchema.safeParse({ server: GOTIFY, app_token: 'A', priority_problem: 7.5 }).success).toBe(false);
    expect(WebhookConfigSchema.parse({ url: HOOK })).toEqual({ url: HOOK, method: 'POST', headers: {}, raw_json: false });
    expect(WebhookConfigSchema.safeParse({ url: HOOK, method: 'GET' }).success).toBe(false);
    expect(WebhookConfigSchema.safeParse({ url: 'hooks' }).success).toBe(false);
  });

  it('take http and https URLs only', () => {
    for (const url of ['ftp://ntfy.test/', 'file:///etc/passwd']) {
      expect(NtfyConfigSchema.safeParse({ server: url, topic: 'aim' }).success).toBe(false);
      expect(GotifyConfigSchema.safeParse({ server: url, app_token: 'A' }).success).toBe(false);
      expect(WebhookConfigSchema.safeParse({ url }).success).toBe(false);
    }
    expect(NtfyConfigSchema.safeParse({ server: 'http://ntfy.lan', topic: 'aim' }).success).toBe(true);
    expect(GotifyConfigSchema.safeParse({ server: 'http://gotify.lan', app_token: 'A' }).success).toBe(true);
    expect(WebhookConfigSchema.safeParse({ url: 'http://ha.lan/hook' }).success).toBe(true);
  });

  it('refuse a user name or password in the address, which fetch would echo into the log and the stored error (C3-05)', () => {
    const userinfo = 'https://user:s3cret@ntfy.test/';
    const failure = (r: { error?: { issues: Array<{ message: string }> } }) => r.error?.issues.map((i) => i.message);
    const expected = ['Leave the user name and password out of the address'];
    expect(failure(NtfyConfigSchema.safeParse({ server: userinfo, topic: 'aim' }))).toEqual(expected);
    expect(failure(GotifyConfigSchema.safeParse({ server: userinfo, app_token: 'A' }))).toEqual(expected);
    expect(failure(WebhookConfigSchema.safeParse({ url: 'https://user@hooks.test/x' }))).toEqual(expected);
    expect(NtfyConfigSchema.safeParse({ server: 'https://ntfy.test/me@home', topic: 'aim' }).success).toBe(true);
  });

  it('trim a token, an app token and header values, and refuse one with a control character inside', () => {
    expect(NtfyConfigSchema.parse({ topic: 'aim', token: ' tk_secret\n' }).token).toBe('tk_secret');
    expect(GotifyConfigSchema.parse({ server: GOTIFY, app_token: 'app-token\r\n' }).app_token).toBe('app-token');
    expect(WebhookConfigSchema.parse({ url: HOOK, headers: { 'X-Token': 'ha-token\n' } }).headers).toEqual({ 'X-Token': 'ha-token' });
    const issues = (r: { error?: { issues: Array<{ path: PropertyKey[]; message: string }> } }) =>
      r.error?.issues.map((i) => [i.path.join('.'), i.message]);
    expect(issues(NtfyConfigSchema.safeParse({ topic: 'aim', token: 'tk\nsecret' }))).toEqual([['token', 'Not a valid header value']]);
    expect(issues(GotifyConfigSchema.safeParse({ server: GOTIFY, app_token: 'app\u0000token' }))).toEqual([
      ['app_token', 'Not a valid header value'],
    ]);
    expect(issues(WebhookConfigSchema.safeParse({ url: HOOK, headers: { 'X-Token': 'abc\ndef', 'Bad Header': 'x' } }))).toEqual([
      ['headers.X-Token', 'Not a valid header value'],
      ['headers.Bad Header', 'Not a valid header name'],
    ]);
  });

  it('validate() finds nothing wrong with parsed settings and never contacts the server', async () => {
    for (const notifier of [ntfy({ topic: 'aim' }), gotify(), webhook()]) {
      await expect(notifier.validate()).resolves.toEqual([]);
    }
    expect(requests).toEqual([]);
  });

  it.each([
    ['ntfy', () => ntfy({ server: NTFY, topic: 'aim' })],
    ['gotify', () => gotify()],
    ['webhook', () => webhook()],
  ])('%s: a 500 answer rejects with its status, after one request', async (_name, make) => {
    answer = { status: 500, statusText: 'Internal Server Error' };
    await expect(make().send(PROBLEM)).rejects.toThrow(new Error('500 Internal Server Error'));
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['ntfy', () => ntfy({ server: NTFY, topic: 'aim' })],
    ['gotify', () => gotify()],
    ['webhook', () => webhook()],
  ])('%s: test() reports a refused message as not ok', async (_name, make) => {
    answer = { status: 401, statusText: 'Unauthorized' };
    await expect(make().test()).resolves.toEqual({ ok: false, message: '401 Unauthorized' });
  });

  it.each([
    ['ntfy', () => ntfy({ server: NTFY, topic: 'aim' })],
    ['gotify', () => gotify()],
    ['webhook', () => webhook()],
  ])('%s: a 2xx whose body breaks off resolves after one request: delivered, not a failure', async (_name, make) => {
    answer = { status: 200, statusText: 'OK', brokenBody: true };
    await expect(make().send(PROBLEM)).resolves.toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['ntfy', () => ntfy({ server: NTFY, topic: 'aim' })],
    ['gotify', () => gotify()],
    ['webhook', () => webhook()],
  ])('%s: a redirect is a failure that names the final address, and is never followed (C3-02)', async (_name, make) => {
    // Followed, a 301 would turn the POST into a body-less GET that counts as delivered, and a custom header would go to the other origin.
    server.use(
      http.all('https://elsewhere.test/*', async ({ request }) => {
        requests.push({ method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() });
        return new HttpResponse('{}');
      }),
    );
    answer = { status: 301, statusText: 'Moved Permanently', headers: { location: 'https://elsewhere.test/final' } };
    await expect(make().send(PROBLEM)).rejects.toThrow(new Error('301 Moved Permanently — set the final address'));
    expect(requests.map((r) => r.url)).not.toContain('https://elsewhere.test/final');
    expect(requests).toHaveLength(1);
    await expect(make().test()).resolves.toEqual({ ok: false, message: '301 Moved Permanently — set the final address' });
  });

  it.each([302, 303, 307, 308])('a %i answer fails the same way', async (status) => {
    answer = { status, statusText: 'Redirect', headers: { location: 'https://elsewhere.test/final' } };
    await expect(webhook().send(PROBLEM)).rejects.toThrow(new Error(`${status} Redirect — set the final address`));
  });

  it('a non-2xx whose body breaks off still rejects with its status', async () => {
    answer = { status: 502, statusText: 'Bad Gateway', brokenBody: true };
    await expect(webhook().send(PROBLEM)).rejects.toThrow(new Error('502 Bad Gateway'));
  });
});

describe('sendRequest', () => {
  const POST = { method: 'POST', headers: {}, body: 'x' };

  it('aborts a request still unanswered at its timeout', async () => {
    server.use(http.post(`${NTFY}/hang`, () => delay('infinite')));
    const started = Date.now();
    await expect(sendRequest(`${NTFY}/hang`, { ...POST, timeoutMs: 50 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('gives a request 10 s unless told otherwise', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await sendRequest(`${NTFY}/aim`, POST);
      expect(timeout.mock.calls).toEqual([[10_000]]);
    } finally {
      timeout.mockRestore();
    }
  });
});

describe('ntfy', () => {
  it('posts the body to https://ntfy.sh/aim with the title, a high priority and a click action for a problem', async () => {
    await ntfy({ topic: 'aim' }).send(PROBLEM);
    const req = only();
    expect(req).toMatchObject({ method: 'POST', url: 'https://ntfy.sh/aim', body: PROBLEM.body });
    expect(req.headers).toMatchObject({ title: PROBLEM.title, priority: 'high', click: 'https://aim.local/jobs/42' });
    expect(req.headers.authorization).toBeUndefined();
  });

  it('sends default priority and no click action without a link; a token goes as a bearer token', async () => {
    await ntfy({ server: `${NTFY}/`, topic: 'aim', token: 'tk_secret' }).send(DETECTED);
    const req = only();
    expect(req.url).toBe(`${NTFY}/aim`);
    expect(req.headers).toMatchObject({ title: DETECTED.title, priority: 'default', authorization: 'Bearer tk_secret' });
    expect(req.headers.click).toBeUndefined();
  });

  it('sends the token the schema trimmed', async () => {
    await ntfy({ server: NTFY, topic: 'aim', token: 'tk_secret\n' }).send(DETECTED);
    expect(only().headers.authorization).toBe('Bearer tk_secret');
  });

  it('rejects a token that skipped the schema with a control character, naming the header but never the token', async () => {
    const notifier = ntfyNotifier.create('phone', { server: NTFY, topic: 'aim', token: 'tk\nsecret' });
    await expect(notifier.send(DETECTED)).rejects.toThrow(new Error('Header "Authorization" has an invalid value'));
    await expect(notifier.test()).resolves.toEqual({ ok: false, message: 'Header "Authorization" has an invalid value' });
    expect(requests).toEqual([]);
  });

  it('sends no Authorization for an empty token', async () => {
    await ntfy({ server: NTFY, topic: 'aim', token: '' }).send(DETECTED);
    expect(only().headers.authorization).toBeUndefined();
  });

  it('encodes a title that is not plain ASCII as an RFC 2047 word, which ntfy decodes', async () => {
    const title = 'AIM: Café 2026-10-01 – 2026-10-03';
    await ntfy({ server: NTFY, topic: 'aim' }).send({ ...DETECTED, title });
    expect(only().headers.title).toBe(`=?UTF-8?B?${Buffer.from(title, 'utf8').toString('base64')}?=`);
  });

  it('test() sends the fixed test message', async () => {
    await expect(ntfy({ server: NTFY, topic: 'aim' }).test()).resolves.toMatchObject({ ok: true });
    const req = only();
    expect(req).toMatchObject({ method: 'POST', url: `${NTFY}/aim`, body: TEST_BODY });
    expect(req.headers).toMatchObject({ title: TEST_TITLE, priority: 'default' });
    expect(req.headers.click).toBeUndefined();
  });
});

describe('gotify', () => {
  it('posts JSON to /message with the app token in X-Gotify-Key, never in the query (R113); a problem gets priority_problem', async () => {
    await gotify({ server: `${GOTIFY}/`, app_token: 'A/b&c' }).send(PROBLEM);
    const req = only();
    expect(req).toMatchObject({ method: 'POST', url: `${GOTIFY}/message` });
    expect(req.headers['x-gotify-key']).toBe('A/b&c');
    expect(req.headers['content-type']).toBe('application/json');
    expect(JSON.parse(req.body)).toEqual({ title: PROBLEM.title, message: PROBLEM.body, priority: 8 });
  });

  it('uses priority_default for any other message, under a server path', async () => {
    await gotify({ server: 'https://gotify.test/push', priority_default: 3 }).send(DETECTED);
    const req = only();
    expect(req.url).toBe('https://gotify.test/push/message');
    expect(JSON.parse(req.body)).toEqual({ title: DETECTED.title, message: DETECTED.body, priority: 3 });
  });

  it('puts message under a server path that ends in a slash, and keeps a query string the server has', async () => {
    await gotify({ server: `${GOTIFY}/gotify/` }).send(DETECTED);
    await gotify({ server: `${GOTIFY}/gotify?via=proxy` }).send(DETECTED);
    expect(requests.map((r) => r.url)).toEqual([`${GOTIFY}/gotify/message`, `${GOTIFY}/gotify/message?via=proxy`]);
  });

  it('fails an app token that skipped the schema with a control character, naming the header but never the token', async () => {
    const notifier = gotifyNotifier.create('desk', { server: GOTIFY, app_token: 'app\ntoken', priority_default: 5, priority_problem: 8 });
    await expect(notifier.test()).resolves.toEqual({ ok: false, message: 'Header "X-Gotify-Key" has an invalid value' });
    expect(requests).toEqual([]);
  });

  it('gives an event its own priority from priority_by_event, over both levels; an event not named keeps its level (G-006)', async () => {
    const notifier = gotify({ priority_by_event: { 'job.problem': 10, 'card.detected': 1 } });
    await notifier.send(PROBLEM);
    await notifier.send(DETECTED);
    await notifier.send({ ...DETECTED, event: { ...DETECTED.event, name: 'system.error' }, priority: 'high' });
    await notifier.send({ ...DETECTED, event: { ...DETECTED.event, name: 'job.finished' } });
    expect(requests.map((r) => (JSON.parse(r.body) as { priority: number }).priority)).toEqual([10, 1, 8, 5]);
  });

  it('keeps priority_by_event out of a default config, and refuses an event it does not know or a priority that is no integer', () => {
    expect(GotifyConfigSchema.parse({ server: GOTIFY, app_token: 'A' })).not.toHaveProperty('priority_by_event');
    expect(GotifyConfigSchema.safeParse({ server: GOTIFY, app_token: 'A', priority_by_event: { 'job.finished': 2 } }).success).toBe(true);
    expect(GotifyConfigSchema.safeParse({ server: GOTIFY, app_token: 'A', priority_by_event: { 'job.finish': 2 } }).success).toBe(false);
    expect(GotifyConfigSchema.safeParse({ server: GOTIFY, app_token: 'A', priority_by_event: { 'job.finished': 2.5 } }).success).toBe(false);
  });

  it('offers priority_by_event to the Settings form as a fieldset of one integer per event', () => {
    const described = builtinRegistry().describe().find((d) => d.kind === 'notifier' && d.typeId === 'gotify')!;
    const field = (described.schema.properties as Record<string, { properties?: Record<string, { type?: string }> }>).priority_by_event!;
    expect(Object.entries(field.properties ?? {}).map(([event, p]) => [event, p.type])).toEqual(
      ['job.finished', 'job.problem', 'card.removable', 'card.detected', 'system.error'].map((event) => [event, 'integer']),
    );
  });

  it('test() sends the fixed test message', async () => {
    await expect(gotify().test()).resolves.toMatchObject({ ok: true });
    expect(JSON.parse(only().body)).toEqual({ title: TEST_TITLE, message: TEST_BODY, priority: 5 });
  });
});

describe('webhook', () => {
  it('posts a summary: title, body, event, job link and the job counts', async () => {
    await webhook().send(PROBLEM);
    const req = only();
    expect(req).toMatchObject({ method: 'POST', url: HOOK });
    expect(req.headers['content-type']).toBe('application/json');
    expect(JSON.parse(req.body)).toEqual({
      title: PROBLEM.title,
      body: PROBLEM.body,
      event: 'job.problem',
      job_url: 'https://aim.local/jobs/42',
      job: { id: 42, status: 'partial', files_done: 12, files_failed: 2 },
    });
  });

  it('sends null job and job_url for an event without a job', async () => {
    await webhook().send(DETECTED);
    expect(JSON.parse(only().body)).toEqual({
      title: DETECTED.title,
      body: DETECTED.body,
      event: 'card.detected',
      job_url: null,
      job: null,
    });
  });

  it('with raw_json sends the event JSON itself, by the configured method, with the custom headers', async () => {
    await webhook({ method: 'PUT', raw_json: true, headers: { Authorization: 'Bearer ha-token', 'X-Source': 'aim' } }).send(PROBLEM);
    const req = only();
    expect(req).toMatchObject({ method: 'PUT', url: HOOK });
    expect(req.headers).toMatchObject({
      authorization: 'Bearer ha-token',
      'x-source': 'aim',
      'content-type': 'application/json',
    });
    expect(JSON.parse(req.body)).toEqual(PROBLEM.event);
    expect(req.body).not.toContain('settings_snapshot');
  });

  it('lets a configured header replace the JSON content type', async () => {
    await webhook({ headers: { 'content-type': 'application/vnd.aim+json' } }).send(DETECTED);
    expect(only().headers['content-type']).toBe('application/vnd.aim+json');
  });

  /** A webhook built from a config that skipped the schema, as a caller of `create` could. */
  const unchecked = (headers: Record<string, string>) =>
    webhookNotifier.create('ha', { url: HOOK, method: 'POST', headers, raw_json: false });

  it('rejects, without sending, when a header name that skipped the schema is not a valid HTTP header', async () => {
    const notifier = unchecked({ 'Bad Header': 'x' });
    let sending: Promise<void> | undefined;
    expect(() => {
      sending = notifier.send(DETECTED);
    }).not.toThrow();
    await expect(sending).rejects.toThrow(new Error('Header "Bad Header" has an invalid value'));
    await expect(notifier.test()).resolves.toMatchObject({ ok: false });
    expect(requests).toEqual([]);
  });

  it('fails a header value that skipped the schema with a newline inside naming the header, never echoing the value', async () => {
    const notifier = unchecked({ 'X-Source': 'aim', 'X-Token': 'abc\ndef-secret' });
    await expect(notifier.send(DETECTED)).rejects.toThrow(new Error('Header "X-Token" has an invalid value'));
    const result = await notifier.test();
    expect(result).toEqual({ ok: false, message: 'Header "X-Token" has an invalid value' });
    expect(JSON.stringify(result)).not.toContain('def-secret');
    expect(requests).toEqual([]);
  });

  it('test() sends the fixed test message as a summary, or as a system.error event with raw_json', async () => {
    await expect(webhook().test()).resolves.toMatchObject({ ok: true });
    await expect(webhook({ raw_json: true }).test()).resolves.toMatchObject({ ok: true });
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[0]!.body)).toEqual({
      title: TEST_TITLE,
      body: TEST_BODY,
      event: 'system.error',
      job_url: null,
      job: null,
    });
    const event = JSON.parse(requests[1]!.body) as Record<string, unknown>;
    expect(event).toEqual({ name: 'system.error', at: expect.any(String), message: TEST_TITLE });
    expect(Number.isNaN(Date.parse(event.at as string))).toBe(false);
  });
});

describe('a drop-in plugin that fails to load', () => {
  const BROKEN = fileURLToPath(new URL('../../test/fixtures/plugins/throws-on-import.mjs', import.meta.url));
  let worker: TestWorker | undefined;

  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
  });

  /** The settings row the worker reads at start-up: one ntfy instance that takes system errors. */
  function seedSettings(configDir: string): void {
    const doc = {
      version: 1,
      notifiers: [
        {
          id: 'phone',
          type: 'ntfy',
          name: 'Phone',
          events: ['system.error'],
          title: 'AIM {event}',
          body: '{message}',
          config: { server: NTFY, topic: 'aim' },
        },
      ],
    };
    const db = openDb(path.join(configDir, 'aim.db'));
    try {
      migrateDb(db);
      db.insert(settings).values({ key: 'app', value: JSON.stringify(doc) }).run();
    } finally {
      db.sqlite.close();
    }
  }

  it('reaches a built-in ntfy notifier as one POST naming the plugin file', async () => {
    worker = await startWorker({
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        await mkdir(path.join(configDir, 'plugins'));
        await copyFile(BROKEN, path.join(configDir, 'plugins', 'throws-on-import.mjs'));
        seedSettings(configDir);
      },
    });
    await worker.notify.drain();
    const req = only();
    expect(req).toMatchObject({ method: 'POST', url: `${NTFY}/aim` });
    expect(req.headers).toMatchObject({ title: 'AIM system.error', priority: 'default' });
    expect(req.body).toContain(path.join(worker.configDir, 'plugins', 'throws-on-import.mjs'));
    expect(req.body).toContain('boom at import');
    expect(worker.notify.lastResults()).toEqual({ phone: { ok: true, at: expect.any(String) } });
  });
});
