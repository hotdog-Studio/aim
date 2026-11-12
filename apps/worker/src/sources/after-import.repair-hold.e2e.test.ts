// While a settings repair has dropped a destination, a drop folder's After import moves and deletes nothing, and the job log says why in one
// line (the owner's D58). Each case runs the real pipeline: a drop folder, a job, the Folder exporter and the step, with the stored settings
// document written as the web would have saved it before the repair.
import { appendFile, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobLog } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { dropVolumeId } from '@aim/core/drop';
import { fixtureCard, stageCard } from '../../../../test/helpers/cards.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tree } from '../../test/helpers/tree.ts';

const SETTLE_MS = 5000;
const GENERAL = { auto_import: true, poll_interval_s: 1, drop_settle_s: SETTLE_MS / 1000, drop_rescan_s: 30 };
/** The line the job log gets while a dropped destination holds the step. */
const HOLD = 'dropped from the settings';

describe('After import holds while a settings repair has dropped a destination (D58)', () => {
  let worker: TestWorker;
  let dropDir: string;
  let nas: string;
  let skew = 0;
  let cards = 0;

  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  async function settle(): Promise<void> {
    skew += SETTLE_MS;
    await walk();
    skew += SETTLE_MS;
    await walk();
  }

  const nasFolder = () => ({ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: nas } });
  /** A destination the owner configured that the schema refuses (no type, no config): the lenient read drops it. */
  const brokenBackup = { id: 'backup', name: 'Backup NAS', order: 1, enabled: true };

  /** A card folder `name` holding `REC001.MP4`, under the rule `after_import: delete`, imported by its first job. */
  async function imported(name: string): Promise<{ job: JobRow; id: string }> {
    cards += 1;
    const id = dropVolumeId(name);
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name), async (dir) => {
      // Other bytes at the same time, so no card's clip is a duplicate of an earlier card's.
      const clip = path.join(dir, 'REC001.MP4');
      const { mtime } = await stat(clip);
      await appendFile(clip, Buffer.alloc(10 + cards, 0x41));
      await utimes(clip, mtime, mtime);
    });
    await plug();
    await walk();
    const patched = await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: 'delete' } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    await settle();
    return { id, job: await worker.finishedJob(id, 1) };
  }

  const lines = (jobId: number): string[] => worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => r.line ?? '');
  const left = async (name: string): Promise<string[]> => (await tree(dropDir)).filter((f) => f.startsWith(`${name}/`));

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
    dropDir = worker.dropDir!;
    nas = path.join(worker.configDir, 'nas');
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('keeps the files and says why in one line while the second destination is dropped; saving Settings lifts the hold for the next job', { timeout: 60_000 }, async () => {
    worker.writeSettings({ version: 1, general: GENERAL, exporters: [nasFolder(), brokenBackup] });
    expect(worker.settings.droppedDestinations()).toEqual(["'Backup NAS'"]);

    const held = await imported('held');
    expect(held.job).toMatchObject({ status: 'success', files_done: 1 });
    // The import itself is done at the destination that survived; the clip is still in the drop folder, not linked away or deleted.
    expect(await tree(nas)).toContain('2026/2026-10-23/REC001.MP4');
    expect(await left('held')).toContain('held/REC001.MP4');
    const hold = lines(held.job.id).filter((l) => l.includes(HOLD));
    expect(hold).toEqual(["After import: nothing was moved or deleted, because a destination was dropped from the settings ('Backup NAS'); save Settings again to lift this"]);
    // No other line of the step: it did not run.
    expect(lines(held.job.id).filter((l) => l.startsWith('After import: '))).toEqual(hold);

    // The owner saves Settings again: the document is whole, the repair is gone, the next job's step takes its files.
    worker.writeSettings({ version: 1, general: GENERAL, exporters: [nasFolder()] });
    expect(worker.settings.droppedDestinations()).toEqual([]);
    const free = await imported('free');
    expect(free.job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('free')).toEqual([]);
    expect(lines(free.job.id).some((l) => l.includes(HOLD))).toBe(false);
    // The first card's files were never touched by the later job.
    expect(await left('held')).toContain('held/REC001.MP4');
  });

  it('does not hold the step for a harmless repair: a dropped notifier, or a general field back at its default', { timeout: 60_000 }, async () => {
    worker.writeSettings({
      version: 1,
      general: { ...GENERAL, max_concurrent_jobs: 'many' },
      exporters: [nasFolder()],
      notifiers: [{ id: 'phone', name: 'Phone' }],
    });
    expect(worker.settings.repairs().length).toBeGreaterThanOrEqual(2);
    expect(worker.settings.droppedDestinations()).toEqual([]);

    const harmless = await imported('harmless');
    expect(harmless.job).toMatchObject({ status: 'success', files_done: 1 });
    expect(await left('harmless')).toEqual([]);
    expect(lines(harmless.job.id).some((l) => l.includes(HOLD))).toBe(false);
  });
});
