import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, sessions, users } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { HttpError } from '@aim/core/events';
import { eq } from 'drizzle-orm';
import {
  AUTOMATIC_HEADER,
  CSRF_HEADER,
  PasswordSchema,
  SESSION_COOKIE,
  SESSION_LONG_MS,
  SESSION_SHORT_MS,
  anonymousSession,
  clearSessionCookie,
  createSession,
  deleteAllSessions,
  deleteSession,
  ensureEnvUser,
  envUserResets,
  getSession,
  getSessionByToken,
  hashPassword,
  hashToken,
  isSecureRequest,
  requireCsrf,
  requireSession,
  sessionOf,
  sessionCookie,
  userCount,
  verifyPassword,
} from './auth.ts';
import { getDb, resetDbForTests } from './db.ts';
import { WorkerDownError } from './errors.ts';
import { handle, json } from './http.ts';

let configDir: string;
let db: Db;
const T0 = new Date('2026-01-01T00:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;

beforeEach(async () => {
  configDir = await mkdtemp(path.join(tmpdir(), 'aim-web-auth-'));
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  resetDbForTests();
  db = getDb();
  migrateDb(db);
});

afterEach(async () => {
  resetDbForTests();
  vi.unstubAllEnvs();
  await rm(configDir, { recursive: true, force: true });
});

function addUser(username = 'admin'): number {
  return db
    .insert(users)
    .values({ username, password_hash: 'x', created_at: T0.toISOString() })
    .returning({ id: users.id })
    .get().id;
}

const withCookie = (token: string, init: RequestInit = {}, url = 'http://localhost/api/x') =>
  new Request(url, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), cookie: `${SESSION_COOKIE}=${token}` },
  });

/** What `fn` throws, synchronously: `requireSession` is no promise (a refusal is a throw inside the route's async handler). */
const refusalOf = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
};

/** A route that resolves the session, then throws `err`. */
const failing = (err: unknown) =>
  handle(async (req) => {
    requireSession(req);
    throw err;
  });

describe('passwords', { timeout: 20_000 }, () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const hash = await hashPassword('secret12');
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(hash, 'secret12')).toBe(true);
    expect(await verifyPassword(hash, 'secret13')).toBe(false);
  });

  it('verifyPassword is false for a malformed stored hash', async () => {
    expect(await verifyPassword('x', 'secret12')).toBe(false);
  });

  it('PasswordSchema requires 8 characters', () => {
    expect(PasswordSchema.safeParse('1234567').success).toBe(false);
    expect(PasswordSchema.safeParse('12345678').success).toBe(true);
  });
});

describe('createSession', () => {
  it('stores only the token hash, with a csrf token and metadata', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, ip: '1.2.3.4', userAgent: 'ua', now: T0 });
    expect(s.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.csrf).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rows = db.select().from(sessions).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      token_hash: hashToken(s.token),
      user_id: uid,
      csrf: s.csrf,
      ip: '1.2.3.4',
      user_agent: 'ua',
      remember: 0,
    });
    expect(JSON.stringify(rows)).not.toContain(s.token);
    expect(hashToken('abc')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('expires in 12 h without remember and 30 d with it', async () => {
    const uid = addUser();
    const short = await createSession(db, uid, { remember: false, now: T0 });
    const long = await createSession(db, uid, { remember: true, now: T0 });
    expect(short.expiresAt).toBe(at(SESSION_SHORT_MS).toISOString());
    expect(long.expiresAt).toBe(at(SESSION_LONG_MS).toISOString());
    expect(SESSION_SHORT_MS).toBe(12 * 3_600_000);
    expect(SESSION_LONG_MS).toBe(30 * 86_400_000);
    const rows = db.select().from(sessions).where(eq(sessions.token_hash, hashToken(long.token))).all();
    expect(rows[0]?.remember).toBe(1);
  });

  it('rejects, and does not throw at the call, when the work fails (the contract of the async function it was)', async () => {
    const uid = addUser();
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = createSession(db, uid, { remember: false, now: new Date(Number.NaN) });
    }).not.toThrow();
    await expect(pending).rejects.toBeInstanceOf(RangeError);
  });
});

