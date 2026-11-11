import type { Metadata } from 'next';
import { connection } from 'next/server.js';
import { AccountSection } from '../../../components/settings/AccountSection.tsx';
import { SettingsPage } from '../../../components/settings/SettingsPage.tsx';
import { envUserResets } from '../../../server/auth.ts';
import { notifierHealth, settingsRepairs } from '../../../server/dashboard.ts';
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
  const username = session.user.username;
  const envUser = envUserResets(username);
  const noLogin = authDisabled();
  const [initial, deliveries, repairs] = await Promise.all([settingsForPage(getDb()), notifierHealth(), settingsRepairs()]);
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
      tz={timeZone()}
    />
  );
}
