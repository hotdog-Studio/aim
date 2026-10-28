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
import { loginLimiter } from '../../../../server/rate-limit.ts';

export const runtime = 'nodejs';

const Body = z.object({
  username: z.string(),
  password: z.string(),
  remember: z.boolean().default(false),
});

// Verified against when the username is unknown, so both failures cost the same.
let dummyHash: Promise<string> | undefined;
const getDummyHash = (): Promise<string> => (dummyHash ??= hashPassword('aim-dummy-password'));

function tooMany(ip: string): Response {
  const ms = loginLimiter.retryAfterMs(ip);
  const retryAfterS = Math.ceil(ms / 1000);
  return json(
    { error: `Too many attempts. Try again in ${Math.ceil(ms / 60_000)} min`, retry_after_s: retryAfterS },
    { status: 429, headers: { 'retry-after': String(retryAfterS) } },
  );
}

export const POST = handle(async (req) => {
  const body = await readJson(req, Body);
  const ip = clientIp(req);
  if (loginLimiter.blocked(ip)) return tooMany(ip);

  await bootstrap();
  const db = getDb();
  const user = db.select().from(users).where(eq(users.username, body.username)).get();
  const ok = await verifyPassword(user?.password_hash ?? (await getDummyHash()), body.password);
  if (!user || !ok) {
    loginLimiter.fail(ip);
    if (loginLimiter.blocked(ip)) return tooMany(ip);
    return json({ error: 'Invalid username or password' }, { status: 401 });
  }

  loginLimiter.reset(ip);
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
