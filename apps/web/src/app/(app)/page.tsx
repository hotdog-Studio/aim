import { connection } from 'next/server.js';
import { Dashboard } from '../../components/dashboard/Dashboard.tsx';
import { exporterRefs } from '../../lib/types.ts';
import { dashboardState } from '../../server/dashboard.ts';
import { getDb } from '../../server/db.ts';
import { timeZone } from '../../server/env.ts';
import { readStoredSettings, recentJobs } from '../../server/queries.ts';
import { requireSessionRSC } from '../../server/session-rsc.ts';

/** Dashboard (`/`): live devices, status strip and the last five jobs. */
export default async function DashboardPage() {
  await connection(); // never prerendered: reads SQLite and the worker
  await requireSessionRSC();
  const { state, serviceOk } = await dashboardState();
  const db = getDb();
  const settings = readStoredSettings(db);
  return (
    <Dashboard
      initial={state}
      serviceOk={serviceOk}
      recent={recentJobs(db, 5)}
      exporters={exporterRefs(settings)}
      autoImport={settings.general.auto_import}
      tz={timeZone()}
    />
  );
}