describe('the session sweep at login', () => {
  const hashes = (): string[] => db.select({ h: sessions.token_hash }).from(sessions).all().map((r) => r.h);

  it('deletes every expired session, of any user, when it creates one; live ones stay', async () => {
    const uid = addUser();
    const other = addUser('other');
    const expired = await createSession(db, uid, { remember: false, now: T0 });
    const expiredOther = await createSession(db, other, { remember: false, now: at(MIN) });
    const live = await createSession(db, other, { remember: false, now: at(10 * MIN) });
    const remembered = await createSession(db, uid, { remember: true, now: T0 });
    // The login, a minute after the second one expired (12 h after it was made).
    const login = await createSession(db, uid, { remember: false, now: at(SESSION_SHORT_MS + 2 * MIN) });
    expect(hashes().toSorted()).toEqual([live, remembered, login].map((s) => hashToken(s.token)).toSorted());
    expect(hashes()).not.toContain(hashToken(expired.token));
    expect(hashes()).not.toContain(hashToken(expiredOther.token));
  });

  it('counts a session expiring at that instant as expired, as a lookup does', async () => {
    const uid = addUser();
    const ending = await createSession(db, uid, { remember: false, now: T0 });
    await createSession(db, uid, { remember: false, now: at(SESSION_SHORT_MS) });
    expect(hashes()).not.toContain(hashToken(ending.token));
    expect(getSessionByToken(ending.token, at(SESSION_SHORT_MS))).toBeNull();
  });
});

describe('getSession', () => {
  it('returns the user, csrf, hash and expiry for a live session', async () => {
    const uid = addUser('alice');
    const s = await createSession(db, uid, { remember: false, now: T0 });
    const info = getSession(withCookie(s.token), at(MIN));
    expect(info).toEqual({
      user: { id: uid, username: 'alice' },
      csrf: s.csrf,
      tokenHash: hashToken(s.token),
      expiresAt: s.expiresAt,
      slid: false,
    });
  });

  it('is null without a cookie, with other cookies, or with an unknown token', () => {
    expect(getSession(new Request('http://localhost/'), T0)).toBeNull();
    expect(
      getSession(new Request('http://localhost/', { headers: { cookie: 'other=1' } }), T0),
    ).toBeNull();
    expect(getSession(withCookie('nope'), T0)).toBeNull();
    expect(getSessionByToken('nope', T0)).toBeNull();
  });

  it('treats an unparsable expires_at as expired and deletes the row', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    db.update(sessions).set({ expires_at: 'garbage' }).run();
    expect(getSession(withCookie(s.token), at(MIN))).toBeNull();
    expect(db.select().from(sessions).all()).toHaveLength(0);
  });

  it('finds the session cookie among several', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    const req = new Request('http://localhost/', {
      headers: { cookie: `a=1; ${SESSION_COOKIE}=${s.token}; b=2` },
    });
    expect(getSession(req, at(MIN))?.user.id).toBe(uid);
  });

  it('deletes an expired row and returns null', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    expect(getSession(withCookie(s.token), at(SESSION_SHORT_MS))).toBeNull();
    expect(db.select().from(sessions).all()).toHaveLength(0);
  });

  it('does not slide within 5 minutes of the last slide', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    const info = getSession(withCookie(s.token), at(5 * MIN));
    expect(info?.expiresAt).toBe(s.expiresAt);
  });

  it('slides by the short lifetime after more than 5 minutes', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    const info = getSession(withCookie(s.token), at(10 * MIN));
    expect(info?.expiresAt).toBe(at(10 * MIN + SESSION_SHORT_MS).toISOString());
    const row = db.select().from(sessions).get();
    expect(row?.expires_at).toBe(info?.expiresAt);
    // measured from the new slide, so a hit 3 min later does not slide again
    const again = getSession(withCookie(s.token), at(13 * MIN));
    expect(again?.expiresAt).toBe(info?.expiresAt);
  });

  it('slides a remembered session by 30 days, even after an earlier slide', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: true, now: T0 });
    const first = getSession(withCookie(s.token), at(10 * MIN));
    expect(first?.expiresAt).toBe(at(10 * MIN + SESSION_LONG_MS).toISOString());
    const second = getSession(withCookie(s.token), at(20 * MIN));
    expect(second?.expiresAt).toBe(at(20 * MIN + SESSION_LONG_MS).toISOString());
  });
});

