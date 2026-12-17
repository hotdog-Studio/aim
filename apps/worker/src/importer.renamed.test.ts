import { copyFile, mkdir, mkdtemp, rename, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { importedFiles, jobFiles, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { Source } from '@aim/core/plugins';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import { DirSession } from './sources/dir-session.ts';

/** A drop folder's rename rule (R345, R728): a file is a copy of an imported one by its name or its bytes, never by size and mtime alone. */
describe('a drop folder file with the size and mtime of an imported one', () => {
  const SHOT_AT = new Date('2026-10-23T14:30:01.000Z');
  let worker: TestWorker;
  let folders: string;
  let burst: string;
  let plain: string;

  const source: Source = {
    kind: 'drop',
    poll: async () =>
      ['burst', 'plain'].map((label) => ({ id: `drop-${label}`, sourceKind: 'drop' as const, sourceInstance: 'drop', label, model: 'Drop folder', fstype: 'drop', revision: '1:1:1' })),
    open: async (dev) => new DirSession(dev.id, path.join(folders, dev.label!), async () => {}, { kind: 'drop' }),
  };

  /** A tiny JPEG whose capture time is `second` past 14:30:00 and whose card mtime is the burst's one: the shots have one size, one mtime, other bytes. */
  async function shot(name: string, second: string): Promise<void> {
    const file = path.join(burst, name);
    await writeTinyJpeg(file, { DateTimeOriginal: `2026:10:23 14:30:${second}` });
    await utimes(file, SHOT_AT, SHOT_AT);
  }

  async function importBurst(volumeId = 'drop-burst'): Promise<JobRow> {
    const id = await worker.queue.enqueue(volumeId, 'manual', {});
    await worker.queue.drain();
    return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
  }

  const statusOf = (jobId: number): Record<string, string | null> =>
    Object.fromEntries(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all().map((f) => [f.relpath, f.status]));

  beforeAll(async () => {
    folders = await mkdtemp(path.join(tmpdir(), 'aim-drop-renamed-'));
    burst = path.join(folders, 'burst');
    await mkdir(burst);
    plain = path.join(folders, 'plain');
    await mkdir(plain);
    worker = await startWorker({ sources: [declared(source)] });
    await worker.waitFor((s) => ['drop-burst', 'drop-plain'].every((id) => s.devices.some((d) => d.id === id && d.state === 'waiting')), 15_000);
    const doc = {
      version: 1,
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(worker.configDir, 'nas') } }],
      notifiers: [],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(folders, { recursive: true, force: true });
  });

  it('imports the second shot of a burst that reaches the folder in a later job, and still skips that shot once renamed', { timeout: 20_000 }, async () => {
    await shot('DSC00001.JPG', '01');
    const first = await importBurst();
    expect(first).toMatchObject({ status: 'success', files_done: 1, files_skipped: 0 });

    await shot('DSC00002.JPG', '02');
    const [one, two] = await Promise.all([stat(path.join(burst, 'DSC00001.JPG')), stat(path.join(burst, 'DSC00002.JPG'))]);
    expect([two.size, two.mtimeMs]).toEqual([one.size, one.mtimeMs]);

    const second = await importBurst();
    expect(second).toMatchObject({ status: 'success', files_total: 1, files_done: 1, files_skipped: 1 });
    expect(statusOf(second.id)).toEqual({ 'DSC00002.JPG': 'imported' });

    // The second shot under another name: its bytes are the imported ones, so it is not imported again.
    await rename(path.join(burst, 'DSC00002.JPG'), path.join(burst, 'Second shot.JPG'));
    // Both shots are already imported: the check finds nothing, and a drop folder lists no skipped file, so no job is left.
    const thirdId = await worker.queue.enqueue('drop-burst', 'manual', {});
    await worker.queue.drain();
    expect(worker.db.select().from(jobs).where(eq(jobs.id, thirdId)).get()).toBeUndefined();
    expect(statusOf(thirdId)).toEqual({});
  });

  it('imports a renamed copy as new when the earlier import has no recorded checksum: it is matched by its name only', { timeout: 20_000 }, async () => {
    const original = path.join(plain, 'IMG_0001.JPG');
    await writeTinyJpeg(original, { DateTimeOriginal: '2026:10:23 15:00:01' });
    await utimes(original, SHOT_AT, SHOT_AT);
    expect(await importBurst('drop-plain')).toMatchObject({ status: 'success', files_done: 1 });
    // An import that no exporter hashed and whose camera body is unknown (an rclone or Immich copy) leaves no checksum.
    worker.db.update(importedFiles).set({ checksum: null }).where(eq(importedFiles.volume_id, 'drop-plain')).run();

    await copyFile(original, path.join(plain, 'IMG_0001 copy.JPG'));
    await utimes(path.join(plain, 'IMG_0001 copy.JPG'), SHOT_AT, SHOT_AT);
    const second = await importBurst('drop-plain');
    expect(second).toMatchObject({ status: 'success', files_total: 1, files_done: 1, files_skipped: 1 });
    expect(Object.fromEntries(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, second.id)).all().map((f) => [f.relpath, f.status]))).toEqual({ 'IMG_0001 copy.JPG': 'imported' });
  });
});
