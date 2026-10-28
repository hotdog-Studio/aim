import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';

const BASIC_FILES = [
  '2026/2026-10-23/DSC00001.JPG',
  '2026/2026-10-23/DSC00002.JPG',
  '2026/2026-10-23/DSC00003.ARW',
  '2026/2026-10-23/DSC00003.JPG',
  '2026/2026-10-23/MOV00004.MP4',
];

/** Every file under `root`, as sorted POSIX paths relative to it. */
async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

describe('worker end to end on generated fixture cards', () => {
  let worker: TestWorker;
  let root: string;

  const jobsOf = (volumeId: string): JobRow[] =>
    worker.db.select().from(jobs).where(eq(jobs.volume_id, volumeId)).all();

  /** Waits until the card's `count`th job exists and has left the queued and running states. */
  async function finishedJob(volumeId: string, count: number): Promise<JobRow> {
    await vi.waitFor(
      () => {
        const status = jobsOf(volumeId)[count - 1]?.status;
        expect(status).toBeDefined();
        expect(['queued', 'running']).not.toContain(status);
      },
      { timeout: 15_000, interval: 50 },
    );
    return jobsOf(volumeId)[count - 1]!;
  }

  beforeAll(async () => {
    worker = await startWorker({ fixtureCards: ['basic'] });
    root = path.join(worker.configDir, 'nas');
    // Auto-import is on by default: configuring the exporter starts the waiting card (R33).
    const doc = {
      version: 1,
      general: { auto_import: true, poll_interval_s: 1 },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root } }],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('imports the basic card into the date layout', async () => {
    const job = await finishedJob('fake-basic', 1);
    expect(job).toMatchObject({ status: 'success', files_done: 5, files_skipped: 0 });
    expect(await tree(root)).toEqual(BASIC_FILES);
  });

  it('imports nothing when the same card is unplugged and plugged again', { timeout: 30_000 }, async () => {
    await rm(path.join(worker.fakeDir, 'basic'), { recursive: true, force: true });
    await worker.waitFor((s) => !s.devices.some((d) => d.id === 'fake-basic'), 15_000);
    await copyCard(fixtureCard('basic'), path.join(worker.fakeDir, 'basic'));

    const job = await finishedJob('fake-basic', 2);
    expect(job).toMatchObject({ status: 'success', files_done: 0, files_skipped: 5 });
    expect(await tree(root)).toEqual(BASIC_FILES);
  });

  it('keeps both files of a card with duplicate names', async () => {
    await copyCard(fixtureCard('dupes'), path.join(worker.fakeDir, 'dupes'));

    const job = await finishedJob('fake-dupes', 1);
    expect(job).toMatchObject({ status: 'success', files_done: 2, files_skipped: 0 });
    const dupes = (await tree(root)).filter((f) => f.includes('DSC_0001'));
    expect(dupes).toHaveLength(2);
    expect(dupes).toContain('2026/2026-10-23/DSC_0001.JPG');
    expect(dupes).toContain('2026/2026-10-23/DSC_0001_1.JPG');
  });
});
