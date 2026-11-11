import { HttpResponse, http } from 'msw';
import type { NotifyMessage } from '@aim/core/plugins';
import { notifierMock } from '../../test/msw/notifier.ts';
import type { Captured } from '../../test/msw/notifier.ts';
import { builtinRegistry } from '../plugins/load.ts';
import { maskConfig, mergeMaskedConfig } from '@aim/core/secrets';
import { AppriseConfigSchema, appriseNotifier } from './apprise.ts';

const APPRISE = 'https://apprise.test';
const AT = '2026-11-11T10:00:00.000Z';

const mock = notifierMock([APPRISE]);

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
  expect(mock.requests).toHaveLength(1);
  return mock.requests[0]!;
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

  it('are a built-in notifier with a Test, whose URLs and config key are secrets and whose address is not', () => {
    const described = builtinRegistry().describe().find((d) => d.kind === 'notifier' && d.typeId === 'apprise')!;
    expect([described.displayName, described.builtin, described.supportsTest]).toEqual(['Apprise', true, true]);
    const properties = described.schema.properties as Record<string, Record<string, unknown>>;
    expect(properties.urls).toMatchObject({ type: 'string', secret: true });
    expect(properties.key).toMatchObject({ type: 'string', secret: true });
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
    expect(mock.requests.map((r) => r.url)).toEqual([`${APPRISE}/apprise/notify`, `${APPRISE}/apprise/notify/k`]);
  });

  it('fails a refusal with its status and a 3xx telling to set the final address, never naming the URLs', async () => {
    mock.answer = { status: 424, statusText: 'Failed Dependency' };
    await expect(apprise().send(DETECTED)).rejects.toThrow('424 Failed Dependency');
    mock.answer = { status: 301, statusText: 'Moved Permanently', headers: { location: 'https://elsewhere.test/notify' } };
    const err = (await apprise().send(DETECTED).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('301 Moved Permanently — set the final address');
    expect(mock.requests).toHaveLength(2); // the redirect was not followed
  });

  it('test() sends the fixed test message, and a failure is a not-ok result, never a throw', async () => {
    await expect(apprise().test()).resolves.toEqual({ ok: true, message: 'Test notification sent' });
    expect(JSON.parse(only().body)).toMatchObject({ title: 'AIM test notification', body: 'If you can read this, notifications work.', type: 'info' });
    mock.answer = { status: 500, statusText: 'Internal Server Error' };
    await expect(apprise().test()).resolves.toEqual({ ok: false, message: '500 Internal Server Error' });
  });

  it('masks the key and the URLs for the API and the job snapshot, and a masked save keeps what is stored', () => {
    const schema = builtinRegistry().describe().find((d) => d.kind === 'notifier' && d.typeId === 'apprise')!.schema;
    const stored = { url: APPRISE, key: 'aim_home_key', urls: URLS };
    const masked = maskConfig(stored, schema);
    expect(masked).toEqual({ url: APPRISE, key: '••••_key', urls: '••••.com' });
    expect(JSON.stringify(masked)).not.toContain('aim_home');
    expect(mergeMaskedConfig(masked, stored, schema)).toEqual(stored);
    expect(mergeMaskedConfig({ ...masked, key: 'other_key' }, stored, schema)).toEqual({ ...stored, key: 'other_key' });
  });

  it('validate() finds nothing and never contacts the server', async () => {
    await expect(apprise().validate()).resolves.toEqual([]);
    expect(mock.requests).toEqual([]);
  });
});

describe('apprise failures never repeat the key or the URLs', () => {
  const KEY = 'aim_home_key';
  const SECRETS = [KEY, 'ntfy.sh/aim', 'user:pass', 'mailto', URLS];
  /** Each way to configure it, with what that way holds secret: the key, or the URLs and their parts. */
  const variants = [
    ['a config key', () => apprise({ key: KEY, urls: '' }), [KEY]],
    ['the Apprise URLs', () => apprise(), [URLS, 'ntfy.sh/aim', 'user:pass']],
  ] as const;

  const failures = async (notifier: ReturnType<typeof apprise>): Promise<string[]> => {
    const messages: string[] = [];
    for (const send of [() => notifier.send(DETECTED), async () => (await notifier.test()).message]) {
      messages.push(await send().then(
        (text) => String(text),
        (e: unknown) => (e as Error).message,
      ));
    }
    return messages;
  };

  it.each(variants)('for %s: a 424, a redirect, a refusal and a dropped connection say only what happened', async (_name, make) => {
    const said: string[] = [];
    for (const answerWith of [
      { status: 424, statusText: 'Failed Dependency' },
      { status: 302, statusText: 'Found', headers: { location: `${APPRISE}/notify/${KEY}` } },
      { status: 503, statusText: 'Service Unavailable' },
    ]) {
      mock.answer = answerWith;
      said.push(...(await failures(make())));
    }
    mock.server.use(http.all(`${APPRISE}/*`, () => HttpResponse.error()));
    said.push(...(await failures(make())));

    expect(said.slice(0, 2)).toEqual(['424 Failed Dependency', '424 Failed Dependency']);
    expect(said).toHaveLength(8);
    for (const text of said) for (const secret of SECRETS) expect(text).not.toContain(secret);
  });

  it.each(variants)('for %s: an error that quotes the request address and the URLs is cleaned of them', async (_name, make, held) => {
    // A fetch (or a proxy layer under it) that names the address, as Node's own error does for an address with a login.
    const quoting = vi.spyOn(globalThis, 'fetch').mockImplementation((address) =>
      Promise.reject(new TypeError(`fetch failed: connect ECONNRESET ${String(address)} for ${held.join(' ')}`)),
    );
    try {
      for (const text of await failures(make())) {
        expect(text).toMatch(/^fetch failed: connect ECONNRESET/);
        for (const secret of held) expect(text).not.toContain(secret);
      }
    } finally {
      quoting.mockRestore();
    }
  });

  it('keeps the words of a message that hold a letter or two of a short URL: sms and discord URLs change nothing but themselves', async () => {
    const urls = 'sms://acct:tok@+15551234, discord://id/tok';
    const notifier = apprise({ urls });
    const exact = [
      [424, 'Failed Dependency', '424 Failed Dependency'],
      [301, 'Moved Permanently', '301 Moved Permanently — set the final address'],
      [302, 'Found', '302 Found — set the final address'],
      [503, 'Service Unavailable', '503 Service Unavailable'],
    ] as const;
    for (const [status, statusText, message] of exact) {
      mock.answer = { status, statusText, headers: { location: `${APPRISE}/elsewhere` } };
      await expect(notifier.send(DETECTED)).rejects.toThrow(new Error(message));
      await expect(notifier.test()).resolves.toEqual({ ok: false, message });
    }
    // An error that does quote them loses exactly the URLs, and keeps every other word, `m` and `di` included.
    const quoting = vi.spyOn(globalThis, 'fetch').mockImplementation((address) =>
      Promise.reject(new TypeError(`fetch failed: Permanently dismissed ${String(address)} for sms://acct:tok@+15551234 discord://id/tok (${urls})`)),
    );
    try {
      const err = (await notifier.send(DETECTED).catch((e: unknown) => e)) as Error;
      expect(err.message).toBe(`fetch failed: Permanently dismissed ${APPRISE}/notify for … … (…)`);
    } finally {
      quoting.mockRestore();
    }
  });
});