describe('sliding cookie refresh', () => {
  it('a slid lookup returns slid and a refreshCookie with the new Expires, Secure only over https', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    const info = getSession(withCookie(s.token), at(10 * MIN));
    expect(info?.slid).toBe(true);
    expect(info?.refreshCookie).toBe(sessionCookie(s.token, info!.expiresAt, false));
    expect(info?.refreshCookie).toContain(`Expires=${new Date(info!.expiresAt).toUTCString()}`);
    expect(info?.refreshCookie?.split('; ')).not.toContain('Secure'); // an attribute, not a piece of the random token

    const secure = getSession(withCookie(s.token, {}, 'https://localhost/api/x'), at(20 * MIN));
    expect(secure?.refreshCookie).toMatch(/; Secure$/);
  });

  it('a lookup within 5 minutes does not slide and has no refreshCookie', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    const info = getSession(withCookie(s.token), at(2 * MIN));
    expect(info?.slid).toBe(false);
    expect(info?.refreshCookie).toBeUndefined();
  });

  it('getSessionByToken reports slid but sets no cookie itself', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    const info = getSessionByToken(s.token, at(10 * MIN));
    expect(info?.slid).toBe(true);
    expect(info?.refreshCookie).toBeUndefined();
  });

  it('getSessionByToken with slide:false never moves expires_at', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    const before = db.select().from(sessions).get()!.expires_at;
    const info = getSessionByToken(s.token, at(10 * MIN), { slide: false });
    expect(info?.slid).toBe(false);
    expect(db.select().from(sessions).get()!.expires_at).toBe(before);
  });

  it('getSessionByToken with slide:false still deletes an expired session', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    expect(getSessionByToken(s.token, at(SESSION_SHORT_MS + MIN), { slide: false })).toBeNull();
    expect(db.select().from(sessions).all()).toHaveLength(0);
  });

  it('handle() appends the refresh cookie only when the session slid', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const route = handle(async (req) => {
        requireSession(req);
        return json({ ok: true });
      });
      const ctx = { params: Promise.resolve({}) };
      vi.setSystemTime(at(10 * MIN));
      const slid = await route(withCookie(s.token), ctx);
      expect(slid.headers.get('set-cookie')).toMatch(/^aim_session=.+; Expires=.+/);
      vi.setSystemTime(at(12 * MIN));
      const fresh = await route(withCookie(s.token), ctx);
      expect(fresh.headers.get('set-cookie')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('handle() appends the refresh cookie to an error answer when the session slid before the throw', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const ctx = { params: Promise.resolve({}) };
      vi.setSystemTime(at(10 * MIN));
      const busy = await failing(new HttpError(409, 'busy'))(withCookie(s.token), ctx);
      expect(busy.status).toBe(409);
      expect(await busy.json()).toEqual({ error: 'busy' });
      const slidTo = db.select().from(sessions).get()!.expires_at;
      expect(busy.headers.getSetCookie()).toEqual([sessionCookie(s.token, slidTo, false)]);

      vi.setSystemTime(at(20 * MIN));
      const down = await failing(new WorkerDownError('gone'))(withCookie(s.token), ctx);
      expect(down.status).toBe(503);
      expect(down.headers.get('set-cookie')).toMatch(/^aim_session=.+; Expires=.+/);

      vi.setSystemTime(at(22 * MIN)); // within 5 min of the last slide: no refresh to send
      const quiet = await failing(new HttpError(409, 'busy'))(withCookie(s.token), ctx);
      expect(quiet.status).toBe(409);
      expect(quiet.headers.get('set-cookie')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('automatic requests do not slide the session (the owner\'s D60)', () => {
  const MARKED = { headers: { [AUTOMATIC_HEADER]: '1' } };

  it('requireSession with slide:false leaves expires_at and sets no refresh cookie', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(at(10 * MIN)); // past the 5-minute slide interval
      const info = requireSession(withCookie(s.token), { slide: false });
      expect(info.slid).toBe(false);
      expect(info.refreshCookie).toBeUndefined();
      expect(info.user.id).toBe(uid);
      expect(db.select().from(sessions).get()!.expires_at).toBe(s.expiresAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a request that carries the automatic marker leaves expires_at, for a short and a remembered session', async () => {
    const uid = addUser();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const remember of [false, true]) {
        db.delete(sessions).run();
        const s = await createSession(db, uid, { remember, now: T0 });
        vi.setSystemTime(at(10 * MIN));
        const info = requireSession(withCookie(s.token, MARKED));
        expect(info.slid, String(remember)).toBe(false);
        expect(info.refreshCookie).toBeUndefined();
        expect(db.select().from(sessions).get()!.expires_at).toBe(s.expiresAt);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('a plain request past the interval still slides, and a marker with another value does not count', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(at(10 * MIN));
      expect(requireSession(withCookie(s.token, { headers: { [AUTOMATIC_HEADER]: '0' } })).slid).toBe(true);
      vi.setSystemTime(at(20 * MIN));
      expect(requireSession(withCookie(s.token)).slid).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the marker weakens nothing: no cookie, a bad token and an expired session are refused as before', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false, now: T0 });
    expect(refusalOf(() => requireSession(new Request('http://localhost/api/x', MARKED)))).toMatchObject({ status: 401 });
    expect(refusalOf(() => requireSession(withCookie('bad', MARKED)))).toMatchObject({ status: 401 });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(at(SESSION_SHORT_MS + MIN));
      expect(refusalOf(() => requireSession(withCookie(s.token, MARKED)))).toMatchObject({ status: 401 });
      expect(db.select().from(sessions).all()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the marker does not skip the login-off Host check', async () => {
    vi.stubEnv('AIM_AUTH', 'off');
    vi.stubEnv('AIM_PUBLIC_URL', 'https://aim.example');
    const err = refusalOf(() => requireSession(new Request('http://evil.example/api/x', MARKED)));
    expect(err).toMatchObject({ status: 403, message: 'Host not allowed' });
  });
});

describe('requireSession', () => {
  it('is 401 without a cookie or with a bad token', async () => {
    const err = refusalOf(() => requireSession(new Request('http://localhost/api/x')));
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 401, message: 'Unauthorized' });
    expect(refusalOf(() => requireSession(withCookie('bad')))).toMatchObject({ status: 401 });
  });

  it('resolves the session for a valid cookie', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false });
    expect(requireSession(withCookie(s.token)).user.id).toBe(uid);
  });

  it('resolves the anonymous user when AIM_AUTH=off', async () => {
    vi.stubEnv('AIM_AUTH', 'off');
    expect(requireSession(new Request('http://localhost/api/x'))).toEqual({
      user: { id: 0, username: 'anonymous' },
      csrf: 'off',
      tokenHash: '',
      expiresAt: '',
      slid: false,
    });
  });

  // D9, R750, C5-07: the login is off for AIM_AUTH=off and for an empty AIM_USERNAME alike.
  describe('with the login off', () => {
    const at = (url: string, init: RequestInit = {}) => new Request(url, init);

    const login = [
      ['AIM_AUTH=off', { AIM_AUTH: 'off' }],
      ['an empty AIM_USERNAME', { AIM_USERNAME: '' }],
    ] as const;

    it.each(login)('accepts any Host when AIM_PUBLIC_URL is unset, with %s (D45)', async (_name, env) => {
      for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
      vi.stubEnv('AIM_PUBLIC_URL', '');
      for (const host of ['nas.lan:8090', '192.168.1.20:8090', 'localhost:8000']) {
        const req = at('http://localhost/api/x', { headers: { host } });
        expect(requireSession(req).user.username, host).toBe('anonymous');
      }
    });

    it.each(login)('refuses a cross-site POST and passes a same-origin one when AIM_PUBLIC_URL is unset, with %s (D45)', async (_name, env) => {
      for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
      vi.stubEnv('AIM_PUBLIC_URL', '');
      const post = (origin?: string) =>
        at('http://localhost/api/x', { method: 'POST', headers: { host: 'nas.lan:8090', ...(origin ? { origin } : {}) } });
      for (const origin of [undefined, 'null', 'http://evil.example', 'http://nas.lan', 'http://localhost:8090']) {
        expect(refusalOf(() => requireSession(post(origin))), String(origin)).toMatchObject({ status: 403, message: 'Origin not allowed' });
      }
      expect(requireSession(post('http://nas.lan:8090'))).toMatchObject({ csrf: 'off' });
    });

    it("takes the Host from the request URL when there is no Host header (Request objects in tests, HTTP/1.0)", async () => {
      vi.stubEnv('AIM_AUTH', 'off');
      vi.stubEnv('AIM_PUBLIC_URL', '');
      const post = (origin: string) => at('http://nas.lan:8090/api/x', { method: 'POST', headers: { origin } });
      expect(requireSession(post('http://nas.lan:8090'))).toMatchObject({ csrf: 'off' });
      expect(refusalOf(() => requireSession(post('http://evil.example')))).toMatchObject({ status: 403 });
    });

    it("accepts only AIM_PUBLIC_URL's host when it is set, answering 403 to a foreign Host", async () => {
      vi.stubEnv('AIM_AUTH', 'off');
      vi.stubEnv('AIM_PUBLIC_URL', 'http://192.168.1.20:8090');
      expect(requireSession(at('http://x/api/x', { headers: { host: '192.168.1.20:8090' } }))).toBeDefined();
      for (const host of ['localhost:8090', 'nas.lan:8090']) {
        expect(refusalOf(() => requireSession(at('http://x/api/x', { headers: { host } })))).toMatchObject({ status: 403, message: 'Host not allowed' });
      }
    });

    it('refuses a mutation whose Origin is missing or foreign, and passes GET, HEAD and OPTIONS without one', async () => {
      vi.stubEnv('AIM_AUTH', 'off');
      vi.stubEnv('AIM_PUBLIC_URL', 'https://aim.example.com');
      const headers = (origin?: string): Record<string, string> => ({ host: 'aim.example.com', ...(origin ? { origin } : {}) });
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        for (const origin of [undefined, 'null', 'https://evil.example', 'http://localhost:8000']) {
          const err = refusalOf(() => requireSession(at('https://aim.example.com/api/x', { method, headers: headers(origin) })));
          expect(err, `${method} ${origin}`).toMatchObject({ status: 403, message: 'Origin not allowed' });
        }
        expect(requireSession(at('https://aim.example.com/api/x', { method, headers: headers('https://aim.example.com') }))).toMatchObject({ csrf: 'off' });
      }
      for (const method of ['GET', 'HEAD', 'OPTIONS']) {
        expect(requireSession(at('https://aim.example.com/api/x', { method, headers: headers() }))).toBeDefined();
      }
    });

    it('is not applied when the login is on', async () => {
      vi.stubEnv('AIM_PUBLIC_URL', 'https://aim.example.com');
      const uid = addUser();
      const s = await createSession(db, uid, { remember: false });
      const req = new Request('http://192.168.1.20:8090/api/x', {
        method: 'POST',
        headers: { cookie: `${SESSION_COOKIE}=${s.token}`, host: '192.168.1.20:8090' },
      });
      expect((requireSession(req)).user.id).toBe(uid);
    });
  });

  it('records the resolved session for sessionOf', async () => {
    const uid = addUser();
    const s = await createSession(db, uid, { remember: false });
    const req = withCookie(s.token);
    expect(sessionOf(req)).toBeUndefined();
    const info = requireSession(req);
    expect(sessionOf(req)).toBe(info);
  });
});

