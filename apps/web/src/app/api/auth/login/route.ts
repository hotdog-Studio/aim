import { users } from '@aim/core/db';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  createSession,
  hashPassword,
  isSecureRequest,
  sessionCookie,
  verifyPassword,
} from '../../../../server/auth.ts';
import { bootstrap } from '../../../../server/bootstrap.ts';
import { getDb } from '../../../../server/db.ts';
import { clientIp, handle, json, readJson } from '../../../../server/http.ts';
import { globalLoginLimiter, loginLimiter } from '../../../../server/rate-limit.ts';

export const runtime = 'nodejs';

const Body = z.object({
  username: z.string().trim(),
  password: z.string(),
  remember: z.boolean().default(false),
});

// Verified against when the username is unknown, so both failures cost the same.
let dummyHash: Promise<string> | undefined;
const getDummyHash = (): Promise<string> => (dummyHash ??= hashPassword('aim-dummy-password'));

const GLOBAL_KEY = '*';

const isBlocked = (ip: string): boolean => loginLimiter.blocked(ip) || globalLoginLimiter.blocked(GLOBAL_KEY);

function tooMany(ip: string): Response {
  const ms = Math.max(loginLimiter.retryAfterMs(ip), globalLoginLimiter.retryAfterMs(GLOBAL_KEY));
  const retryAfterS = Math.ceil(ms / 1000);
  return json(
    { error: `Too many attempts. Try again in ${Math.ceil(ms / 60_000)} min`, retry_after_s: retryAfterS },
    { status: 429, headers: { 'retry-after': String(retryAfterS) } },
  );
}

export const POST = handle(async (req) => {
  const body = await readJson(req, Body);
  const ip = clientIp(req);
  if (isBlocked(ip)) return tooMany(ip);
  // Charged before the verify, with no await between check and charge: a parallel burst cannot
  // pass the check again while its earlier guesses are still in argon2. A success takes it back.
  loginLimiter.fail(ip);
  globalLoginLimiter.fail(GLOBAL_KEY);

  await bootstrap();
  const db = getDb();
  const user = db.select().from(users).where(eq(users.username, body.username)).get();
  const ok = await verifyPassword(user?.password_hash ?? (await getDummyHash()), body.password);
  if (!user || !ok) {
    if (isBlocked(ip)) return tooMany(ip);
    return json({ error: 'Invalid username or password' }, { status: 401 });
  }

  loginLimiter.reset(ip);
  globalLoginLimiter.undo(GLOBAL_KEY);
  const session = await createSession(db, user.id, {
    remember: body.remember,
    ip,
    userAgent: req.headers.get('user-agent') ?? undefined,
  });
  return json(
    { csrf: session.csrf, username: user.username },
    { headers: { 'set-cookie': sessionCookie(session.token, session.expiresAt, isSecureRequest(req)) } },
  );
});
