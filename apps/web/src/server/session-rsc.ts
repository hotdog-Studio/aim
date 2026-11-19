import { cookies, headers } from 'next/headers.js';
import { redirect } from 'next/navigation.js';
import { SESSION_COOKIE, anonymousSession, desktopSession, getSessionByToken, userCount } from './auth.ts';
import type { SessionInfo } from './auth.ts';
import { bootstrap } from './bootstrap.ts';
import { getDb } from './db.ts';
import { desktopRequest } from './desktop.ts';
import { authDisabled, desktopSecretSet } from './env.ts';

/**
 * Whether this page request carries the desktop shell's secret (design 6.4, D104). The headers are read only while the
 * secret is configured, so with the variable unset nothing about a page request changes.
 */
export async function isWindowRequest(): Promise<boolean> {
  return desktopSecretSet() && desktopRequest(await headers());
}

export async function setupAvailable(): Promise<boolean> {
  await bootstrap();
  return (await userCount(getDb())) === 0;
}

/**
 * Session for a server component (the app window's, with no user, when the request carries the shell's secret);
 * redirects to /setup or /login when there is none.
 * Never slides the expiry: RSC cannot set the refreshed cookie, and a silent slide would block the API-side refresh.
 */
export async function requireSessionRSC(): Promise<SessionInfo> {
  await bootstrap();
  if (authDisabled()) return anonymousSession();
  if (await isWindowRequest()) return desktopSession();
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const session = token ? getSessionByToken(token, new Date(), { slide: false }) : null;
  if (session) return session;
  return redirect((await setupAvailable()) ? '/setup' : '/login');
}
