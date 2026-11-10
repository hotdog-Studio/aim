import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, sessions, users } from '@aim/core/db';
import { count, eq } from 'drizzle-orm';
import { CSRF_HEADER, SESSION_COOKIE, requireSession, verifyPassword } from '../../../server/auth.ts';
import { bootstrap, resetBootstrapForTests } from '../../../server/bootstrap.ts';
import { getDb, resetDbForTests } from '../../../server/db.ts';
import { MAX_BODY_BYTES } from '../../../server/http.ts';
import { globalLoginLimiter, loginLimiter } from '../../../server/rate-limit.ts';
import { POST as login, runtime as loginRuntime } from './login/route.ts';
import { POST as logout, runtime as logoutRuntime } from './logout/route.ts';
import { POST as password, runtime as passwordRuntime } from './password/route.ts';
import { POST as setup, runtime as setupRuntime } from './setup/route.ts';

const noParams = { params: Promise.resolve({}) };
let configDir: string;
let ip: string;
let n = 0;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-authroutes-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  resetBootstrapForTests();
  migrateDb(getDb());
  ip = `10.0.0.${++n}`;
  globalLoginLimiter.reset('*');
});

afterEach(async () => {
  loginLimiter.reset(ip);
  globalLoginLimiter.reset('*');
  resetDbForTests();
  resetBootstrapForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(configDir, { recursive: true, force: true });
});

