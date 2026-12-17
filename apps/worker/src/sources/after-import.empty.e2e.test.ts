// A drop folder's job whose only listed file was imported before and is sent again (Task w10empty): it finds nothing new, yet it stays,
// because the after-import step reads the job's rows to take the file out of the folder. A job removed at its finish would leave the file where it is.
import { copyFile, mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { count, eq } from 'drizzle-orm';
import { jobFiles, jobLog, jobs } from '@aim/core/db';
import { dropVolumeId } from '@aim/core/drop';
import { fixtureCard, stageCard } from '../../../../test/helpers/cards.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tree } from '../../test/helpers/tree.ts';

const SETTLE_MS = 5000;
const GENERAL = { auto_import: true, poll_interval_s: 1, drop_settle_s: SETTLE_MS / 1000, drop_rescan_s: 30 };
const REC001 = path.join(fixtureCard('nodcim'), 'REC001.MP4');

describe.each(['move', 'delete'] as const)('an already imported file sent again to a drop folder (after_import %s), with no newcomer beside it', (policy) => {
  let worker: TestWorker;
  let dropDir: string;
  let skew = 0;

  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
    dropDir = worker.dropDir!;
    worker.writeSettings({
      version: 1,
      general: GENERAL,
      exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root: path.join(worker.configDir, 'nas') } }],
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('keeps its job and still takes the file out of the folder', { timeout: 60_000 }, async () => {
    const id = dropVolumeId('again');
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, 'again'));
    await plug();
    // A note stays in the folder when the clip leaves it (an ignored file is never taken), so the folder is not removed and its fingerprint moves when the clip is sent again.
    await writeFile(path.join(dropDir, 'again', 'NOTES.txt'), 'notes');
    await walk();
    expect((await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: policy } })).status).toBe(200);
    skew += SETTLE_MS;
    await walk();
    const first = await worker.finishedJob(id, 1);
    expect(first).toMatchObject({ status: 'success', files_done: 1 });
    expect(await tree(path.join(dropDir, 'again'))).not.toContain('REC001.MP4');

    // The same clip, same bytes and time, comes again.
    const file = path.join(dropDir, 'again', 'REC001.MP4');
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(REC001, file);
    const when = new Date(Math.round((await stat(REC001)).mtimeMs));
    await utimes(file, when, when);
    // The folder reads as changed, then settles: each walk is a settle period later.
    for (let round = 0; round < 5; round++) {
      skew += SETTLE_MS;
      await walk();
    }

    const second = await worker.finishedJob(id, 2);
    expect(second).toMatchObject({ status: 'success', files_done: 0 });
    expect(second.id).toBeGreaterThan(first.id);
    expect(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, second.id)).all().map((r) => `${r.relpath}:${r.status}/${r.reason}`)).toEqual(['REC001.MP4:skipped/already_imported']);
    expect(worker.db.select().from(jobLog).where(eq(jobLog.job_id, second.id)).all().map((l) => l.line ?? '')).toContainEqual(expect.stringMatching(/moved|deleted/i));
    expect(await tree(path.join(dropDir, 'again')).catch(() => [])).not.toContain('REC001.MP4');
  });
});

describe('a failure of the after-import step for a job that found nothing and was removed', () => {
  let worker: TestWorker;
  let dropDir: string;
  let skew = 0;
  const workerLog: string[] = [];

  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew, log: (line) => workerLog.push(line) });
    dropDir = worker.dropDir!;
    worker.writeSettings({
      version: 1,
      general: GENERAL,
      exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root: path.join(worker.configDir, 'nas') } }],
    });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  it('goes to the worker log: the job is gone, so no row of the job log may name it', { timeout: 60_000 }, async () => {
    const id = dropVolumeId('gone');
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, 'gone'));
    await plug();
    await walk();
    expect((await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: 'move' } })).status).toBe(200);
    // The card is between jobs; a job of it ends the way a removed one does, with a step that fails on its settings.
    const device = worker.devices.get(id)!;
    device.jobId = 4242;
    vi.spyOn(worker.settings, 'droppedDestinations').mockImplementation(() => {
      throw new Error('the settings could not be read');
    });
    await worker.devices.jobFinished(id, 'success', undefined, { removed: true });
    expect(worker.db.select({ n: count() }).from(jobLog).where(eq(jobLog.job_id, 4242)).get()?.n).toBe(0);
    expect(workerLog.filter((l) => l.includes('Job 4242') && l.includes('After import failed: the settings could not be read'))).toHaveLength(1);
  });

  it('stays in the log of a job that was kept', { timeout: 60_000 }, async () => {
    const id = dropVolumeId('gone');
    const device = worker.devices.get(id)!;
    device.jobId = 4243;
    worker.db.insert(jobs).values({ id: 4243, volume_id: id, status: 'success' }).run();
    await worker.devices.jobFinished(id, 'success', undefined, {});
    expect(worker.db.select().from(jobLog).where(eq(jobLog.job_id, 4243)).all().map((l) => l.line)).toContainEqual(expect.stringContaining('After import failed: the settings could not be read'));
  });
});
