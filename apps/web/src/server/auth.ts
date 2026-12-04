import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import type { Algorithm } from '@node-rs/argon2';
import { sessions, users } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { HttpError } from '@aim/core/events';
import { promised } from '@aim/core/util';
import { count, eq, lte } from 'drizzle-orm';
import { z } from 'zod';
import { AUTOMATIC_HEADER } from '../lib/automatic-header.ts';
import { getDb } from './db.ts';
import { desktopCsrf, desktopRequest } from './desktop.ts';
import { authDisabled } from './env.ts';
import { hostAllowed, originAllowed } from './host-guard.ts';

// `Algorithm` is an ambient const enum, unusable under verbatimModuleSyntax: 2 is Algorithm.Argon2id.
const ARGON2ID = 2 as Algorithm;

export const PasswordSchema = z.string().min(8);

export async function hashPassword(pw: string): Promise<string> {
  return await hash(pw, { algorithm: ARGON2ID });
}

export async function verifyPassword(passwordHash: string, pw: string): Promise<boolean> {
  try {
    return await verify(passwordHash, pw);
  } catch {
    return false; // a malformed stored hash never verifies
  }
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export const SESSION_COOKIE = 'aim_session';
export const CSRF_HEADER = 'x-aim-csrf';
/**
 * Sent as `1` by the web app's own timers and reconnects (the event hub's `/api/state` probes, the live
 * log's poll): such a request is fully authenticated but does not slide the session (the owner's D60), so
 * an open tab nobody touches expires as usual. Only a person's actions slide it. The header can only
 * lower what a request does to the session, so a client that sends it gains nothing.
 */
export { AUTOMATIC_HEADER };
export const SESSION_SHORT_MS = 12 * 3_600_000;
export const SESSION_LONG_MS = 30 * 86_400_000;
const SLIDE_AFTER_MS = 5 * 60_000;

export interface NewSession {
  token: string;
  csrf: string;
  expiresAt: string;
}

export interface SessionInfo {
  user: { id: number; username: string };
  csrf: string;
  tokenHash: string;
  expiresAt: string;
  /** True only when this lookup moved `expires_at`. */
  slid: boolean;
  /** Set-Cookie value carrying the slid expiry to the browser; `getSession` sets it when `slid`. */
  refreshCookie?: string;
  /**
   * True for the app window's session (design 6.4, D104): signed in with no user. Reading its `user` throws:
   * read the user through `signedInUser`.
   */
  desktop?: true;
}

const randomToken = (): string => randomBytes(32).toString('base64url');

/**
 * A new session for `userId` (a login or the first-run setup). It first sweeps every expired
 * session, of any user: one is otherwise deleted only when its cookie comes back, so a browser
 * that never returns would leave its row for good. `expires_at` is ISO-8601 in UTC, so text order
 * is time order; a row whose `expires_at` does not parse may stay until its cookie comes back,
 * when the lookup fails it closed.
 */
export function createSession(
  db: Db,
  userId: number,
  opts: { remember: boolean; ip?: string; userAgent?: string; now?: Date },
): Promise<NewSession> {
  // The database is synchronous; a failed insert rejects the promise, as it did when this function was `async`.
  return promised(() => {
    const now = opts.now ?? new Date();
    db.delete(sessions).where(lte(sessions.expires_at, now.toISOString())).run();
    const token = randomToken();
    const csrf = randomToken();
    const lifetime = opts.remember ? SESSION_LONG_MS : SESSION_SHORT_MS;
    const expiresAt = new Date(now.getTime() + lifetime).toISOString();
    db.insert(sessions)
      .values({
        token_hash: hashToken(token),
        user_id: userId,
        csrf,
        created_at: now.toISOString(),
        expires_at: expiresAt,
        ip: opts.ip ?? null,
        user_agent: opts.userAgent ?? null,
        remember: opts.remember ? 1 : 0,
      })
      .run();
    return { token, csrf, expiresAt };
  });
}

/**
 * The session row for `tokenHash` joined to its user, or null when there is none or it has
 * expired; an expired row is deleted. An unparsable expires_at (NaN) counts as expired: fail closed.
 */
function liveSessionRow(db: Db, tokenHash: string, now: Date) {
  const row = db
    .select({
      csrf: sessions.csrf,
      expires_at: sessions.expires_at,
      remember: sessions.remember,
      user_id: users.id,
      username: users.username,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.user_id))
    .where(eq(sessions.token_hash, tokenHash))
    .get();
  if (!row) return null;
  const expiresMs = Date.parse(row.expires_at);
  if (Number.isNaN(expiresMs) || expiresMs <= now.getTime()) {
    db.delete(sessions).where(eq(sessions.token_hash, tokenHash)).run();
    return null;
  }
  return { row, expiresMs };
}

/** Looks the session up by its raw token; deletes it when expired, slides its expiry when stale. */
export function getSessionByToken(
  token: string,
  now: Date = new Date(),
  opts: { slide?: boolean } = {},
): SessionInfo | null {
  const slide = opts.slide ?? true;
  const db = getDb();
  const tokenHash = hashToken(token);
  const live = liveSessionRow(db, tokenHash, now);
  if (!live) return null;
  const { row, expiresMs } = live;

  let expiresAt = row.expires_at;
  let slid = false;
  const lifetime = row.remember ? SESSION_LONG_MS : SESSION_SHORT_MS;
  const lastSlide = expiresMs - lifetime;
  if (slide && now.getTime() - lastSlide > SLIDE_AFTER_MS) {
    expiresAt = new Date(now.getTime() + lifetime).toISOString();
    slid = true;
    db.update(sessions).set({ expires_at: expiresAt }).where(eq(sessions.token_hash, tokenHash)).run();
  }
  return {
    user: { id: row.user_id, username: row.username },
    csrf: row.csrf,
    tokenHash,
    expiresAt,
    slid,
  };
}

function cookieValue(header: string | null, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const sep = part.indexOf('=');
    if (sep > 0 && part.slice(0, sep).trim() === name) return part.slice(sep + 1).trim();
  }
  return undefined;
}