interface Opts {
  cookie?: string;
  csrf?: string;
  query?: string;
  ip?: string;
}
function post(route: typeof login, name: string, body: unknown, o: Opts = {}): Promise<Response> {
  // The Origin a same-origin browser POST carries (AIM_AUTH=off refuses a mutation without it, D9).
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-for': o.ip ?? ip, origin: 'http://localhost' };
  if (o.cookie) headers.cookie = o.cookie;
  if (o.csrf) headers[CSRF_HEADER] = o.csrf;
  return route(
    new Request(`http://localhost/api/auth/${name}${o.query ?? ''}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }),
    noParams,
  );
}
const cookieOf = (res: Response): string => (res.headers.get('set-cookie') ?? '').split(';')[0]!;
const sessionRows = (): number => getDb().select({ n: count() }).from(sessions).get()!.n;
const doSetup = (pw = 'correct horse') =>
  post(setup, 'setup', { username: 'admin', password: pw, confirm: pw });
const doLogin = (pw = 'correct horse', extra: object = {}) =>
  post(login, 'login', { username: 'admin', password: pw, ...extra });

describe('auth routes', { timeout: 20_000 }, () => {
  it('run on the nodejs runtime', () => {
    expect([setupRuntime, loginRuntime, logoutRuntime, passwordRuntime]).toEqual(Array(4).fill('nodejs'));
  });

  describe('setup', () => {
    it('lets exactly one of two concurrent setups win', async () => {
      const results = await Promise.all([doSetup(), doSetup()]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(getDb().select({ n: count() }).from(users).get()!.n).toBe(1);
    });

    it('creates the first user, a session cookie and a csrf token', async () => {
      const res = await doSetup();
      expect(res.status).toBe(201);
      expect(res.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`);
      expect(typeof ((await res.json()) as { csrf: string }).csrf).toBe('string');
      expect(sessionRows()).toBe(1);
    });

    it('answers 409 once a user exists', async () => {
      await doSetup();
      const res = await doSetup();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Setup is already complete' });
    });

    it('answers 400 for mismatched or short passwords', async () => {
      const mismatch = await post(setup, 'setup', { username: 'a', password: 'correct horse', confirm: 'nope nope' });
      expect(mismatch.status).toBe(400);
      expect(await mismatch.json()).toEqual({ error: 'Passwords do not match' });
      const short = await post(setup, 'setup', { username: 'a', password: 'short', confirm: 'short' });
      expect(short.status).toBe(400);
      expect(await short.json()).toEqual({ error: 'Password must be at least 8 characters' });
      expect(getDb().select({ n: count() }).from(users).get()!.n).toBe(0);
    });
  });

  describe('login', () => {
    it('returns csrf, username and a cookie that requireSession accepts', async () => {
      await doSetup();
      const res = await doLogin();
      expect(res.status).toBe(200);
      const body = (await res.json()) as { csrf: string; username: string };
      expect(body.username).toBe('admin');
      const cookie = cookieOf(res);
      expect(cookie).toContain(`${SESSION_COOKIE}=`);
      const s = await requireSession(new Request('http://localhost/x', { headers: { cookie } }));
      expect(s.user.username).toBe('admin');
      expect(s.csrf).toBe(body.csrf);
    });

    it('answers 401 for a wrong password and for an unknown user', async () => {
      await doSetup();
      const wrong = await doLogin('wrong password');
      expect(wrong.status).toBe(401);
      expect(await wrong.json()).toEqual({ error: 'Invalid username or password' });
      const unknown = await post(login, 'login', { username: 'ghost', password: 'whatever1' });
      expect(unknown.status).toBe(401);
    });

    it('answers 429 with retry_after_s at the fifth wrong password (D10, C5-08)', async () => {
      await doSetup();
      for (let i = 0; i < 4; i++) expect((await doLogin('wrong password')).status).toBe(401);
      const res = await doLogin('wrong password');
      expect(res.status).toBe(429);
      const body = (await res.json()) as { error: string; retry_after_s: number };
      expect(body.retry_after_s).toBeGreaterThan(0);
      expect(body.error).toMatch(/^Too many attempts\. Try again in \d+ min$/);
      expect(res.headers.get('retry-after')).toBe(String(body.retry_after_s));
      expect((await doLogin()).status).toBe(429);
    });

    it('caps failures across all ips with a global bucket', async () => {
      for (let i = 0; i < 50; i++) {
        const res = await post(login, 'login', { username: 'ghost', password: 'whatever1' }, { ip: `192.0.2.${i}` });
        expect(res.status).toBe(i < 49 ? 401 : 429);
      }
      const fresh = await post(login, 'login', { username: 'ghost', password: 'whatever1' }, { ip: '198.51.100.9' });
      expect(fresh.status).toBe(429);
    });

    it('trims the username', async () => {
      await doSetup();
      const res = await post(login, 'login', { username: '  admin ', password: 'correct horse' });
      expect(res.status).toBe(200);
    });

    it('still logs in with the right password after 4 failures', async () => {
      await doSetup();
      for (let i = 0; i < 4; i++) expect((await doLogin('wrong password')).status).toBe(401);
      expect((await doLogin()).status).toBe(200);
      expect(loginLimiter.blocked(ip)).toBe(false);
    });

    it('answers 429 to a correct sixth attempt: five failures block the ip (D10)', async () => {
      await doSetup();
      for (let i = 0; i < 5; i++) await doLogin('wrong password');
      const right = await doLogin();
      expect(right.status).toBe(429);
      expect(right.headers.get('set-cookie')).toBeNull();
      expect(sessionRows()).toBe(1); // only the setup session
    });

    it('lets a parallel burst of 20 wrong logins from one ip make at most 5 guesses', async () => {
      await doSetup();
      const statuses = (await Promise.all(Array.from({ length: 20 }, () => doLogin('wrong password')))).map(
        (r) => r.status,
      );
      expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
      expect(statuses.filter((s) => s !== 401).every((s) => s === 429)).toBe(true);
      expect((await doLogin()).status).toBe(429);
    });

    it('never logs in a burst whose right password comes after the first 5 guesses', async () => {
      await doSetup();
      const guesses = [...Array.from({ length: 19 }, () => 'wrong password'), 'correct horse'];
      const statuses = (await Promise.all(guesses.map((pw) => doLogin(pw)))).map((r) => r.status);
      expect(statuses).not.toContain(200);
      expect(statuses.at(-1)).toBe(429);
      expect(sessionRows()).toBe(1); // only the setup session
    });

    it('takes back the global charge of a successful login', async () => {
      await doSetup();
      for (let i = 0; i < 49; i++) globalLoginLimiter.fail('*');
      expect((await doLogin()).status).toBe(200);
      expect(globalLoginLimiter.blocked('*')).toBe(false);
    });

    it('answers 413 for a body over the cap before it is parsed or charged', async () => {
      const res = await login(
        new Request('http://localhost/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
          body: JSON.stringify({ username: 'admin', password: 'x'.repeat(MAX_BODY_BYTES) }),
        }),
        noParams,
      );
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: 'Body too large' });
      for (let i = 0; i < 4; i++) loginLimiter.fail(ip);
      expect(loginLimiter.blocked(ip)).toBe(false); // the oversized request left no failure behind
    });

    it('resets the limiter on success', async () => {
      await doSetup();
      for (let i = 0; i < 3; i++) await doLogin('wrong password');
      expect((await doLogin()).status).toBe(200);
      expect(loginLimiter.blocked(ip)).toBe(false);
      for (let i = 0; i < 4; i++) expect((await doLogin('wrong password')).status).toBe(401);
    });

    it('logs in the AIM_USERNAME user created by bootstrap', async () => {
      vi.stubEnv('AIM_USERNAME', 'envuser');
      vi.stubEnv('AIM_PASSWORD', 'env password 1');
      const res = await post(login, 'login', { username: 'envuser', password: 'env password 1' });
      expect(res.status).toBe(200);
      expect((await doSetup()).status).toBe(409);
    });
  });

  describe('bootstrap', () => {
    it('runs from setup: with the AIM_USERNAME user set, a first setup finds setup already complete (R47)', async () => {
      vi.stubEnv('AIM_USERNAME', 'envuser');
      vi.stubEnv('AIM_PASSWORD', 'env password 1');
      const res = await doSetup();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Setup is already complete' });
    });

    it('does not cache a failure: a retry after migration succeeds', async () => {
      const fresh = path.join(configDir, 'fresh');
      await mkdir(fresh);
      vi.stubEnv('AIM_CONFIG_DIR', fresh);
      vi.stubEnv('AIM_USERNAME', 'envuser');
      vi.stubEnv('AIM_PASSWORD', 'env password 1');
      resetDbForTests();
      await expect(bootstrap()).rejects.toThrow();
      migrateDb(getDb());
      await expect(bootstrap()).resolves.toBeUndefined();
      expect(getDb().select().from(users).where(eq(users.username, 'envuser')).all()).toHaveLength(1);
    });

    it('runs once and warns when AIM_AUTH=off', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.stubEnv('AIM_AUTH', 'off');
      await bootstrap();
      await bootstrap();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain('AIM_AUTH=off');
    });

    it.each(['aim.lan:8090', 'localhost:8090', 'ftp://x', 'http://', 'aim.lan', 'user:pw@aim.lan:8090', 'https://u:p@aim.lan'])(
      'warns once that AIM_PUBLIC_URL %s is ignored, without echoing it (R792)',
      async (bad) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.stubEnv('AIM_PUBLIC_URL', bad);
        await bootstrap();
        await bootstrap();
        const messages = warn.mock.calls.map((c) => String(c[0]));
        expect(messages).toEqual(['AIM_PUBLIC_URL is not a full http(s) address (http://host[:port]); it is ignored']);
        expect(JSON.stringify(warn.mock.calls)).not.toContain('pw@');
        expect(JSON.stringify(warn.mock.calls)).not.toContain('u:p@');
      },
    );

    it('does not warn about a good or an unset AIM_PUBLIC_URL', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.stubEnv('AIM_PUBLIC_URL', 'http://aim.lan:8090');
      await bootstrap();
      resetBootstrapForTests();
      vi.stubEnv('AIM_PUBLIC_URL', '');
      await bootstrap();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('logout', () => {
    it('requires a csrf token', async () => {
      const setupRes = await doSetup();
      const res = await post(logout, 'logout', {}, { cookie: cookieOf(setupRes) });
      expect(res.status).toBe(403);
      expect(sessionRows()).toBe(1);
    });

    it('deletes just this session and clears the cookie', async () => {
      await doSetup();
      const a = await doLogin();
      await doLogin();
      expect(sessionRows()).toBe(3);
      const csrf = ((await a.json()) as { csrf: string }).csrf;
      const res = await post(logout, 'logout', {}, { cookie: cookieOf(a), csrf });
      expect(res.status).toBe(204);
      expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
      expect(sessionRows()).toBe(2);
    });

    it('?all=1 removes every session of the user', async () => {
      await doSetup();
      await doLogin();
      const b = await doLogin();
      const csrf = ((await b.json()) as { csrf: string }).csrf;
      const res = await post(logout, 'logout', {}, { cookie: cookieOf(b), csrf, query: '?all=1' });
      expect(res.status).toBe(204);
      expect(sessionRows()).toBe(0);
    });

    it('answers 204 with the clear cookie, no csrf needed, without a valid session', async () => {
      for (const cookie of [undefined, `${SESSION_COOKIE}=unknown-token`]) {
        const res = await post(logout, 'logout', {}, { cookie });
        expect(res.status).toBe(204);
        expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
      }
    });

    it('sends only the clear cookie even when the session was due to slide', async () => {
      const a = await doSetup();
      const csrf = ((await a.json()) as { csrf: string }).csrf;
      const soon = new Date(Date.now() + 12 * 3_600_000 - 10 * 60_000).toISOString();
      getDb().update(sessions).set({ expires_at: soon }).run();
      const res = await post(logout, 'logout', {}, { cookie: cookieOf(a), csrf });
      expect(res.status).toBe(204);
      const cookies = res.headers.getSetCookie();
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toContain('Max-Age=0');
      expect(sessionRows()).toBe(0);
    });

    it("answers 204 under AIM_AUTH=off with X-AIM-CSRF: off, and 403 without it (R65)", async () => {
      vi.stubEnv('AIM_AUTH', 'off');
      expect((await post(logout, 'logout', {})).status).toBe(403);
      expect((await post(logout, 'logout', {}, { csrf: 'off' })).status).toBe(204);
    });
  });

  describe('password', () => {
    async function loggedIn(): Promise<Opts> {
      await doSetup();
      const res = await doLogin();
      return { cookie: cookieOf(res), csrf: ((await res.json()) as { csrf: string }).csrf };
    }

    it('requires a csrf token', async () => {
      const o = await loggedIn();
      const res = await post(password, 'password', { current: 'correct horse', new: 'brand new pass' }, { cookie: o.cookie });
      expect(res.status).toBe(403);
    });

    it('rejects a wrong current password', async () => {
      const res = await post(password, 'password', { current: 'nope nope', new: 'brand new pass' }, await loggedIn());
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Current password is wrong' });
    });

    it('rejects a short new password', async () => {
      const res = await post(password, 'password', { current: 'correct horse', new: 'short' }, await loggedIn());
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Password must be at least 8 characters' });
    });

    it('changes the password', async () => {
      const res = await post(password, 'password', { current: 'correct horse', new: 'brand new pass' }, await loggedIn());
      expect(res.status).toBe(204);
      const row = getDb().select().from(users).get()!;
      expect(await verifyPassword(row.password_hash, 'brand new pass')).toBe(true);
      expect((await doLogin()).status).toBe(401);
    });

    it('answers 400 Login is disabled under AIM_AUTH=off (after the CSRF check, R65)', async () => {
      vi.stubEnv('AIM_AUTH', 'off');
      const body = { current: 'x', new: 'brand new pass' };
      expect((await post(password, 'password', body)).status).toBe(403);
      const res = await post(password, 'password', body, { csrf: 'off' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Login is disabled' });
    });
  });
});
