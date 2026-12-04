import { users } from '@aim/core/db';
import { HttpError } from '@aim/core/events';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  PasswordSchema,
  browserUser,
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
/** The window sends no old password (any `current` it sends is dropped): it holds the shell's secret, which only the app's own window has. */
const WindowBody = z.object({ new: z.string() });

/**
 * Changes a password. A browser's session changes its own user's and must give the current one. The app window (design 6.4, D104; D145)
 * is signed in with no user, by the shell's secret and CSRF token, which no browser holds (`requireSession` gives that session only for a request
 * that carries the secret and not the door's mark): it sets the browser sign-in user's password with no old one. The browser's sessions are not ended.
 */
export const POST = handle(async (req) => {
  const session = requireSession(req);
  requireCsrf(req, session);
  if (authDisabled()) throw new HttpError(400, 'Login is disabled');
  const db = getDb();
  if (session.desktop) {
    const body = await readJson(req, WindowBody);
    const target = browserUser(db);
    if (!target) throw new HttpError(400, 'No browser sign-in is set up yet');
    if (!PasswordSchema.safeParse(body.new).success) {
      throw new HttpError(400, 'Password must be at least 8 characters');
    }
    db.update(users)
      .set({ password_hash: await hashPassword(body.new) })
      .where(eq(users.id, target.id))
      .run();
    return new Response(null, { status: 204 });
  }
  const body = await readJson(req, Body);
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
