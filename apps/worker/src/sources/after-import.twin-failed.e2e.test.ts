// R724 (Task 170): the after-import step takes a duplicate (a file skipped as identical to one imported from the same camera body)
// only when its twin's own bytes landed at every destination that keeps bytes. A duplicate whose twin failed stays in the drop folder.
// Each case runs the real pipeline: a drop folder, a job, the Folder exporter and the step.
import { copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobFiles, jobLog } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { dropVolumeId } from '@aim/core/drop';
import { stageCard } from '../../../../test/helpers/cards.ts';
import { writeTinyJpeg } from '../../../../test/helpers/media.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tree } from '../../test/helpers/tree.ts';

const SETTLE_MS = 5000;
const RESCAN_MS = 30_000;
const GENERAL = { auto_import: true, poll_interval_s: 1, drop_settle_s: SETTLE_MS / 1000, drop_rescan_s: RESCAN_MS / 1000 };
const BODY = { Make: 'SONY', Model: 'ILCE-9M3', 'XMP-aux:SerialNumber': '3012345', DateTimeOriginal: '2026:10:23 10:00:00' };
const SHOT_AT = new Date('2026-10-23T10:00:00.000Z');

describe('the step and a duplicate whose twin did not land (after_import delete, R724)', () => {
  let worker: TestWorker;
  let dropDir: string;
  let scratch: string;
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

  /**
   * A card folder holding one shot twice (`slot1/IMG_0001.JPG` and its byte-identical copy `slot2/IMG_0001.JPG`, the dual-slot case) and
   * another shot `other/IMG_0002.JPG`, under the rules `after_import: delete`; imported by its first job. The pair's description is
   * unique to the card, so no earlier card's shot is its twin.
   */
  async function imported(name: string): Promise<{ id: string; job: JobRow }> {
    cards += 1;
    const id = dropVolumeId(name);
    const src = path.join(scratch, name);
    await mkdir(path.join(src, 'slot1'), { recursive: true });
    await mkdir(path.join(src, 'slot2'), { recursive: true });
    await mkdir(path.join(src, 'other'), { recursive: true });
    await writeTinyJpeg(path.join(src, 'slot1', 'IMG_0001.JPG'), { ...BODY, ImageDescription: `pair ${cards}` });
    await copyFile(path.join(src, 'slot1', 'IMG_0001.JPG'), path.join(src, 'slot2', 'IMG_0001.JPG'));
    await writeTinyJpeg(path.join(src, 'other', 'IMG_0002.JPG'), { ...BODY, DateTimeOriginal: '2026:10:23 10:00:05', ImageDescription: `solo ${cards}` });
    for (const file of ['slot1/IMG_0001.JPG', 'slot2/IMG_0001.JPG', 'other/IMG_0002.JPG']) await utimes(path.join(src, ...file.split('/')), SHOT_AT, SHOT_AT); // NOSONAR S9382: three small files, one after another by design
    const plug = await stageCard(src, path.join(dropDir, name));
    await plug();
    await walk();
    const patched = await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: 'delete' } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    await settle();
    return { id, job: await worker.finishedJob(id, 1) };
  }

  const stateOf = (jobId: number): Record<string, string> =>
    Object.fromEntries(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all().map((r) => [r.relpath!, r.reason ? `${r.status}/${r.reason}` : String(r.status)]));
  const stepLine = (jobId: number): string | undefined =>
    worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => r.line ?? '').find((l) => l.startsWith('After import: '));
  const left = async (name: string): Promise<string[]> => (await tree(dropDir)).filter((f) => f.startsWith(`${name}/`));

  function configure(root: string): void {
    worker.writeSettings({
      version: 1,
      general: GENERAL,
      exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root, collision: 'skip' } }],
    });
  }

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'aim-twin-failed-'));
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
    dropDir = worker.dropDir!;
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(scratch, { recursive: true, force: true });
  });

  it('R724: leaves the duplicate in the drop folder when its twin failed at the destination, and takes the shot that landed', { timeout: 60_000 }, async () => {
    const nas = path.join(worker.configDir, 'nas-failed');
    // Another file holds the pair's name at the destination and the instance skips on collision: the twin fails.
    await mkdir(path.join(nas, '2026', '2026-10-23'), { recursive: true });
    await writeFile(path.join(nas, '2026', '2026-10-23', 'IMG_0001.JPG'), 'a different photo, same name');
    configure(nas);

    const { job } = await imported('twin-failed');

    expect(job).toMatchObject({ status: 'partial', files_done: 1, files_failed: 1, files_skipped: 1 });
    expect(stateOf(job.id)).toEqual({ 'other/IMG_0002.JPG': 'imported', 'slot1/IMG_0001.JPG': 'failed', 'slot2/IMG_0001.JPG': 'skipped/duplicate' });
    // The step ran (the solo shot is gone) and kept the failed twin and its duplicate.
    expect(await left('twin-failed')).toEqual(['twin-failed/slot1/IMG_0001.JPG', 'twin-failed/slot2/IMG_0001.JPG']);
    expect(stepLine(job.id)).toContain('kept (not at every destination)');
  });

  it('R724: takes the duplicate with its twin when the twin landed (the control: the same card without the blocker)', { timeout: 60_000 }, async () => {
    const nas = path.join(worker.configDir, 'nas-landed');
    configure(nas);

    const { job } = await imported('twin-landed');

    expect(job).toMatchObject({ status: 'success', files_done: 2, files_failed: 0, files_skipped: 1 });
    expect(stateOf(job.id)).toEqual({ 'other/IMG_0002.JPG': 'imported', 'slot1/IMG_0001.JPG': 'imported', 'slot2/IMG_0001.JPG': 'skipped/duplicate' });
    expect(await left('twin-landed')).toEqual([]);
    expect(await tree(nas)).toEqual(['2026/2026-10-23/IMG_0001.JPG', '2026/2026-10-23/IMG_0002.JPG']);
  });
});
