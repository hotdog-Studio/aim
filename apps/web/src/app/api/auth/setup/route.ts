import { users } from '@aim/core/db';
import { HttpError } from '@aim/core/events';
import { count } from 'drizzle-orm';
import { z } from 'zod';
import {
  PasswordSchema,
  createSession,
  hashPassword,
  isSecureRequest,
  sessionCookie,
  userCount,
} from '../../../../server/auth.ts';
import { bootstrap } from '../../../../server/bootstrap.ts';
import { getDb } from '../../../../server/db.ts';
import { clientIp, handle, json, readJson } from '../../../../server/http.ts';

export const runtime = 'nodejs';

const Body = z.object({ username: z.string().trim().min(1), password: z.string(), confirm: z.string() });

export const POST = handle(async (req) => {
  await bootstrap();
  const db = getDb();
  if ((await userCount(db)) > 0) throw new HttpError(409, 'Setup is already complete');
  const body = await readJson(req, Body);
  if (body.confirm !== body.password) throw new HttpError(400, 'Passwords do not match');
  if (!PasswordSchema.safeParse(body.password).success) {
    throw new HttpError(400, 'Password must be at least 8 characters');
  }
  const passwordHash = await hashPassword(body.password);
  // No await between this re-check and the insert: synchronous SQLite makes the pair atomic in-process.
  if ((db.select({ n: count() }).from(users).get()?.n ?? 0) > 0) {
    throw new HttpError(409, 'Setup is already complete');
  }
  const created = db
    .insert(users)
    .values({ username: body.username, password_hash: passwordHash, created_at: new Date().toISOString() })
    .returning({ id: users.id })
    .get();
  const session = await createSession(db, created.id, {
    remember: false,
    ip: clientIp(req),
    userAgent: req.headers.get('user-agent') ?? undefined,
  });
  return json(
    { csrf: session.csrf },
    {
      status: 201,
      headers: { 'set-cookie': sessionCookie(session.token, session.expiresAt, isSecureRequest(req)) },
    },
  );
});
