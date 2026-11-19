import { HttpError } from '@aim/core/events';
import { clearSessionCookie, deleteAllSessions, deleteSession, requireCsrf, requireSession } from '../../../../server/auth.ts';
import { getDb } from '../../../../server/db.ts';
import { handle } from '../../../../server/http.ts';

export const runtime = 'nodejs';

export const POST = handle(async (req) => {
  const cleared = { 'set-cookie': clearSessionCookie() };
  let session;
  try {
    session = requireSession(req);
  } catch (err) {
    // Logging out without a valid session is idempotent: nothing to delete, so no CSRF check.
    if (err instanceof HttpError && err.status === 401) return new Response(null, { status: 204, headers: cleared });
    throw err;
  }
  requireCsrf(req, session);
  // The app window has no user and no session row (design 6.4): there is nothing to end, and it sets no cookie.
  if (session.desktop) return new Response(null, { status: 204 });
  const db = getDb();
  if (new URL(req.url).searchParams.get('all') === '1') await deleteAllSessions(db, session.user.id);
  else await deleteSession(db, session.tokenHash);
  return new Response(null, { status: 204, headers: cleared });
});
