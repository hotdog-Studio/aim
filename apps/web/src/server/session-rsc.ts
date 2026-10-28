import { cookies } from 'next/headers.js';
import { redirect } from 'next/navigation.js';
import { SESSION_COOKIE, anonymousSession, getSessionByToken, userCount } from './auth.ts';
import type { SessionInfo } from './auth.ts';
import { bootstrap } from './bootstrap.ts';
import { getDb } from './db.ts';
import { authDisabled } from './env.ts';

export async function setupAvailable(): Promise<boolean> {
  await bootstrap();
  return (await userCount(getDb())) === 0;
}

/**
 * Session for a server component; redirects to /setup or /login when there is none.
 * Never slides the expiry: RSC cannot set the refreshed cookie, and a silent slide would block the API-side refresh.
 */
export async function requireSessionRSC(): Promise<SessionInfo> {
  await bootstrap();
  if (authDisabled()) return anonymousSession();
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const session = token ? await getSessionByToken(token, new Date(), { slide: false }) : null;
  if (session) return session;
  return redirect((await setupAvailable()) ? '/setup' : '/login');
}
