import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, sessions, users } from '@aim/core/db';
import { count, eq } from 'drizzle-orm';
import { CSRF_HEADER, SESSION_COOKIE, hashPassword, requireSession } from '../../../server/auth.ts';
import { resetBootstrapForTests } from '../../../server/bootstrap.ts';
import { DESKTOP_HEADER, DOOR_HEADER, SETUP_CLOSED_MESSAGE, desktopCsrf } from '../../../server/desktop.ts';
import { getDb, resetDbForTests } from '../../../server/db.ts';
import { globalLoginLimiter, loginLimiter } from '../../../server/rate-limit.ts';
import { POST as login } from './login/route.ts';
import { POST as logout } from './logout/route.ts';
import { POST as password } from './password/route.ts';
import { POST as setup } from './setup/route.ts';

// Design 6.4, D104: the web's side of the app window's sign-in, through the routes.
const SECRET = 'route-per-start-secret';
const noParams = { params: Promise.resolve({}) };
const IP = '10.9.9.9';
let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-desktoproutes-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  resetBootstrapForTests();
  migrateDb(getDb());
  globalLoginLimiter.reset('*');
});

afterEach(async () => {
  loginLimiter.reset(IP);
  globalLoginLimiter.reset('*');
  resetDbForTests();
  resetBootstrapForTests();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

interface Opts {
  window?: boolean;
  csrf?: string | false;
  query?: string;
  header?: string;
}
function post(route: typeof login, name: string, body: unknown, o: Opts = {}): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-for': IP, origin: 'http://localhost' };
  if (o.window) headers[DESKTOP_HEADER] = o.header ?? SECRET;
  // The window sends its token unless a case says `csrf: false`; a browser sends one only when a case gives it.
  if (typeof o.csrf === 'string') headers[CSRF_HEADER] = o.csrf;
  else if (o.window && o.csrf !== false) headers[CSRF_HEADER] = desktopCsrf();
  return route(
    new Request(`http://localhost/api/auth/${name}${o.query ?? ''}`, { method: 'POST', headers, body: JSON.stringify(body) }),
    noParams,
  );
}
const first = { username: 'admin', password: 'correct horse', confirm: 'correct horse' };
const userRows = (): number => getDb().select({ n: count() }).from(users).get()!.n;
const sessionRows = (): number => getDb().select({ n: count() }).from(sessions).get()!.n;
async function seedUser(): Promise<void> {
  getDb()
    .insert(users)
    .values({ username: 'admin', password_hash: await hashPassword('correct horse'), created_at: new Date().toISOString() })
    .run();
}

describe('POST /api/auth/setup with AIM_DESKTOP_SECRET set', { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
  });

  it('answers 403 with the closed message to a request without the right header and makes no user', async () => {
    for (const o of [{}, { window: true, header: 'wrong' }, { window: true, header: '' }]) {
      const res = await post(setup, 'setup', first, o);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: SETUP_CLOSED_MESSAGE });
    }
    expect(userRows()).toBe(0);
    expect(sessionRows()).toBe(0);
  });

  it('treats a request that carries the mark of the door as a browser, with the right secret and the right token: 403, no user (design 6.7)', async () => {
    for (const value of ['1', '0', '']) {
      const headers = { 'content-type': 'application/json', origin: 'http://localhost', [DESKTOP_HEADER]: SECRET, [DOOR_HEADER]: value };
      const res = await setup(new Request('http://localhost/api/auth/setup', { method: 'POST', headers: { ...headers, 'x-aim-csrf': desktopCsrf() }, body: JSON.stringify(first) }), noParams);
      expect(res.status, JSON.stringify(value)).toBe(403);
      expect(await res.json()).toEqual({ error: SETUP_CLOSED_MESSAGE });
    }
    expect(userRows()).toBe(0);
    expect(sessionRows()).toBe(0);
  });

  it('answers 403 before 409: a browser is not told whether a user exists', async () => {
    await seedUser();
    expect((await post(setup, 'setup', first)).status).toBe(403);
  });

  it('lets the window create the first user: 201, no cookie, no session, no csrf in the answer', async () => {
    const res = await post(setup, 'setup', first, { window: true });
    expect(res.status).toBe(201);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.json()).toEqual({ username: 'admin' });
    expect(userRows()).toBe(1);
    expect(sessionRows()).toBe(0);
  });

  it('keeps the CSRF check for the window: no token, a wrong one and the login-off constant are 403 and make no user', async () => {
    for (const csrf of [false, 'wrong', 'off'] as const) {
      expect((await post(setup, 'setup', first, { window: true, csrf })).status, String(csrf)).toBe(403);
    }
    expect(userRows()).toBe(0);
  });

  it("keeps setup's other answers for the window: 400 for mismatched or short passwords, 409 once a user exists", async () => {
    const mismatch = await post(setup, 'setup', { ...first, confirm: 'other other' }, { window: true });
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toEqual({ error: 'Passwords do not match' });
    const short = await post(setup, 'setup', { username: 'a', password: 'short', confirm: 'short' }, { window: true });
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: 'Password must be at least 8 characters' });
    expect((await post(setup, 'setup', first, { window: true })).status).toBe(201);
    const again = await post(setup, 'setup', { ...first, username: 'other' }, { window: true });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'Setup is already complete' });
    expect(userRows()).toBe(1);
  });

  it('lets a browser sign in with the password the window set', async () => {
    expect((await post(setup, 'setup', first, { window: true })).status).toBe(201);
    const wrong = await post(login, 'login', { username: 'admin', password: 'wrong password' });
    expect(wrong.status).toBe(401);
    const ok = await post(login, 'login', { username: 'admin', password: 'correct horse' });
    expect(ok.status).toBe(200);
    const cookie = (ok.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect(cookie).toContain(`${SESSION_COOKIE}=`);
    const s = requireSession(new Request('http://localhost/x', { headers: { cookie } }));
    expect(s.user.username).toBe('admin');
  });
});

