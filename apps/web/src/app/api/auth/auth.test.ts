import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, sessions, users } from '@aim/core/db';
import { count } from 'drizzle-orm';
import { CSRF_HEADER, SESSION_COOKIE, requireSession, verifyPassword } from '../../../server/auth.ts';
import { bootstrap, resetBootstrapForTests } from '../../../server/bootstrap.ts';
import { getDb, resetDbForTests } from '../../../server/db.ts';
import { loginLimiter } from '../../../server/rate-limit.ts';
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
});

afterEach(async () => {
  loginLimiter.reset(ip);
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
}
function post(route: typeof login, name: string, body: unknown, o: Opts = {}): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-for': ip };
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

describe('auth routes', () => {
  it('run on the nodejs runtime', () => {
    expect([setupRuntime, loginRuntime, logoutRuntime, passwordRuntime]).toEqual(Array(4).fill('nodejs'));
  });

  describe('setup', () => {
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

    it('answers 429 with retry_after_s on the sixth wrong password', async () => {
      await doSetup();
      for (let i = 0; i < 5; i++) expect((await doLogin('wrong password')).status).toBe(401);
      const res = await doLogin('wrong password');
      expect(res.status).toBe(429);
      const body = (await res.json()) as { error: string; retry_after_s: number };
      expect(body.retry_after_s).toBeGreaterThan(0);
      expect(body.error).toMatch(/^Too many attempts\. Try again in \d+ min$/);
      expect(res.headers.get('retry-after')).toBe(String(body.retry_after_s));
      expect((await doLogin()).status).toBe(429);
    });

    it('resets the limiter on success', async () => {
      await doSetup();
      for (let i = 0; i < 3; i++) await doLogin('wrong password');
      expect((await doLogin()).status).toBe(200);
      expect(loginLimiter.blocked(ip)).toBe(false);
      for (let i = 0; i < 5; i++) expect((await doLogin('wrong password')).status).toBe(401);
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
    it('runs once and warns when AIM_AUTH=off', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.stubEnv('AIM_AUTH', 'off');
      await bootstrap();
      await bootstrap();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain('AIM_AUTH=off');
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

    it('answers 401 without a session', async () => {
      expect((await post(logout, 'logout', {})).status).toBe(401);
    });

    it('answers 204 under AIM_AUTH=off', async () => {
      vi.stubEnv('AIM_AUTH', 'off');
      expect((await post(logout, 'logout', {})).status).toBe(204);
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

    it('answers 400 Login is disabled under AIM_AUTH=off', async () => {
      vi.stubEnv('AIM_AUTH', 'off');
      const res = await post(password, 'password', { current: 'x', new: 'brand new pass' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Login is disabled' });
    });
  });
});