describe('requireCsrf', () => {
  const session = { user: { id: 1, username: 'a' }, csrf: 'tok-123', tokenHash: 'h', expiresAt: '', slid: false };
  const req = (method: string, csrf?: string) =>
    new Request('http://localhost/api/x', {
      method,
      headers: csrf === undefined ? {} : { [CSRF_HEADER]: csrf },
    });

  it('rejects a wrong or missing header on mutating methods with 403', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(() => requireCsrf(req(method, 'wrong'), session)).toThrow(HttpError);
      expect(() => requireCsrf(req(method), session)).toThrow('CSRF token mismatch');
      expect(() => requireCsrf(req(method, 'tok-12x'), session)).toThrow(
        expect.objectContaining({ status: 403 }),
      );
    }
  });

  it('passes with the right header', () => {
    expect(() => requireCsrf(req('POST', 'tok-123'), session)).not.toThrow();
  });

  it('never checks GET', () => {
    expect(() => requireCsrf(req('GET'), session)).not.toThrow();
    expect(() => requireCsrf(req('GET', 'wrong'), session)).not.toThrow();
  });

  it("still runs under AIM_AUTH=off, where the anonymous session's token is 'off' (R65)", () => {
    vi.stubEnv('AIM_AUTH', 'off');
    const anon = anonymousSession();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(() => requireCsrf(req(method), anon)).toThrow(expect.objectContaining({ status: 403 }));
      expect(() => requireCsrf(req(method, 'wrong'), anon)).toThrow('CSRF token mismatch');
      expect(() => requireCsrf(req(method, 'off'), anon)).not.toThrow();
    }
    expect(() => requireCsrf(req('POST', 'wrong'), session)).toThrow(HttpError);
    expect(() => requireCsrf(req('GET'), anon)).not.toThrow();
  });
});