describe('POST /api/auth/setup with the variable unset', { timeout: 20_000 }, () => {
  it("is today's setup: a request carrying the header is an ordinary one that gets its cookie and session", async () => {
    const res = await post(setup, 'setup', first, { window: true, csrf: false });
    expect(res.status).toBe(201);
    expect(res.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`);
    expect(typeof ((await res.json()) as { csrf: string }).csrf).toBe('string');
    expect(sessionRows()).toBe(1);
  });

  it("is today's setup under an empty variable, too", async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', '');
    expect((await post(setup, 'setup', first)).status).toBe(201);
  });
});

describe('logout and password from the window (the browser user is the one it acts on)', { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
  });

  const browserHash = (): string => getDb().select().from(users).get()!.password_hash;

  async function browserLogin(): Promise<string> {
    const res = await post(login, 'login', { username: 'admin', password: 'correct horse' });
    expect(res.status).toBe(200);
    return /aim_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
  }

  it('logout without all=1 is a no-op that sets no cookie and still wants the CSRF token', async () => {
    await seedUser();
    await browserLogin();
    const res = await post(logout, 'logout', {}, { window: true });
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(sessionRows()).toBe(1);
    expect((await post(logout, 'logout', {}, { window: true, csrf: 'wrong' })).status).toBe(403);
  });

  it('logout?all=1 from the window ends every browser session, sets no cookie, and wants the CSRF token', async () => {
    await seedUser();
    await browserLogin();
    await browserLogin();
    expect(sessionRows()).toBe(2);
    expect((await post(logout, 'logout', {}, { window: true, csrf: 'wrong', query: '?all=1' })).status).toBe(403);
    expect((await post(logout, 'logout', {}, { window: true, csrf: false, query: '?all=1' })).status).toBe(403);
    expect(sessionRows()).toBe(2);
    const res = await post(logout, 'logout', {}, { window: true, query: '?all=1' });
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(sessionRows()).toBe(0);
  });

  it('logout?all=1 from the window ends the sessions of every user, not only the first (AIM_USERNAME may name another)', async () => {
    await seedUser();
    getDb().insert(users).values({ username: 'other', password_hash: await hashPassword('second horse'), created_at: new Date().toISOString() }).run();
    await browserLogin();
    expect((await post(login, 'login', { username: 'other', password: 'second horse' })).status).toBe(200);
    expect(sessionRows()).toBe(2);
    expect((await post(logout, 'logout', {}, { window: true, query: '?all=1' })).status).toBe(204);
    expect(sessionRows()).toBe(0);
  });

  it('a browser session with a wrong x-aim-desktop is a browser: it needs the old password, and its logout?all=1 ends only its own user', async () => {
    await seedUser();
    getDb().insert(users).values({ username: 'other', password_hash: await hashPassword('second horse'), created_at: new Date().toISOString() }).run();
    const token = await browserLogin();
    expect((await post(login, 'login', { username: 'other', password: 'second horse' })).status).toBe(200);
    const csrf = getDb().select().from(sessions).where(eq(sessions.user_id, 1)).get()!.csrf;
    const asBrowser = (route: typeof login, name: string, body: unknown, query = ''): Promise<Response> =>
      route(
        new Request(`http://localhost/api/auth/${name}${query}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://localhost',
            cookie: `${SESSION_COOKIE}=${token}`,
            [DESKTOP_HEADER]: 'not the secret',
            [CSRF_HEADER]: csrf,
          },
          body: JSON.stringify(body),
        }),
        noParams,
      );
    const before = browserHash();
    expect((await asBrowser(password, 'password', { new: 'another horse' })).status).toBe(400);
    expect(browserHash()).toBe(before);
    expect((await asBrowser(logout, 'logout', {}, '?all=1')).status).toBe(204);
    expect(getDb().select().from(sessions).all().map((row) => row.user_id)).toEqual([2]);
  });

  it('logout?all=1 from the window with no browser user is still 204', async () => {
    expect((await post(logout, 'logout', {}, { window: true, query: '?all=1' })).status).toBe(204);
  });

  it('a request with a wrong secret, or the door mark, is a browser: logout?all=1 ends nothing of the others', async () => {
    await seedUser();
    await browserLogin();
    const wrong = await post(logout, 'logout', {}, { window: true, header: 'wrong', csrf: 'x', query: '?all=1' });
    expect(wrong.status).toBe(204); // no session: nothing to end
    expect(sessionRows()).toBe(1);
    const door = await logout(
      new Request('http://localhost/api/auth/logout?all=1', {
        method: 'POST',
        headers: { origin: 'http://localhost', [DESKTOP_HEADER]: SECRET, [DOOR_HEADER]: '1', [CSRF_HEADER]: desktopCsrf() },
      }),
      noParams,
    );
    expect(door.status).toBe(204);
    expect(sessionRows()).toBe(1);
  });

  it('the window sets a new browser password with no old one; the browser signs in with it, not the old one', async () => {
    await seedUser();
    const before = browserHash();
    const res = await post(password, 'password', { new: 'another horse' }, { window: true });
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(browserHash()).not.toBe(before);
    expect((await post(login, 'login', { username: 'admin', password: 'correct horse' })).status).toBe(401);
    expect((await post(login, 'login', { username: 'admin', password: 'another horse' })).status).toBe(200);
  });

  it('the window ignores a `current` it is sent, and keeps the browser sessions', async () => {
    await seedUser();
    await browserLogin();
    expect((await post(password, 'password', { current: 'whatever', new: 'another horse' }, { window: true })).status).toBe(204);
    expect(sessionRows()).toBe(1);
  });

  it('refuses the window a short or missing new password, and a CSRF token that is missing or wrong, changing nothing', async () => {
    await seedUser();
    const before = browserHash();
    expect((await post(password, 'password', { new: 'another horse' }, { window: true, csrf: 'wrong' })).status).toBe(403);
    expect((await post(password, 'password', { new: 'another horse' }, { window: true, csrf: false })).status).toBe(403);
    const short = await post(password, 'password', { new: 'short' }, { window: true });
    expect(short.status).toBe(400);
    expect(((await short.json()) as { error: string }).error).toMatch(/8 characters/);
    expect((await post(password, 'password', {}, { window: true })).status).toBe(400);
    expect(browserHash()).toBe(before);
  });

  it('refuses the window while no browser user exists', async () => {
    const res = await post(password, 'password', { new: 'another horse' }, { window: true });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/no browser sign-in/i);
  });

  it('a request with a wrong secret, or the door mark, cannot set a password without the old one', async () => {
    await seedUser();
    const before = browserHash();
    expect((await post(password, 'password', { new: 'another horse' }, { window: true, header: 'wrong' })).status).toBe(401);
    expect((await post(password, 'password', { new: 'another horse' })).status).toBe(401);
    const door = await password(
      new Request('http://localhost/api/auth/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
          [DESKTOP_HEADER]: SECRET,
          [DOOR_HEADER]: '1',
          [CSRF_HEADER]: desktopCsrf(),
        },
        body: JSON.stringify({ new: 'another horse' }),
      }),
      noParams,
    );
    expect(door.status).toBe(401);
    expect(browserHash()).toBe(before);
  });

  it('a signed-in browser still needs the old password: none given is 400, a wrong one is 400, and nothing changes', async () => {
    await seedUser();
    const token = await browserLogin();
    const csrf = getDb().select().from(sessions).get()!.csrf;
    const asBrowser = (body: unknown): Promise<Response> =>
      password(
        new Request('http://localhost/api/auth/password', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://localhost',
            cookie: `${SESSION_COOKIE}=${token}`,
            [CSRF_HEADER]: csrf,
          },
          body: JSON.stringify(body),
        }),
        noParams,
      );
    const before = browserHash();
    expect((await asBrowser({ new: 'another horse' })).status).toBe(400);
    expect((await asBrowser({ current: 'wrong wrong', new: 'another horse' })).status).toBe(400);
    expect(browserHash()).toBe(before);
    expect((await asBrowser({ current: 'correct horse', new: 'another horse' })).status).toBe(204);
    expect(browserHash()).not.toBe(before);
  });
});

