import { users } from '@aim/core/db';
import { HttpError } from '@aim/core/events';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  PasswordSchema,
  hashPassword,
  requireCsrf,
  requireSession,
  verifyPassword,
} from '../../../../server/auth.ts';
import { getDb } from '../../../../server/db.ts';
import { authDisabled } from '../../../../server/env.ts';
import { handle, readJson } from '../../../../server/http.ts';

export const runtime = 'nodejs';

const Body = z.object({ current: z.string(), new: z.string() });

export const POST = handle(async (req) => {
  const session = requireSession(req);
  requireCsrf(req, session);
  if (authDisabled()) throw new HttpError(400, 'Login is disabled');
  if (session.desktop) throw new HttpError(400, 'The app window has no user. Change the password from a browser.');
  const body = await readJson(req, Body);
  const db = getDb();
  const row = db.select().from(users).where(eq(users.id, session.user.id)).get();
  if (!row || !(await verifyPassword(row.password_hash, body.current))) {
    throw new HttpError(400, 'Current password is wrong');
  }
  if (!PasswordSchema.safeParse(body.new).success) {
    throw new HttpError(400, 'Password must be at least 8 characters');
  }
  db.update(users)
    .set({ password_hash: await hashPassword(body.new) })
    .where(eq(users.id, row.id))
    .run();
  return new Response(null, { status: 204 });
});
