import type { Metadata } from 'next';
import { connection } from 'next/server.js';
import { Dashboard } from '../../components/dashboard/Dashboard.tsx';
import { exporterRefs } from '../../lib/types.ts';
import { dashboardState } from '../../server/dashboard.ts';
import { getDb } from '../../server/db.ts';
import { timeZone } from '../../server/env.ts';
import { readStoredSettings, recentJobs } from '../../server/queries.ts';
import { requireSessionRSC } from '../../server/session-rsc.ts';

export const metadata: Metadata = { title: 'Dashboard' };

/**
 * Dashboard (`/`): live devices, the upload button and its panel, status strip and the last five
 * jobs. The panel reads the upload cards itself when it opens, and the uploader is the layout's, so
 * nothing more is passed here. Its h1 is for screen readers only: the top bar shows where you are,
 * and the status strip starts the page.
 */
export default async function DashboardPage() {
  await connection(); // never prerendered: reads SQLite and the worker
  await requireSessionRSC();
  const { state, serviceOk } = await dashboardState();
  const db = getDb();
  const settings = readStoredSettings(db);
  return (
    <>
      <h1 className="sr-only">Dashboard</h1>
      <Dashboard
        initial={state}
        serviceOk={serviceOk}
        recent={recentJobs(db, 5)}
        exporters={exporterRefs(settings)}
        autoImport={settings.general.auto_import}
        tz={timeZone()}
      />
    </>
  );
}