export function getSession(req: Request, now?: Date, opts: { slide?: boolean } = {}): SessionInfo | null {
  const token = cookieValue(req.headers.get('cookie'), SESSION_COOKIE);
  if (!token) return null;
  const info = getSessionByToken(token, now, opts);
  if (info?.slid) info.refreshCookie = sessionCookie(token, info.expiresAt, isSecureRequest(req));
  return info;
}

const resolved = new WeakMap<Request, SessionInfo>();

/** The session `requireSession` resolved for this request, if it has run. */
export function sessionOf(req: Request): SessionInfo | undefined {
  return resolved.get(req);
}

export function anonymousSession(): SessionInfo {
  return { user: { id: 0, username: 'anonymous' }, csrf: 'off', tokenHash: '', expiresAt: '', slid: false };
}

/**
 * The session of a request that carries the desktop shell's secret (design 6.4, D104): no user, no row, no cookie, and
 * a CSRF token made once per web process. `tokenHash` is empty, as for the anonymous session, so nothing looks it up.
 * Its `user` is typed like any session's (the existing readers' types stay) but reading it throws: a reader that forgets
 * `signedInUser` fails loudly instead of showing an empty name or acting on user 0. The property is not enumerable, so
 * copying, spreading or serialising the session never reads it.
 */
export function desktopSession(): SessionInfo {
  const session = { csrf: desktopCsrf(), tokenHash: '', expiresAt: '', slid: false, desktop: true } as SessionInfo;
  Object.defineProperty(session, 'user', {
    enumerable: false,
    get(): never {
      throw new Error('The app window has no user: read it through signedInUser()');
    },
  });
  return session;
}

