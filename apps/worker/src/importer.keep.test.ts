import { eq } from 'drizzle-orm';
import { jobFiles, jobs, notifications } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { newJobState } from './importer.ts';
import { finishPhase } from './importer/finish.ts';
import type { MountedCard } from './importer/state.ts';
import { CancelToken } from './jobs.ts';
import type { QueuedJob } from './jobs.ts';

/**
 * The finish of a job whose scan listed nothing new, run for real on a job row and its rows (Task w10empty): what removes it, and each
 * thing that keeps it. A kept job ends as any other job does, a removed one leaves no row.
 */
let worker: TestWorker;

beforeAll(async () => {
  worker = await startWorker({ fixtureCards: ['basic'], env: { AIM_AUTO_IMPORT: '0' } });
}, 60_000);

afterAll(async () => {
  await worker?.stop();
});

interface Setup {
  kind?: 'upload' | 'drop' | 'card';
  retryOf?: number;
  cancel?: boolean;
  fatal?: string;
  transformFailures?: number;
  scanNoted?: boolean;
  unmounted?: boolean;
  /** A notification the job already caused. */
  notified?: boolean;
  /** Rows of the job's inventory; the default is one file imported before. */
  rows?: Array<{ status: string; reason?: string }>;
}

/** Runs the real finish of a job that found nothing new, set up as `setup` says; returns its row, if any is left, and the queue's view of it. */
async function finishOf(setup: Setup): Promise<{ row: JobRow | undefined; job: QueuedJob }> {
  const { db } = worker;
  const row = db.insert(jobs).values({ volume_id: 'fake-basic', trigger: 'manual', status: 'running', started_at: new Date().toISOString(), retry_of: setup.retryOf }).returning().get();
  for (const [i, r] of (setup.rows ?? [{ status: 'skipped', reason: 'already_imported' }]).entries()) {
    db.insert(jobFiles).values({ job_id: row.id, relpath: `DCIM/F${i}.JPG`, size: 10 + i, mtime: 20 + i, status: r.status, reason: r.reason }).run();
  }
  if (setup.notified === true) db.insert(notifications).values({ ts: new Date().toISOString(), event: 'job.finished', level: 'info', title: 't', body: 'b', job_id: row.id }).run();
  const job: QueuedJob = { id: row.id, volumeId: 'fake-basic', trigger: 'manual', ...(setup.retryOf === undefined ? {} : { retryOf: setup.retryOf }) };
  const token = new CancelToken();
  if (setup.cancel === true) token.cancel('Cancelled');
  const st = newJobState({ db, bus: worker.bus, devices: worker.devices, settings: worker.settings, plugins: worker.plugins, queue: worker.queue, configDir: worker.configDir }, job, token);
  if (setup.unmounted !== true) st.card = { session: { kind: setup.kind ?? 'card' }, instances: [] } as unknown as MountedCard;
  if (setup.fatal !== undefined) st.fatal = setup.fatal;
  st.transformFailures = setup.transformFailures ?? 0;
  st.scanNoted = setup.scanNoted ?? false;
  await finishPhase(st);
  return { row: db.select().from(jobs).where(eq(jobs.id, row.id)).get(), job };
}

describe('the finish of a job that listed nothing new', () => {
  it('removes it when every file was imported before, and says so to the queue', async () => {
    const { row, job } = await finishOf({});
    expect(row).toBeUndefined();
    expect(job.removed).toBe(true);
  });

  it.each<[string, Setup]>([
    ['a cancel', { cancel: true }],
    ['an upload', { kind: 'upload' }],
    ['a retry', { retryOf: 1 }],
    ['a transform failure', { transformFailures: 1 }],
    ['a failed scan', { fatal: 'The card could not be read' }],
    ['a card that was never mounted', { unmounted: true }],
    ['a line the scan wrote that is worth keeping', { scanNoted: true }],
    ['an unreadable file', { rows: [{ status: 'failed', reason: 'read_error' }] }],
    ['a notification that names it', { notified: true }],
  ])('keeps it for %s', async (_name, setup) => {
    const { row, job } = await finishOf(setup);
    expect(row).toBeDefined();
    expect(['success', 'partial', 'failed', 'cancelled']).toContain(row?.status);
    expect(job.removed).not.toBe(true);
  });
});
