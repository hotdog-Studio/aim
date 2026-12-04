import { HttpError } from '@aim/core/events';
import { clearSessionCookie, deleteAllSessions, deleteEverySession, deleteSession, requireCsrf, requireSession } from '../../../../server/auth.ts';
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
  const db = getDb();
  // The app window has no user and no session row (design 6.4): its own has nothing to end, and it sets no cookie. With `all=1` it ends every session row
  // there is, whoever it belongs to (a second user may exist, `AIM_USERNAME`); every row is a browser's, and the window's own stays. Only a request with the shell's secret is the window (`requireSession`).
  if (session.desktop) {
    if (new URL(req.url).searchParams.get('all') === '1') await deleteEverySession(db);
    return new Response(null, { status: 204 });
  }
  if (new URL(req.url).searchParams.get('all') === '1') await deleteAllSessions(db, session.user.id);
  else await deleteSession(db, session.tokenHash);
  return new Response(null, { status: 204, headers: cleared });
});
