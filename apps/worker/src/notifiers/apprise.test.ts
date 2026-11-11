import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import type { NotifyMessage } from '@aim/core/plugins';
import { builtinRegistry } from '../plugins/load.ts';
import { AppriseConfigSchema, appriseNotifier } from './apprise.ts';

const APPRISE = 'https://apprise.test';
const AT = '2026-11-11T10:00:00.000Z';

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
let answer: { status: number; statusText: string; headers?: Record<string, string> };

beforeEach(() => {
  requests = [];
  answer = { status: 200, statusText: 'OK' };
  server.resetHandlers(
    http.all(`${APPRISE}/*`, async ({ request }) => {
      requests.push({ method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() });
      return new HttpResponse('{}', answer);
    }),
  );
});

const PROBLEM: NotifyMessage = {
  event: { name: 'job.problem', at: AT },
  title: 'AIM: Card A imported',
  body: '12 files (6.4 GB) in 4 min 12 s. 2 failed.',
  url: 'https://aim.local/jobs/42',
  priority: 'high',
};
const DETECTED: NotifyMessage = {
  event: { name: 'card.detected', at: AT },
  title: 'AIM: card detected',
  body: 'Card A',
  priority: 'default',
};

const URLS = 'ntfys://ntfy.sh/aim,mailto://user:pass@example.com';
const apprise = (config: Record<string, unknown> = {}) =>
  appriseNotifier.create('relay', AppriseConfigSchema.parse({ url: APPRISE, urls: URLS, ...config }));
const only = (): Captured => {
  expect(requests).toHaveLength(1);
  return requests[0]!;
};

describe('apprise settings', () => {
  it('need an address without a login, and either a config key or Apprise URLs', () => {
    expect(AppriseConfigSchema.parse({ url: APPRISE, key: 'aim' })).toEqual({ url: APPRISE, key: 'aim', urls: '' });
    expect(AppriseConfigSchema.parse({ url: APPRISE, urls: URLS })).toEqual({ url: APPRISE, key: '', urls: URLS });
    expect(AppriseConfigSchema.safeParse({ url: APPRISE }).success).toBe(false);
    expect(AppriseConfigSchema.safeParse({ url: APPRISE, key: '  ', urls: ' ' }).success).toBe(false);
    expect(AppriseConfigSchema.safeParse({ url: 'apprise', urls: URLS }).success).toBe(false);
    expect(AppriseConfigSchema.safeParse({ url: 'https://bob:s3cret@apprise.test', urls: URLS }).success).toBe(false);
    expect(AppriseConfigSchema.safeParse({ url: 'ftp://apprise.test', urls: URLS }).success).toBe(false);
  });

  it('say which field is missing, and refuse a key that is no Apprise key', () => {
    const none = AppriseConfigSchema.safeParse({ url: APPRISE });
    expect(none.success ? [] : none.error.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
      ['urls', 'Give a config key, or the Apprise URLs to notify'],
    ]);
    expect(AppriseConfigSchema.safeParse({ url: APPRISE, key: 'a/b' }).success).toBe(false);
    expect(AppriseConfigSchema.safeParse({ url: APPRISE, key: 'x'.repeat(65) }).success).toBe(false);
    expect(AppriseConfigSchema.parse({ url: APPRISE, key: ' my_key-1 ' }).key).toBe('my_key-1');
  });

  it('are a built-in notifier with a Test, whose URLs are a secret and whose key and address are not', () => {
    const described = builtinRegistry().describe().find((d) => d.kind === 'notifier' && d.typeId === 'apprise')!;
    expect([described.displayName, described.builtin, described.supportsTest]).toEqual(['Apprise', true, true]);
    const properties = described.schema.properties as Record<string, Record<string, unknown>>;
    expect(properties.urls).toMatchObject({ type: 'string', secret: true });
    expect(properties.key!.secret).toBeUndefined();
    expect(properties.url!.secret).toBeUndefined();
  });
});

describe('apprise', () => {
  it('posts stateless to /notify with the URLs, a failure type for a problem, and the job link under the body', async () => {
    await apprise().send(PROBLEM);
    const req = only();
    expect(req).toMatchObject({ method: 'POST', url: `${APPRISE}/notify` });
    expect(req.headers['content-type']).toBe('application/json');
    expect(JSON.parse(req.body)).toEqual({
      urls: URLS,
      title: PROBLEM.title,
      body: `${PROBLEM.body}\nhttps://aim.local/jobs/42`,
      type: 'failure',
      format: 'text',
    });
  });

  it('posts to /notify/<key> without the URLs when a config key is set, and sends any other event as info', async () => {
    await apprise({ key: 'aim_home' }).send(DETECTED);
    const req = only();
    expect(req.url).toBe(`${APPRISE}/notify/aim_home`);
    expect(JSON.parse(req.body)).toEqual({ title: DETECTED.title, body: 'Card A', type: 'info', format: 'text' });
    expect(req.body).not.toContain('ntfys');
  });

  it('puts notify under a server path, with or without a closing slash', async () => {
    await apprise({ url: `${APPRISE}/apprise/` }).send(DETECTED);
    await apprise({ url: `${APPRISE}/apprise`, key: 'k' }).send(DETECTED);
    expect(requests.map((r) => r.url)).toEqual([`${APPRISE}/apprise/notify`, `${APPRISE}/apprise/notify/k`]);
  });

  it('fails a refusal with its status and a 3xx telling to set the final address, never naming the URLs', async () => {
    answer = { status: 424, statusText: 'Failed Dependency' };
    await expect(apprise().send(DETECTED)).rejects.toThrow('424 Failed Dependency');
    answer = { status: 301, statusText: 'Moved Permanently', headers: { location: 'https://elsewhere.test/notify' } };
    const err = (await apprise().send(DETECTED).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('301 Moved Permanently — set the final address');
    expect(requests).toHaveLength(2); // the redirect was not followed
  });

  it('test() sends the fixed test message, and a failure is a not-ok result, never a throw', async () => {
    await expect(apprise().test()).resolves.toEqual({ ok: true, message: 'Test notification sent' });
    expect(JSON.parse(only().body)).toMatchObject({ title: 'AIM test notification', body: 'If you can read this, notifications work.', type: 'info' });
    answer = { status: 500, statusText: 'Internal Server Error' };
    await expect(apprise().test()).resolves.toEqual({ ok: false, message: '500 Internal Server Error' });
  });

  it('validate() finds nothing and never contacts the server', async () => {
    await expect(apprise().validate()).resolves.toEqual([]);
    expect(requests).toEqual([]);
  });
});
