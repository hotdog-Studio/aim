import { connection } from 'next/server.js';
import type { StateSnapshot } from '@aim/core/events';
import { Dashboard } from '../../components/dashboard/Dashboard.tsx';
import { emptyState } from '../../hooks/applyEvent.ts';
import { exporterRefs } from '../../lib/types.ts';
import { getDb } from '../../server/db.ts';
import { readStoredSettings, recentJobs } from '../../server/queries.ts';
import { requireSessionRSC } from '../../server/session-rsc.ts';
import { WorkerDownError, workerJson } from '../../server/worker-client.ts';

/** The worker's state for the first render; the empty state when it is down (the stream catches up). */
async function initialState(): Promise<{ state: StateSnapshot; serviceOk: boolean }> {
  try {
    return { state: await workerJson<StateSnapshot>('/state'), serviceOk: true };
  } catch (e) {
    if (e instanceof WorkerDownError) return { state: emptyState, serviceOk: false };
    throw e;
  }
}

/** Dashboard (`/`): live devices, status strip and the last five jobs. */
export default async function DashboardPage() {
  await connection(); // never prerendered: reads SQLite and the worker
  await requireSessionRSC();
  const { state, serviceOk } = await initialState();
  const db = getDb();
  const settings = readStoredSettings(db);
  return (
    <Dashboard
      initial={state}
      serviceOk={serviceOk}
      recent={recentJobs(db, 5)}
      exporters={exporterRefs(settings)}
      autoImport={settings.general.auto_import}
    />
  );
}
