// A drop folder whose after-import step deletes: a file re-sent with its time moved by a clock or zone change (design 6.5, Task 196)
// is recognised by its bytes as one already imported, and the step takes it only when its bytes are proven at the destination (D1).
import { copyFile, mkdir, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { importedFiles, jobLog } from '@aim/core/db';
import { dropVolumeId } from '@aim/core/drop';
import { fixtureCard, stageCard } from '../../../../test/helpers/cards.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { tree } from '../../test/helpers/tree.ts';

const SETTLE_MS = 5000;
const GENERAL = { auto_import: true, poll_interval_s: 1, drop_settle_s: SETTLE_MS / 1000, drop_rescan_s: 30 };
const REC001 = path.join(fixtureCard('nodcim'), 'REC001.MP4');
const HOUR = 3_600_000;
const LINE = /files? recognised by content after a clock or time-zone change$/;

describe('a re-sent drop file whose time moved by an hour (after_import delete)', () => {
  let worker: TestWorker;
  let dropDir: string;
  let skew = 0;

  async function walk(): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  const nasRoot = (): string => path.join(worker.configDir, 'nas');
  const linesOf = (jobId: number): string[] => worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((l) => l.line ?? '');

  beforeAll(async () => {
    worker = await startWorker({ dropDir: true, sources: [], dropNow: () => Date.now() + skew });
    dropDir = worker.dropDir!;
    worker.writeSettings({ version: 1, general: GENERAL, exporters: [{ id: 'nas', type: 'folder', name: 'nas', order: 0, enabled: true, config: { root: nasRoot() } }] });
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  /** Plugs a folder holding REC001.MP4, imports it with `after_import: delete` (the clip leaves the folder), and returns the volume id. */
  async function importedOnce(name: string): Promise<string> {
    const id = dropVolumeId(name);
    // The destination starts empty: an earlier scenario's copy there would make this import a file "found at the destination".
    await rm(nasRoot(), { recursive: true, force: true });
    const plug = await stageCard(fixtureCard('nodcim'), path.join(dropDir, name));
    await plug();
    await walk();
    expect((await worker.send('PATCH', `/volumes/${id}`, { rules: { after_import: 'delete' } })).status).toBe(200);
    skew += SETTLE_MS;
    await walk();
    expect(await worker.finishedJob(id, 1)).toMatchObject({ status: 'success', files_done: 1 });
    // An emptied folder goes with its last file (the step removes it), so the folder is read as missing or as holding no clip.
    expect(await tree(path.join(dropDir, name)).catch(() => [])).not.toContain('REC001.MP4');
    return id;
  }

  /** The clip sent again at `deltaMs` from the time it first had. */
  async function resend(name: string, deltaMs: number): Promise<void> {
    const file = path.join(dropDir, name, 'REC001.MP4');
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(REC001, file);
    const when = new Date(Math.round((await stat(REC001)).mtimeMs) + deltaMs);
    await utimes(file, when, when);
    skew += SETTLE_MS;
    await walk();
    skew += SETTLE_MS;
    await walk();
  }

  it('is recognised by its bytes, not imported twice, and leaves the folder because its bytes are at the destination', { timeout: 60_000 }, async () => {
    const id = await importedOnce('proven');
    const before = await tree(nasRoot());
    expect(before).toHaveLength(1);
    await resend('proven', HOUR);
    const second = await worker.finishedJob(id, 2);
    expect(second).toMatchObject({ status: 'success', files_done: 0 });
    expect(linesOf(second.id).filter((l) => LINE.test(l))).toEqual(['1 file recognised by content after a clock or time-zone change']);
    expect(await tree(nasRoot())).toEqual(before);
    expect(await tree(path.join(dropDir, 'proven')).catch(() => [])).not.toContain('REC001.MP4');
    expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, id)).all()).toHaveLength(2);
  });

  it('stays in the folder when its bytes are not at the destination any more: recognised, but nothing proves it landed', { timeout: 60_000 }, async () => {
    const id = await importedOnce('gone');
    await rm(nasRoot(), { recursive: true, force: true });
    await resend('gone', HOUR);
    const second = await worker.finishedJob(id, 2);
    expect(second).toMatchObject({ status: 'success', files_done: 0 });
    expect(await tree(path.join(dropDir, 'gone'))).toContain('REC001.MP4');
  });
});
