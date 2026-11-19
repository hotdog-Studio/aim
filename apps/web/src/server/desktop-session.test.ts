import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, sessions } from '@aim/core/db';
import { count } from 'drizzle-orm';
import { CSRF_HEADER, desktopSession, requireCsrf, requireSession, sessionOf, signedInUser } from './auth.ts';
import { DESKTOP_HEADER, desktopCsrf } from './desktop.ts';
import { getDb, resetDbForTests } from './db.ts';

const SECRET = 'c0ffee-per-start-secret';
let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-desktop-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  migrateDb(getDb());
});

afterEach(async () => {
  resetDbForTests();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

const fromWindow = (method = 'GET', headers: Record<string, string> = {}): Request =>
  new Request('http://127.0.0.1:8000/api/x', { method, headers: { [DESKTOP_HEADER]: SECRET, ...headers } });

// Design 6.4, D104: a request with the shell's secret is signed in with no user.
describe('requireSession for the app window', () => {
  it('signs a request with the secret in, with no user, no cookie and no session row', () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    const req = fromWindow();
    const session = requireSession(req);
    expect(signedInUser(session)).toBeNull();
    expect(session.tokenHash).toBe('');
    expect(session.slid).toBe(false);
    expect(session.refreshCookie).toBeUndefined();
    expect(sessionOf(req)).toBe(session);
    expect(getDb().select({ n: count() }).from(sessions).get()!.n).toBe(0);
  });

  it("gives it the process's CSRF token, which is random and not the login-off constant", () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    const session = requireSession(fromWindow());
    expect(session.csrf).toBe(desktopCsrf());
    expect(session.csrf).not.toBe('off');
    expect(requireSession(fromWindow()).csrf).toBe(session.csrf);
  });

  it('still checks CSRF: a mutation without the token, or with another, is refused; with it, accepted', () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const bare = fromWindow(method);
      expect(() => requireCsrf(bare, requireSession(bare)), method).toThrow(expect.objectContaining({ status: 403 }));
      const off = fromWindow(method, { [CSRF_HEADER]: 'off' });
      expect(() => requireCsrf(off, requireSession(off)), method).toThrow(expect.objectContaining({ status: 403 }));
      const ok = fromWindow(method, { [CSRF_HEADER]: desktopCsrf() });
      expect(() => requireCsrf(ok, requireSession(ok)), method).not.toThrow();
    }
  });

  it('answers 401 to a wrong, empty or repeated header', () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    const twice = new Request('http://127.0.0.1:8000/api/x');
    twice.headers.append(DESKTOP_HEADER, SECRET);
    twice.headers.append(DESKTOP_HEADER, SECRET);
    for (const req of [fromWindow('GET', { [DESKTOP_HEADER]: 'wrong' }), fromWindow('GET', { [DESKTOP_HEADER]: '' }), twice]) {
      expect(() => requireSession(req)).toThrow(expect.objectContaining({ status: 401 }));
    }
  });

  it('is an ordinary (here unauthorised) request while the variable is unset or empty, header or not', () => {
    for (const value of [undefined, '']) {
      vi.stubEnv('AIM_DESKTOP_SECRET', value as string);
      expect(() => requireSession(fromWindow())).toThrow(expect.objectContaining({ status: 401 }));
    }
  });

  it('leaves AIM_AUTH=off as it is: the anonymous session with its constant token, and the Origin rule', () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    vi.stubEnv('AIM_AUTH', 'off');
    const session = requireSession(fromWindow());
    expect(session.csrf).toBe('off');
    expect(session.user).toEqual({ id: 0, username: 'anonymous' });
    expect(() => requireSession(fromWindow('POST'))).toThrow(expect.objectContaining({ status: 403 }));
  });
});

// Design 6.4, D104: the window's session has no user, and a reader that forgets signedInUser must fail loudly.
describe('the window session has no readable user', () => {
  it('throws when `user` is read, whoever reads it', () => {
    vi.stubEnv('AIM_DESKTOP_SECRET', SECRET);
    for (const session of [desktopSession(), requireSession(fromWindow())]) {
      expect(() => session.user).toThrow('The app window has no user');
      expect(() => session.user.username).toThrow('The app window has no user');
    }
  });

  it('is still copied, spread and serialised without reading `user`, and signedInUser answers null', () => {
    const session = desktopSession();
    expect(signedInUser(session)).toBeNull();
    expect(Object.keys(session)).not.toContain('user');
    expect(() => ({ ...session })).not.toThrow();
    expect(JSON.parse(JSON.stringify(session))).toEqual({
      csrf: desktopCsrf(),
      tokenHash: '',
      expiresAt: '',
      slid: false,
      desktop: true,
    });
    expect(() => structuredClone({ ...session })).not.toThrow();
  });
});