describe('cookies', () => {
  const exp = '2026-02-01T00:00:00.000Z';

  it('sessionCookie has HttpOnly, SameSite=Lax, Expires and Secure only when asked', () => {
    const plain = sessionCookie('tok', exp, false);
    expect(plain).toBe(`aim_session=tok; Path=/; HttpOnly; SameSite=Lax; Expires=${new Date(exp).toUTCString()}`);
    expect(plain).not.toContain('Secure');
    expect(sessionCookie('tok', exp, true)).toBe(`${plain}; Secure`);
  });

  it('clearSessionCookie expires immediately', () => {
    expect(clearSessionCookie()).toBe('aim_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  });

  it('isSecureRequest honours X-Forwarded-Proto and the URL protocol', () => {
    expect(isSecureRequest(new Request('http://x/'))).toBe(false);
    expect(isSecureRequest(new Request('https://x/'))).toBe(true);
    expect(isSecureRequest(new Request('http://x/', { headers: { 'x-forwarded-proto': 'https' } }))).toBe(true);
    expect(
      isSecureRequest(new Request('http://x/', { headers: { 'x-forwarded-proto': 'https, http' } })),
    ).toBe(true);
    expect(
      isSecureRequest(new Request('http://x/', { headers: { 'x-forwarded-proto': 'http, https' } })),
    ).toBe(false);
  });
});

describe('deleting sessions', () => {
  it("deleteSession removes one row; deleteAllSessions removes a user's and counts them", async () => {
    const a = addUser('a');
    const b = addUser('b');
    const s1 = await createSession(db, a, { remember: false });
    await createSession(db, a, { remember: true });
    await createSession(db, b, { remember: false });
    await deleteSession(db, hashToken(s1.token));
    expect(db.select().from(sessions).all()).toHaveLength(2);
    expect(await deleteAllSessions(db, a)).toBe(1);
    expect(await deleteAllSessions(db, a)).toBe(0);
    expect(db.select().from(sessions).all()).toHaveLength(1);
  });
});

describe('ensureEnvUser and userCount', () => {
  it('creates the user, then overwrites the hash keeping the id and sessions', async () => {
    expect(await userCount(db)).toBe(0);
    await ensureEnvUser(db, { AIM_USERNAME: 'root', AIM_PASSWORD: 'first-pass' });
    expect(await userCount(db)).toBe(1);
    const first = db.select().from(users).get()!;
    expect(await verifyPassword(first.password_hash, 'first-pass')).toBe(true);
    const s = await createSession(db, first.id, { remember: false });

    await ensureEnvUser(db, { AIM_USERNAME: 'root', AIM_PASSWORD: 'second-pass' });
    expect(await userCount(db)).toBe(1);
    const second = db.select().from(users).get()!;
    expect(second.id).toBe(first.id);
    expect(await verifyPassword(second.password_hash, 'second-pass')).toBe(true);
    expect(await verifyPassword(second.password_hash, 'first-pass')).toBe(false);
    expect(getSessionByToken(s.token)?.user.id).toBe(first.id);
  });

  it('refuses a password under 8 characters: warns without the value, creates and overwrites nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await ensureEnvUser(db, { AIM_USERNAME: 'root', AIM_PASSWORD: 'abc123' });
      expect(await userCount(db)).toBe(0);
      await ensureEnvUser(db, { AIM_USERNAME: 'root', AIM_PASSWORD: 'long-enough' });
      const before = db.select().from(users).get()!.password_hash;
      await ensureEnvUser(db, { AIM_USERNAME: 'root', AIM_PASSWORD: 'abc123' });
      expect(db.select().from(users).get()!.password_hash).toBe(before);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(String(warn.mock.calls[0]![0])).toContain('AIM_PASSWORD');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('abc123');
    } finally {
      warn.mockRestore();
    }
  });

  it('tells which user it resets at every start, so the Settings page can say so', () => {
    const env = { AIM_USERNAME: 'root', AIM_PASSWORD: 'long-enough' };
    expect(envUserResets('root', env)).toBe(true);
    expect(envUserResets('admin', env)).toBe(false);
    expect(envUserResets('root', { AIM_USERNAME: 'root' })).toBe(false);
    expect(envUserResets('root', { AIM_USERNAME: 'root', AIM_PASSWORD: 'abc123' })).toBe(false); // refused, so never applied
    expect(envUserResets('', { AIM_USERNAME: '', AIM_PASSWORD: 'long-enough' })).toBe(false);
    vi.stubEnv('AIM_USERNAME', 'root');
    vi.stubEnv('AIM_PASSWORD', 'long-enough');
    try {
      expect(envUserResets('root')).toBe(true); // reads the process env by default
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does nothing unless both variables are set and non-empty', async () => {
    await ensureEnvUser(db, {});
    await ensureEnvUser(db, { AIM_USERNAME: 'root' });
    await ensureEnvUser(db, { AIM_PASSWORD: 'first-pass' });
    await ensureEnvUser(db, { AIM_USERNAME: '', AIM_PASSWORD: 'first-pass' });
    await ensureEnvUser(db, { AIM_USERNAME: 'root', AIM_PASSWORD: '' });
    expect(await userCount(db)).toBe(0);
  });
});
