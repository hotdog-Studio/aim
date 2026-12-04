import type { Metadata } from 'next';
import { connection } from 'next/server.js';
import { AccountSection } from '../../../components/settings/AccountSection.tsx';
import { SettingsPage } from '../../../components/settings/SettingsPage.tsx';
import { browserUsername, envUserResets, signedInUser } from '../../../server/auth.ts';
import { settingsHealth } from '../../../server/dashboard.ts';
import { getDb } from '../../../server/db.ts';
import { authDisabled, timeZone } from '../../../server/env.ts';
import { requireSessionRSC } from '../../../server/session-rsc.ts';
import { settingsForPage } from '../../../server/settings.ts';

export const metadata: Metadata = { title: 'Settings' };

/**
 * Settings (`/settings`). The client gets only the masked document (R68). Without the worker
 * nothing can be masked, so the page then offers the account section alone (R79). The worker's
 * health, read alongside, flags the notifiers whose last delivery failed (R117) and lists what it
 * repaired in the stored settings (SW-A-01); a worker that cannot answer it, or answers it
 * malformed, leaves them unflagged and the list empty.
 */
export default async function SettingsRoute() {
  await connection(); // never prerendered: reads SQLite and the worker
  const session = await requireSessionRSC();
  // The app window (design 6.4) has no user: its Account section reads the browser sign-in from the page's window context.
  const username = signedInUser(session)?.username ?? '';
  // In the window the account that matters is the browser sign-in's: a password set from the window is reset at the next start when the environment names it.
  const envUser = envUserResets(session.desktop ? (browserUsername(getDb()) ?? '') : username);
  const noLogin = authDisabled();
  const [initial, { deliveries, repairs, tools, toolsChecked, toolsError }] = await Promise.all([settingsForPage(getDb()), settingsHealth()]);
  if (initial === null) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="font-semibold">Settings</h1>
          <p className="text-amber-700 dark:text-amber-400">Worker unreachable: settings cannot be edited right now.</p>
        </div>
        <AccountSection username={username} envUser={envUser} authDisabled={noLogin} />
      </div>
    );
  }
  return (
    <SettingsPage
      initial={initial}
      username={username}
      envUser={envUser}
      authDisabled={noLogin}
      notifierHealth={deliveries}
      repairs={repairs}
      tools={tools}
      toolsChecked={toolsChecked}
      toolsError={toolsError}
      tz={timeZone()}
    />
  );
}