/** The user a session belongs to, or null for the app window's session, which has none. */
export function signedInUser(session: SessionInfo): SessionInfo['user'] | null {
  return session.desktop ? null : session.user;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * With the login off (D9, D45, R750, C5-07) every request is the anonymous session, so the request
 * itself must say it is meant for this app. A mutation carries an Origin that is the app's own: with
 * AIM_PUBLIC_URL unset the Origin's host:port equals the request's Host (same-origin), so a
 * cross-site form fails. A DNS-rebinding page is same-origin with its own (rebound) Host and so
 * passes: only AIM_PUBLIC_URL, which pins the Host and the Origin to one address, stops it (D45).
 * A request with no Host header is judged by its URL's host.
 */
function requireLoginOffOrigin(req: Request): void {
  const host = req.headers.get('host') ?? new URL(req.url).host;
  if (!hostAllowed(host)) throw new HttpError(403, 'Host not allowed');
  if (!SAFE_METHODS.has(req.method.toUpperCase()) && !originAllowed(req.headers.get('origin'), host)) {
    throw new HttpError(403, 'Origin not allowed');
  }
}

/**
 * The session of a request. It throws an HttpError: 401 without a valid session, or the login-off Host/Origin refusal (403).
 * A request with the desktop shell's secret is the window's session, with no user (the login-off session wins when both apply).
 * It slides the session's expiry (and the response then carries the refreshed cookie) unless `opts.slide` is false or the
 * request carries AUTOMATIC_HEADER: a stream connect and the web app's own timers must not (the owner's D60).
 * The lookup is synchronous (SQLite), so this is no promise: a route calls it plainly inside its async handler, where a throw is
 * a rejection `handle` turns into the answer.
 */
export function requireSession(req: Request, opts: { slide?: boolean } = {}): SessionInfo {
  let session: SessionInfo | null;
  if (authDisabled()) {
    requireLoginOffOrigin(req);
    session = anonymousSession();
  } else if (desktopRequest(req.headers)) {
    session = desktopSession();
  } else {
    const slide = opts.slide !== false && req.headers.get(AUTOMATIC_HEADER) !== '1';
    session = getSession(req, undefined, { slide });
  }
  if (!session) throw new HttpError(401, 'Unauthorized');
  resolved.set(req, session);
  return session;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * A mutating method must carry X-AIM-CSRF equal to the session's token (constant-time compare);
 * GET and HEAD are never checked. It runs under AIM_AUTH=off too (ruling R65): the anonymous
 * session's token is 'off', so callers send `X-AIM-CSRF: off`, which a cross-site form cannot.
 */
export function requireCsrf(req: Request, s: SessionInfo): void {
  if (!MUTATING.has(req.method.toUpperCase())) return;
  const given = Buffer.from(req.headers.get(CSRF_HEADER) ?? '');
  const expected = Buffer.from(s.csrf);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new HttpError(403, 'CSRF token mismatch');
  }
}

export function isSecureRequest(req: Request): boolean {
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return proto === 'https' || new URL(req.url).protocol === 'https:';
}

export function sessionCookie(token: string, expiresAt: string, secure: boolean): string {
  const base = `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Expires=${new Date(expiresAt).toUTCString()}`;
  return secure ? `${base}; Secure` : base;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function deleteSession(db: Db, tokenHash: string): Promise<void> {
  return promised(() => {
    db.delete(sessions).where(eq(sessions.token_hash, tokenHash)).run();
  });
}

export function deleteAllSessions(db: Db, userId: number): Promise<number> {
  return promised(() => db.delete(sessions).where(eq(sessions.user_id, userId)).run().changes);
}

/** Every session row, of every user: the app window's "Sign out all browsers" (the window has no row, so each one is a browser's). Returns how many were ended. */
export function deleteEverySession(db: Db): Promise<number> {
  return promised(() => db.delete(sessions).run().changes);
}

/** Creates the AIM_USERNAME user or overwrites its password hash; never deletes (sessions reference it). */
export async function ensureEnvUser(db: Db, env: Record<string, string | undefined>): Promise<void> {
  const username = env.AIM_USERNAME;
  const password = env.AIM_PASSWORD;
  if (!username || !password) return;
  if (!PasswordSchema.safeParse(password).success) {
    console.warn('AIM_PASSWORD is shorter than 8 characters; not creating or updating the AIM_USERNAME user');
    return;
  }
  const passwordHash = await hashPassword(password);
  const existing = db.select({ id: users.id }).from(users).where(eq(users.username, username)).get();
  if (existing) {
    db.update(users).set({ password_hash: passwordHash }).where(eq(users.id, existing.id)).run();
  } else {
    db.insert(users)
      .values({ username, password_hash: passwordHash, created_at: new Date().toISOString() })
      .run();
  }
}

/**
 * Whether `username` is the user ensureEnvUser resets at every start (it is AIM_USERNAME and
 * AIM_PASSWORD is set and long enough), so a password changed in the UI does not last.
 */
export function envUserResets(username: string, env: Record<string, string | undefined> = process.env): boolean {
  const password = env.AIM_PASSWORD;
  return username !== '' && env.AIM_USERNAME === username && !!password && PasswordSchema.safeParse(password).success;
}

/** The first user (the one browser sign-in made from the app window, design 6.4), or null while none exists. */
export function browserUser(db: Db): { id: number; username: string } | null {
  return db.select({ id: users.id, username: users.username }).from(users).orderBy(users.id).limit(1).get() ?? null;
}

/** The name of `browserUser`, or null while none exists. */
export function browserUsername(db: Db): string | null {
  return browserUser(db)?.username ?? null;
}

export function userCount(db: Db): Promise<number> {
  return promised(() => db.select({ n: count() }).from(users).get()?.n ?? 0);
}

/**
 * Whether the session behind `tokenHash` still exists and has not expired, without sliding it: the
 * event stream asks while it relays (C5-01). An expired row is deleted, as a lookup by token does.
 */
export function sessionStillValid(tokenHash: string, now: Date = new Date()): boolean {
  return liveSessionRow(getDb(), tokenHash, now) !== null;
}
