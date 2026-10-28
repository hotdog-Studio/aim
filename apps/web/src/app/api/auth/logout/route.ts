import { clearSessionCookie, deleteAllSessions, deleteSession, requireCsrf, requireSession } from '../../../../server/auth.ts';
import { getDb } from '../../../../server/db.ts';
import { handle } from '../../../../server/http.ts';

export const runtime = 'nodejs';

export const POST = handle(async (req) => {
  const session = await requireSession(req);
  requireCsrf(req, session);
  const db = getDb();
  if (new URL(req.url).searchParams.get('all') === '1') await deleteAllSessions(db, session.user.id);
  else await deleteSession(db, session.tokenHash);
  return new Response(null, { status: 204, headers: { 'set-cookie': clearSessionCookie() } });
});
