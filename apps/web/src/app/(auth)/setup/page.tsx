import type { Metadata } from 'next';
import { redirect } from 'next/navigation.js';
import { connection } from 'next/server.js';
import { LoginForm } from '../../../components/LoginForm.tsx';
import { SETUP_CLOSED_MESSAGE } from '../../../server/desktop.ts';
import { authDisabled, desktopSecretSet } from '../../../server/env.ts';
import { isWindowRequest, setupAvailable } from '../../../server/session-rsc.ts';

export const metadata: Metadata = { title: 'Create the first user' };

/**
 * Reachable only while no user exists; afterwards it disables itself. While the desktop shell's secret is configured
 * (design 6.4, D104) it is closed to a browser, which is told where the password is set, because any program on the
 * computer could otherwise claim it; the app's own window never sees it (its first user is made in Settings).
 */
export default async function SetupPage() {
  await connection(); // never prerendered: whether a user exists is a per-request read
  if (authDisabled() || (await isWindowRequest())) redirect('/');
  if (!(await setupAvailable())) redirect('/login');
  if (desktopSecretSet()) {
    return (
      <div className="space-y-3 rounded-sm border border-zinc-300 p-4 dark:border-zinc-700">
        <h1 className="font-semibold">Create the first user</h1>
        <p>{SETUP_CLOSED_MESSAGE}</p>
      </div>
    );
  }
  return <LoginForm mode="setup" />;
}
