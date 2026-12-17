import { mkdir, readdir, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { importedFileExporters, importedFiles, jobFiles, jobLog, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { DirSession } from './sources/dir-session.ts';

/**
 * A card's history across a clock or time-zone change (design 6.5, Task 196): a file whose time moved by whole quarter-hours and
 * whose bytes are an imported file's is already imported, and the next plug reads nothing. Made-up times only: the files get their
 * times from `utimes`, never from a clock.
 */
const HOUR = 3_600_000;
const MIN = 60_000;
const T0 = Date.parse('2026-10-23T10:00:00.000Z');
const LINE = /files? recognised by content after a clock or time-zone change$/;

describe('a card file whose time moved after a clock or time-zone change', () => {
  let worker: TestWorker;
  const reads: string[] = [];
  const realMaterialize = DirSession.prototype.materialize;

  const cardFile = (card: string, name: string): string => path.join(worker.fakeDir, card, 'DCIM', '100', name);

  /** A card whose jpegs each carry `tag` (all of one size, other bytes) and the made-up time `T0`. */
  async function writeCard(card: string, files: Record<string, string>): Promise<void> {
    await mkdir(path.join(worker.fakeDir, card, 'DCIM', '100'), { recursive: true });
    for (const [name, tag] of Object.entries(files)) {
      await writeTinyJpeg(cardFile(card, name), { ImageDescription: tag, DateTimeOriginal: '2026:10:23 10:00:00' }, new Date(T0));
    }
  }

  const move = async (card: string, name: string, deltaMs: number): Promise<void> => {
    const when = new Date(T0 + deltaMs);
    await utimes(cardFile(card, name), when, when);
  };

  /** The import's job as its row ended (`undefined`: it found nothing and left no job), and the files it read. */
  async function importCard(card: string): Promise<{ id: number; job: JobRow; read: string[] }> {
    reads.length = 0;
    const id = await worker.queue.enqueue(`fake-${card}`, 'manual', {});
    await worker.queue.drain();
    return { id, job: worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!, read: [...reads] };
  }

  const lineCount = (job: JobRow): string[] =>
    worker.db.select().from(jobLog).where(eq(jobLog.job_id, job.id)).all().map((l) => l.line ?? '').filter((l) => LINE.test(l));
  const rowsOf = (job: JobRow) => worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all();
  const indexOf = (card: string) => worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, `fake-${card}`)).all();
  const nasFiles = async (card: string): Promise<string[]> => (await readdir(path.join(worker.configDir, `nas-${card}`), { recursive: true, withFileTypes: true }).catch(() => [])).filter((e) => e.isFile()).map((e) => e.name).sort();

  function configure(card: string): void {
    const doc = {
      version: 1,
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(worker.configDir, `nas-${card}`) } }],
      notifiers: [],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
  }

  const CARDS = ['shifty', 'reused', 'beyond', 'single'] as const;

  beforeAll(async () => {
    vi.spyOn(DirSession.prototype, 'materialize').mockImplementation(function (this: DirSession, f, ...rest) {
      reads.push(f.relpath);
      return (realMaterialize as (f: unknown, ...rest: unknown[]) => Promise<string>).call(this, f, ...rest);
    });
    worker = await startWorker({
      prepare: async (fakeDir) => {
        for (const card of CARDS) await mkdir(path.join(fakeDir, card, 'DCIM', '100'), { recursive: true });
      },
    });
    await worker.waitFor((s) => CARDS.every((n) => s.devices.some((d) => d.id === `fake-${n}`)), 15_000);
  }, 60_000);

  afterEach(() => {
    reads.length = 0;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await worker?.stop();
  });

  it('imports a card once, then knows it after +1 h, −8 h and +26 h, reads each file once to prove it, and writes the second index rows', { timeout: 60_000 }, async () => {
    configure('shifty');
    await writeCard('shifty', { 'IMG_0001.JPG': 'shot-one', 'IMG_0002.JPG': 'shot-two', 'IMG_0003.JPG': 'shot-six' });
    const first = await importCard('shifty');
    expect(first.job).toMatchObject({ status: 'success', files_done: 3 });
    const before = await nasFiles('shifty');
    expect(before).toHaveLength(3);

    await move('shifty', 'IMG_0001.JPG', HOUR);
    await move('shifty', 'IMG_0002.JPG', -8 * HOUR);
    await move('shifty', 'IMG_0003.JPG', 26 * HOUR);
    const second = await importCard('shifty');
    expect(second.job).toMatchObject({ status: 'success', files_done: 0, files_skipped: 3 });
    expect(rowsOf(second.job).map((r) => [r.relpath, r.status, r.reason, r.previous_job_id]).sort()).toEqual(
      ['IMG_0001.JPG', 'IMG_0002.JPG', 'IMG_0003.JPG'].map((n) => [`DCIM/100/${n}`, 'skipped', 'already_imported', first.job.id]),
    );
    expect(lineCount(second.job)).toEqual(['3 files recognised by content after a clock or time-zone change']);
    expect(second.read.toSorted()).toEqual(['DCIM/100/IMG_0001.JPG', 'DCIM/100/IMG_0002.JPG', 'DCIM/100/IMG_0003.JPG']);
    expect(await nasFiles('shifty')).toEqual(before);
    // Each file is remembered under both times, with the same job, checksum and instances.
    const index = indexOf('shifty');
    expect(index).toHaveLength(6);
    for (const name of ['IMG_0001.JPG', 'IMG_0002.JPG', 'IMG_0003.JPG']) {
      const rows = index.filter((r) => r.relpath === `DCIM/100/${name}`);
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((r) => r.checksum)).size).toBe(1);
      expect(rows.every((r) => r.job_id === first.job.id && r.checksum !== null)).toBe(true);
    }
    expect(worker.db.select().from(importedFileExporters).where(eq(importedFileExporters.volume_id, 'fake-shifty')).all()).toHaveLength(6);

    // The next plug is an exact-key hit for every file: nothing is read, and the check finds nothing, so it leaves no job.
    const third = await importCard('shifty');
    expect(third.read).toEqual([]);
    expect(third.job).toBeUndefined();
    expect(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, third.id)).all()).toEqual([]);
    expect(worker.db.select().from(jobLog).where(eq(jobLog.job_id, third.id)).all()).toEqual([]);
  });

  it('imports a re-used name again: the same path and size, a shifted time and other bytes', { timeout: 60_000 }, async () => {
    configure('reused');
    await writeCard('reused', { 'IMG_0001.JPG': 'old-bytes' });
    expect((await importCard('reused')).job).toMatchObject({ files_done: 1 });
    // The card was formatted and the camera wrote another picture under the same name: the same size, an hour later by the card's clock.
    await writeCard('reused', { 'IMG_0001.JPG': 'new-bytes' });
    await move('reused', 'IMG_0001.JPG', HOUR);
    const second = await importCard('reused');
    expect(second.job).toMatchObject({ status: 'success', files_done: 1, files_skipped: 0 });
    expect(lineCount(second.job)).toEqual([]);
    expect(second.read).toContain('DCIM/100/IMG_0001.JPG');
    expect(await nasFiles('reused')).toHaveLength(2);
  });

  it('runs a file whose time moved by 59 minutes or by 26 h 15 min through the import again, and reads it once to do it, not to find out', { timeout: 60_000 }, async () => {
    configure('beyond');
    await writeCard('beyond', { 'IMG_0001.JPG': 'near-one', 'IMG_0002.JPG': 'far-two' });
    expect((await importCard('beyond')).job).toMatchObject({ files_done: 2 });
    await move('beyond', 'IMG_0001.JPG', 59 * MIN);
    await move('beyond', 'IMG_0002.JPG', 26 * HOUR + 15 * MIN);
    const second = await importCard('beyond');
    // New files to the scan: the folder destination already holds their bytes, so each ends `skipped` at the destination, not `already imported`.
    expect(rowsOf(second.job).map((r) => r.reason)).toEqual(Array(2).fill('at_destination'));
    expect(lineCount(second.job)).toEqual([]);
    // Only the import itself read them (once each), not a scan looking for a proof.
    expect(second.read.toSorted()).toEqual(['DCIM/100/IMG_0001.JPG', 'DCIM/100/IMG_0002.JPG']);
  });

  it('says "1 file", not "1 files", when one file is recognised', { timeout: 60_000 }, async () => {
    configure('single');
    await writeCard('single', { 'IMG_0001.JPG': 'only-shot' });
    expect((await importCard('single')).job).toMatchObject({ status: 'success', files_done: 1 });
    await move('single', 'IMG_0001.JPG', HOUR);
    const again = await importCard('single');
    expect(again.job).toMatchObject({ status: 'success', files_done: 0, files_skipped: 1 });
    expect(lineCount(again.job)).toEqual(['1 file recognised by content after a clock or time-zone change']);
  });

  it('leaves the card as it found it: no file is written, renamed or touched by the scan', async () => {
    const file = cardFile('shifty', 'IMG_0001.JPG');
    const before = await stat(file);
    await importCard('shifty');
    const after = await stat(file);
    expect([after.mtimeMs, after.size]).toEqual([before.mtimeMs, before.size]);
  });
});