describe('POST /api/auth/setup from the window under AIM_AUTH=off', { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    vi.stubEnv('AIM_AUTH', 'off');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it("is today's login-off rule for the window: the anonymous session's token `off` and an own Origin, and no cookie", async () => {
    // The window's own token is not the login-off session's token: the anonymous session wins (login off), so it is refused.
    expect((await post(setup, 'setup', first, { window: true })).status).toBe(403);
    expect(userRows()).toBe(0);
    const res = await post(setup, 'setup', first, { window: true, csrf: 'off' });
    expect(res.status).toBe(201);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.json()).toEqual({ username: 'admin' });
    expect(userRows()).toBe(1);
    expect(sessionRows()).toBe(0);
  });

  it('refuses the window a password change under AIM_AUTH=off: there is no login to change, whatever the token', async () => {
    await seedUser();
    const before = getDb().select().from(users).get()!.password_hash;
    // The window's own token is not the login-off session's `off`: 403 first (as for the setup route); with `off` the answer is the route's own 400.
    expect((await post(password, 'password', { new: 'another horse' }, { window: true })).status).toBe(403);
    const res = await post(password, 'password', { new: 'another horse' }, { window: true, csrf: 'off' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Login is disabled' });
    expect(getDb().select().from(users).get()!.password_hash).toBe(before);
  });

  it('still closes the setup to a request without the header, and keeps the Origin rule for the window', async () => {
    const closed = await post(setup, 'setup', first, { csrf: 'off' });
    expect(closed.status).toBe(403);
    expect(await closed.json()).toEqual({ error: SETUP_CLOSED_MESSAGE });
    const noOrigin = await setup(
      new Request('http://localhost/api/auth/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [DESKTOP_HEADER]: SECRET, [CSRF_HEADER]: 'off' },
        body: JSON.stringify(first),
      }),
      noParams,
    );
    expect(noOrigin.status).toBe(403);
    expect(await noOrigin.json()).toEqual({ error: 'Origin not allowed' });
    expect(userRows()).toBe(0);
  });
});

describe('the secret never leaves in an answer', { timeout: 20_000 }, () => {
  it("is in no body and no header of the setup route's answers, to the window or to a browser", async () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    const answers = [
      await post(setup, 'setup', first),
      await post(setup, 'setup', first, { window: true, csrf: false }),
      await post(setup, 'setup', { ...first, confirm: 'other other' }, { window: true }),
      await post(setup, 'setup', first, { window: true }),
      await post(setup, 'setup', first, { window: true }),
      await post(logout, 'logout', {}, { window: true }),
      await post(password, 'password', { current: 'a', new: 'bbbbbbbb' }, { window: true }),
    ];
    expect(answers.map((r) => r.status)).toEqual([403, 403, 400, 201, 409, 204, 204]);
    for (const res of answers) {
      expect(JSON.stringify([...res.headers.entries()])).not.toContain(SECRET);
      expect(await res.text()).not.toContain(SECRET);
    }
  });
});
