import fs from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { and, desc as newest, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobLog, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType, MediaFile, Source, SourceFile, SourceSession, TransformerType } from '@aim/core/plugins';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import type { TestWorker } from '../test/harness.ts';
import { planRetry, requestRetry } from './retry.ts';
import { walkDir } from './sources/walk.ts';

/**
 * Identical dual-slot content is skipped (Decision 5, R545): a file whose xxh128 matches a file already imported from the
 * same camera body, in this job or an earlier one, is `skipped` / `duplicate` at every destination, never a `_1` copy.
 */

const OCT_23 = '2026:10:23 10:00:00';
// The serial goes in as XMP-aux:SerialNumber (the tag the tiny JPEG takes); exiftool hands an all-digit one back as a number.
const BODY_A = { Make: 'SONY', Model: 'ILCE-9M3', 'XMP-aux:SerialNumber': '3012345', DateTimeOriginal: OCT_23 };
const BODY_B = { Make: 'SONY', Model: 'ILCE-9M3', 'XMP-aux:SerialNumber': '3099999', DateTimeOriginal: OCT_23 };
/** A tag that tells the scenarios' files apart, so two scenarios never hold byte-identical files of one body. */
const desc = (d: string): { ImageDescription: string } => ({ ImageDescription: d });
const BODY_A_ID = '3012345';

interface Instance {
  id: string;
  type: string;
  name: string;
  order: number;
  config: Record<string, unknown>;
}

const folder = (id: string, root: string, order = 0, config: Record<string, unknown> = {}): Instance => ({ id, type: 'folder', name: id, order, config: { root, ...config } });

function configure(worker: TestWorker, exporters: Instance[], transforms: unknown[] = []): void {
  const doc = { version: 1, general: { auto_import: false }, exporters: exporters.map((e) => ({ enabled: true, ...e })), transforms, notifiers: [] };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

async function importCard(worker: TestWorker, volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

const filesOf = (worker: TestWorker, jobId: number) => worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
const rowOf = (worker: TestWorker, jobId: number, relpath: string) => filesOf(worker, jobId).find((f) => f.relpath === relpath)!;
const stateOf = (f: { status: string | null; reason: string | null }): string => (f.reason ? `${f.status}/${f.reason}` : String(f.status));

/** An import that finds nothing leaves no job (Task w10empty): the number it was given, and whether any row of it is left. */
async function importFindingNothing(worker: TestWorker, volumeId: string): Promise<{ id: number; rows: number }> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  const left = worker.db.select().from(jobs).where(eq(jobs.id, id)).all().length + filesOf(worker, id).length;
  return { id, rows: left };
}

async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();
}

/** An exporter that copies nothing and hashes nothing, as a remote or Immich one reports no xxh128. */
const nohash: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'nohash',
  displayName: 'nohash',
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (files: MediaFile[]) {
      for (const f of files) yield { file: f, status: 'done' as const, location: `remote/${path.posix.basename(f.relpath)}` };
    },
  }),
};

/** Joins the files of a group into one `merged` file on the first file's row (as an HDR merge does); with keep_original off the members are replaced. */
const joiner: TransformerType = {
  pluginKind: 'transformer',
  typeId: 'joiner',
  displayName: 'Joiner',
  config: z.object({}),
  groups: { by: 'folder', min_files: 2 },
  create: () => ({
    transform: async function* (files, ctx) {
      yield* files;
      await mkdir(ctx.workDir, { recursive: true });
      const out = path.join(ctx.workDir, 'joined.jpg');
      await writeFile(out, Buffer.concat(await Promise.all(files.map((x) => fs.promises.readFile(x.path)))));
      yield { path: out, relpath: files[0]!.relpath, variant: 'merged' } as MediaFile;
    },
  }),
};

const IMG = (dir: string, n = 1): string => `DCIM/${dir}/IMG_000${n}.JPG`;

interface CardFile {
  relpath: string;
  tags?: Record<string, string | number>;
  /** A byte-for-byte copy (mtime too) of this file, `<card>/<relpath>` under the same dir. */
  copyOf?: string;
}

/** Writes the files of the card `name` in order, so a copy follows the file it copies. */
async function writeCard(fakeDir: string, name: string, files: CardFile[]): Promise<void> {
  for (const f of files) {
    const target = path.join(fakeDir, name, ...f.relpath.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    if (f.copyOf === undefined) await writeTinyJpeg(target, f.tags);
    else await cp(path.join(fakeDir, ...f.copyOf.split('/')), target, { preserveTimestamps: true });
  }
}

const CARDS = [
  'dual',
  'sizes',
  'slot-a',
  'slot-b',
  'slot-c',
  'merged-a',
  'merged-b',
  'atdest-a',
  'atdest-b',
  'blank-a',
  'blank-b',
  'blank-pair',
  'model-a',
  'model-b',
  'tap-a',
  'tap-b',
  'known',
  'fail-a',
  'fail-b',
  'unreadable',
  'cancelled',
] as const;

describe('identical dual-slot content is skipped as a duplicate', () => {
  let worker: TestWorker;
  const root = (name: string): string => path.join(worker.configDir, name);

  beforeAll(async () => {
    worker = await startWorker({
      prepare: async (fakeDir) => {
        // One card holding both slots' folders: the mirrored shot is byte-identical, the other shot is its own.
        await writeCard(fakeDir, 'dual', [
          { relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('dual') } },
          { relpath: IMG('200A', 1), copyOf: `dual/${IMG('100A', 1)}` },
          { relpath: IMG('100A', 2), tags: { ...BODY_A, ...desc('dual'), DateTimeOriginal: '2026:10:23 10:00:02' } },
        ]);
        // Same size, different content, rendering to one path: both land, the second as _1 (Review Focus 2).
        await writeCard(fakeDir, 'sizes', [
          { relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('sz-a') } },
          { relpath: IMG('200A', 1), tags: { ...BODY_A, ...desc('sz-b') } },
        ]);
        // The two slots read as two cards, one after the other.
        await writeCard(fakeDir, 'slot-a', [{ relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('sl-a') } }]);
        await writeCard(fakeDir, 'slot-b', [{ relpath: IMG('100B', 1), copyOf: `slot-a/${IMG('100A', 1)}` }]);
        // Same body and size as slot-a's, other content.
        await writeCard(fakeDir, 'slot-c', [{ relpath: IMG('100C', 1), tags: { ...BODY_A, ...desc('sl-c') } }]);
        // Two cards holding one shot each, for the twins that never landed (C1-03).
        await writeCard(fakeDir, 'merged-a', [
          { relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('mrg1') } },
          { relpath: IMG('100A', 2), tags: { ...BODY_A, ...desc('mrg2'), DateTimeOriginal: '2026:10:23 10:00:01' } },
        ]);
        await writeCard(fakeDir, 'merged-b', [{ relpath: IMG('100B', 1), copyOf: `merged-a/${IMG('100A', 2)}` }]);
        await writeCard(fakeDir, 'atdest-a', [{ relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('atd') } }]);
        await writeCard(fakeDir, 'atdest-b', [{ relpath: IMG('100B', 1), copyOf: `atdest-a/${IMG('100A', 1)}` }]);
        // No EXIF at all: no body.
        await writeCard(fakeDir, 'blank-a', [{ relpath: IMG('100A', 1) }]);
        await writeCard(fakeDir, 'blank-b', [{ relpath: IMG('100B', 1) }]);
        await writeCard(fakeDir, 'blank-pair', [{ relpath: IMG('100A', 1) }, { relpath: IMG('200A', 1), copyOf: `blank-pair/${IMG('100A', 1)}` }]);
        // A make and model without a serial identify no body.
        await writeCard(fakeDir, 'model-a', [{ relpath: IMG('100A', 1), tags: { Make: 'SONY', Model: 'ILCE-7M4', DateTimeOriginal: OCT_23 } }]);
        await writeCard(fakeDir, 'model-b', [{ relpath: IMG('100B', 1), copyOf: `model-a/${IMG('100A', 1)}` }]);
        await writeCard(fakeDir, 'tap-a', [{ relpath: IMG('100A', 1), tags: { ...BODY_B, ...desc('tap') } }]);
        await writeCard(fakeDir, 'tap-b', [{ relpath: IMG('100B', 1), copyOf: `tap-a/${IMG('100A', 1)}` }]);
        // The first of the pair will fail at its destination; the other slot's card holds the same shot.
        await writeCard(fakeDir, 'fail-a', [
          { relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('fail') } },
          { relpath: IMG('200A', 1), copyOf: `fail-a/${IMG('100A', 1)}` },
        ]);
        await writeCard(fakeDir, 'fail-b', [{ relpath: IMG('100B', 1), copyOf: `fail-a/${IMG('100A', 1)}` }]);
        // A pair whose second file cannot be read for the comparison (158).
        await writeCard(fakeDir, 'unreadable', [
          { relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('unrd') } },
          { relpath: IMG('200A', 1), copyOf: `unreadable/${IMG('100A', 1)}` },
        ]);
        // Four identical files: the job is cancelled while the first two are being read (158).
        await writeCard(fakeDir, 'cancelled', [
          { relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('cncl') } },
          ...[2, 3, 4].map((n) => ({ relpath: IMG(`${n}00A`, 1), copyOf: `cancelled/${IMG('100A', 1)}` })),
        ]);
        await writeCard(fakeDir, 'known', [{ relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('knwn'), DateTimeOriginal: '2026:10:22 10:00:00' } }]);
      },
    });
    worker.plugins.register(nohash);
    worker.plugins.register(joiner);
    await worker.waitFor((s) => CARDS.every((n) => s.devices.some((d) => d.id === `fake-${n}` && d.state === 'waiting')), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  describe('a twin that never reached a destination is no twin (C1-03)', () => {
    it('treats the second slot’s copy of a shot whose first copy was a merge member as a file of its own: the index holds the member, but its bytes are in no destination', async () => {
      configure(worker, [folder('nas', root('merged-nas'))], [{ id: 'join', type: 'joiner', name: 'join', enabled: true, order: 0, keep_original: false, config: {} }]);
      const first = await importCard(worker, 'fake-merged-a');
      // A real merge: the second shot is replaced by the merged file on the first shot's row, indexed with its checksum.
      expect(stateOf(rowOf(worker, first.id, IMG('100A', 2)))).toBe('skipped/merged');
      configure(worker, [folder('nas', root('merged-nas'))]);
      const second = await importCard(worker, 'fake-merged-b');
      expect(stateOf(rowOf(worker, second.id, IMG('100B', 1)))).toBe('imported');
      // Its bytes are in the destination now, as a file of its own beside the merged one.
      expect(await tree(root('merged-nas'))).toHaveLength(2);
    });

    it('treats the second slot’s copy of a shot the first only found “at the destination” by size as a file of its own', async () => {
      // Another file of the shot's size is already at the shot's destination, and verify is off: the exporter takes it for the shot.
      const there = path.join(root('atdest-nas'), '2026', '2026-10-23', 'IMG_0001.JPG');
      await mkdir(path.dirname(there), { recursive: true });
      await writeFile(there, Buffer.alloc((await fs.promises.stat(path.join(worker.fakeDir, 'atdest-a', ...IMG('100A', 1).split('/')))).size, 0x41));
      configure(worker, [folder('nas', root('atdest-nas'), 0, { verify: 'off' })]);
      const first = await importCard(worker, 'fake-atdest-a');
      expect(stateOf(rowOf(worker, first.id, IMG('100A', 1)))).toBe('skipped/at_destination');
      const second = await importCard(worker, 'fake-atdest-b');
      // Not a duplicate of a file whose bytes never reached a destination: the exporter decides for it, here the same way.
      expect(stateOf(rowOf(worker, second.id, IMG('100B', 1)))).toBe('skipped/at_destination');
    });
  });

  describe('two slots in one job', () => {
    let job: JobRow;

    beforeAll(async () => {
      configure(worker, [folder('nas', root('dual-nas'), 0), folder('usb', root('dual-usb'), 1)]);
      job = await importCard(worker, 'fake-dual');
    });

    it('imports the first of the pair by relpath and skips the other as a duplicate, naming it', () => {
      expect(job.status).toBe('success');
      expect(stateOf(rowOf(worker, job.id, IMG('100A', 1)))).toBe('imported');
      const twin = rowOf(worker, job.id, IMG('200A', 1));
      expect(stateOf(twin)).toBe('skipped/duplicate');
      expect(twin.error).toBe(IMG('100A', 1));
      expect(twin.previous_job_id).toBeNull();
      expect(twin.checksum).toMatch(/^[0-9a-f]{32}$/);
    });

    it('copies it to no destination: one file in each, never a _1 copy', async () => {
      const expected = ['2026/2026-10-23/IMG_0001.JPG', '2026/2026-10-23/IMG_0002.JPG'];
      expect(await tree(root('dual-nas'))).toEqual(expected);
      expect(await tree(root('dual-usb'))).toEqual(expected);
    });

    it('gives the skipped file no export result, and counts it as skipped, not imported', () => {
      const twin = rowOf(worker, job.id, IMG('200A', 1));
      expect(worker.db.select().from(exportResults).where(eq(exportResults.file_rowid, twin.id)).all()).toEqual([]);
      expect(job).toMatchObject({ files_total: 3, files_done: 2, files_skipped: 1, files_failed: 0, files_partial: 0 });
    });

    it('moves no bytes for it: the job ends with every byte it planned', () => {
      const landed = filesOf(worker, job.id).filter((f) => f.status === 'imported');
      expect(job.bytes_done).toBe(landed.reduce((sum, f) => sum + (f.size ?? 0), 0));
      expect(job.bytes_total).toBe(job.bytes_done);
    });

    it('indexes both with the checksum and the body, so a later job finds either', () => {
      const rows = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-dual')).all();
      expect(rows).toHaveLength(3);
      for (const r of rows) {
        expect(r.body).toBe(BODY_A_ID);
        expect(r.checksum).toMatch(/^[0-9a-f]{32}$/);
      }
      const both = rows.filter((r) => r.relpath === IMG('100A', 1) || r.relpath === IMG('200A', 1));
      expect(new Set(both.map((r) => r.checksum)).size).toBe(1);
    });

    it('leaves the skipped file out of the per-instance index, as a file at every instance', () => {
      const twin = rowOf(worker, job.id, IMG('200A', 1));
      expect(
        worker.db.select().from(importedFileExporters).where(and(eq(importedFileExporters.volume_id, 'fake-dual'), eq(importedFileExporters.relpath, twin.relpath!))).all(),
      ).toEqual([]);
    });

    it('is not imported again by the next job: the card finds all three already imported and leaves no job', async () => {
      const again = await importFindingNothing(worker, 'fake-dual');
      expect(again.rows).toBe(0);
      expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-dual')).all()).toHaveLength(3);
    });
  });

  describe('different content of the same size', () => {
    it('lands both, the second as _1', async () => {
      configure(worker, [folder('nas', root('sizes-nas'))]);
      const job = await importCard(worker, 'fake-sizes');
      expect(job).toMatchObject({ status: 'success', files_done: 2, files_skipped: 0 });
      expect(await tree(root('sizes-nas'))).toEqual(['2026/2026-10-23/IMG_0001.JPG', '2026/2026-10-23/IMG_0001_1.JPG']);
    });
  });

  describe('a second job, from the other slot', () => {
    let first: JobRow;
    let second: JobRow;

    beforeAll(async () => {
      configure(worker, [folder('nas', root('slots-nas'))]);
      first = await importCard(worker, 'fake-slot-a');
      second = await importCard(worker, 'fake-slot-b');
    });

    it('skips the file as a duplicate of the earlier import, naming the file and the job', () => {
      expect(first).toMatchObject({ status: 'success', files_done: 1 });
      expect(second).toMatchObject({ status: 'success', files_done: 0, files_skipped: 1 });
      const row = rowOf(worker, second.id, IMG('100B', 1));
      expect(stateOf(row)).toBe('skipped/duplicate');
      expect(row.error).toBe(`${IMG('100A', 1)} (job ${first.id})`);
      expect(row.previous_job_id).toBe(first.id);
    });

    it('copies nothing the second time', async () => {
      expect(await tree(root('slots-nas'))).toEqual(['2026/2026-10-23/IMG_0001.JPG']);
    });

    it('keeps a file of the same body and size but other content', async () => {
      const job = await importCard(worker, 'fake-slot-c');
      expect(job).toMatchObject({ status: 'success', files_done: 1, files_skipped: 0 });
      expect(await tree(root('slots-nas'))).toEqual(['2026/2026-10-23/IMG_0001.JPG', '2026/2026-10-23/IMG_0001_1.JPG']);
    });
  });

  describe('files with no body', () => {
    it('are not matched across jobs', async () => {
      // Another root for the second job: the same file at one destination would be found there, which is another skip.
      configure(worker, [folder('nas', root('blank-nas-a'))]);
      const first = await importCard(worker, 'fake-blank-a');
      configure(worker, [folder('nas', root('blank-nas-b'))]);
      const second = await importCard(worker, 'fake-blank-b');
      expect([first.files_done, second.files_done, second.files_skipped]).toEqual([1, 1, 0]);
      expect(await tree(root('blank-nas-b'))).toHaveLength(1);
      expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-blank-a')).all()[0]).toMatchObject({ body: null });
    });

    it('are not matched across jobs by a make and model alone (R552)', async () => {
      configure(worker, [folder('nas', root('model-nas-a'))]);
      const first = await importCard(worker, 'fake-model-a');
      configure(worker, [folder('nas', root('model-nas-b'))]);
      const second = await importCard(worker, 'fake-model-b');
      expect([first.files_done, second.files_done, second.files_skipped]).toEqual([1, 1, 0]);
      expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-model-a')).all()[0]).toMatchObject({ body: null });
    });

    it('are matched inside one job, where one camera wrote them', async () => {
      configure(worker, [folder('nas', root('pair-nas'))]);
      const job = await importCard(worker, 'fake-blank-pair');
      expect(job).toMatchObject({ files_done: 1, files_skipped: 1 });
      expect(rowOf(worker, job.id, IMG('200A', 1))).toMatchObject({ status: 'skipped', reason: 'duplicate', error: IMG('100A', 1) });
    });
  });

  describe('an exporter that reports no checksum', () => {
    it('still lets a later job find the file: the finish reads it once for the index', async () => {
      configure(worker, [{ id: 'remote', type: 'nohash', name: 'remote', order: 0, config: {} }]);
      const first = await importCard(worker, 'fake-tap-a');
      expect(first).toMatchObject({ status: 'success', files_done: 1 });
      const row = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-tap-a')).all()[0]!;
      expect(row.checksum).toMatch(/^[0-9a-f]{32}$/);
      expect(rowOf(worker, first.id, IMG('100A', 1)).checksum).toBe(row.checksum);

      const second = await importCard(worker, 'fake-tap-b');
      expect(second).toMatchObject({ files_done: 0, files_skipped: 1 });
      expect(rowOf(worker, second.id, IMG('100B', 1))).toMatchObject({ reason: 'duplicate', previous_job_id: first.id });
    });
  });

  describe('when the file it is identical to does not land', () => {
    const blocked = (): string => path.join(root('fail-nas'), '2026', '2026-10-23', 'IMG_0001.JPG');
    let job: JobRow;

    beforeAll(async () => {
      // A different file holds the name, and the instance skips on collision: the first of the pair fails.
      await mkdir(path.dirname(blocked()), { recursive: true });
      await writeFile(blocked(), 'a different photo, same name');
      configure(worker, [folder('nas', root('fail-nas'), 0, { collision: 'skip' })]);
      job = await importCard(worker, 'fake-fail-a');
    });

    it('skips the copy in the job but leaves it out of the dedupe index, since its content landed nowhere', () => {
      expect(job).toMatchObject({ status: 'failed', files_done: 0, files_failed: 1, files_skipped: 1 });
      expect(stateOf(rowOf(worker, job.id, IMG('100A', 1)))).toBe('failed');
      expect(stateOf(rowOf(worker, job.id, IMG('200A', 1)))).toBe('skipped/duplicate');
      expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-fail-a')).all()).toEqual([]);
    });

    it('imports the shot from the other slot’s card instead of skipping it', async () => {
      configure(worker, [folder('nas', root('fail-nas-b'))]);
      const other = await importCard(worker, 'fake-fail-b');
      expect(other).toMatchObject({ status: 'success', files_done: 1, files_skipped: 0 });
      expect(await tree(root('fail-nas-b'))).toEqual(['2026/2026-10-23/IMG_0001.JPG']);
    });

    it('retries only the file that failed, never the skipped copy, and indexes the copy once the next import finds it', async () => {
      await rm(blocked());
      configure(worker, [folder('nas', root('fail-nas'), 0, { collision: 'skip' })]);
      expect(planRetry(worker.db, job.id).files.map((f) => f.relpath)).toEqual([IMG('100A', 1)]);
      const id = await requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, job.id);
      await worker.queue.drain();
      const retry = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
      expect(retry).toMatchObject({ status: 'success', files_done: 1 });
      expect(stateOf(rowOf(worker, job.id, IMG('200A', 1)))).toBe('skipped/duplicate');
      expect(await tree(root('fail-nas'))).toEqual(['2026/2026-10-23/IMG_0001.JPG']);
      // The next import of the card finds the copy new, and skips it as identical to a file an earlier job landed (the retry's, or the other card's).
      const next = await importCard(worker, 'fake-fail-a');
      expect(next).toMatchObject({ status: 'success', files_done: 0, files_skipped: 2 });
      const copy = rowOf(worker, next.id, IMG('200A', 1));
      expect(copy.reason).toBe('duplicate');
      expect(copy.error).toMatch(/^DCIM\/(100A|100B)\/IMG_0001\.JPG \(job \d+\)$/);
      expect(copy.previous_job_id).not.toBeNull();
    });
  });

  describe('the comparison of files it cannot read or is stopped in the middle of (158)', () => {
    /** Makes every read stream of a file whose path holds `part` fail with EIO, and calls `onRead` with the path first. */
    function failReads(part: string, onRead: (file: string) => void) {
      const open = fs.createReadStream;
      return vi.spyOn(fs, 'createReadStream').mockImplementation((file, options) => {
        if (!String(file).includes(part)) return open(file, options);
        onRead(String(file));
        return new Readable({
          read() {
            this.destroy(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }));
          },
        }) as fs.ReadStream;
      });
    }

    it('warns that it could not compare a file it cannot read, and skips neither it nor its twin', async () => {
      configure(worker, [folder('nas', root('unreadable-nas'), 0)]);
      const spy = failReads('200A', () => {});
      let job: JobRow;
      try {
        job = await importCard(worker, 'fake-unreadable');
      } finally {
        spy.mockRestore();
      }
      const lines = worker.db.select().from(jobLog).where(eq(jobLog.job_id, job.id)).all().map((l) => l.line ?? '');
      expect(lines.filter((l) => l.includes('Could not compare'))).toEqual([`Could not compare ${IMG('200A', 1)} with other files: EIO: i/o error, read`]);
      expect(filesOf(worker, job.id).map(stateOf)).not.toContain('skipped/duplicate');
      expect(stateOf(rowOf(worker, job.id, IMG('100A', 1)))).toBe('imported');
    });

    it('reads no further file once the job is cancelled, skips none as a duplicate and ends cancelled', async () => {
      configure(worker, [folder('nas', root('cancelled-nas'), 0)]);
      const reads: string[] = [];
      const spy = failReads('cancelled', (file) => {
        reads.push(file);
        const running = worker.db.select({ id: jobs.id }).from(jobs).orderBy(newest(jobs.id)).get()!;
        void worker.queue.cancel(running.id);
      });
      let job: JobRow;
      try {
        job = await importCard(worker, 'fake-cancelled');
      } finally {
        spy.mockRestore();
      }
      // Two reads run at once; the rest start after the cancel and are not read (the copy's own reads never began).
      expect(reads.length).toBeLessThanOrEqual(2);
      expect(job.status).toBe('cancelled');
      expect(filesOf(worker, job.id).map(stateOf)).not.toContain('skipped/duplicate');
    });
  });

  describe('a known file run for a new exporter', () => {
    it('is not its own duplicate', async () => {
      configure(worker, [folder('nas', root('known-nas'), 0)]);
      const first = await importCard(worker, 'fake-known');
      expect(first.files_done).toBe(1);
      configure(worker, [folder('nas', root('known-nas'), 0), folder('usb', root('known-usb'), 1)]);
      const second = await importCard(worker, 'fake-known');
      expect(stateOf(rowOf(worker, second.id, IMG('100A', 1)))).toBe('imported');
      expect(await tree(root('known-usb'))).toEqual(['2026/2026-10-22/IMG_0001.JPG']);
    });
  });
});

/** A camera that downloads (`materialize` copies into the work dir), listing a mirrored pair. */
class DownloadSource implements Source {
  kind = 'fake' as const;
  readonly downloads: string[] = [];
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async poll() {
    return [{ id: 'cam-dual', sourceKind: 'fake' as const, sourceInstance: 'fake', label: 'dual' }];
  }

  async open(): Promise<SourceSession> {
    const { dir, downloads } = this;
    return {
      volumeId: 'cam-dual',
      hasCameraFolders: async () => true,
      list: async function* () {
        for await (const f of walkDir(dir, { skipHidden: false })) yield f;
      },
      materialize: async (file: SourceFile, workDir: string) => {
        downloads.push(file.relpath);
        const local = path.join(workDir, ...file.relpath.split('/'));
        await mkdir(path.dirname(local), { recursive: true });
        await cp(path.join(dir, ...file.relpath.split('/')), local, { preserveTimestamps: true });
        return local;
      },
      close: async () => {},
    };
  }
}

/** A camera over USB listing both slots' copies of a shot under one path, as a PTP camera does (the store stays in the local path). */
class TwoSlotSource implements Source {
  kind = 'fake' as const;
  readonly downloads: string[] = [];
  private readonly slots: string[];

  constructor(slots: string[]) {
    this.slots = slots;
  }

  async poll() {
    return [{ id: 'cam-slots', sourceKind: 'fake' as const, sourceInstance: 'fake', label: 'slots' }];
  }

  async open(): Promise<SourceSession> {
    const { slots, downloads } = this;
    const taken = new Map<string, number>();
    return {
      volumeId: 'cam-slots',
      hasCameraFolders: async () => true,
      list: async function* () {
        for (const dir of slots) for await (const f of walkDir(dir, { skipHidden: false })) yield f;
      },
      materialize: async (file: SourceFile, workDir: string) => {
        downloads.push(file.relpath);
        // The nth download of a path is the nth slot's file, as the listing gave them.
        const slot = taken.get(file.relpath) ?? 0;
        taken.set(file.relpath, slot + 1);
        const local = path.join(workDir, `store${slot}`, ...file.relpath.split('/'));
        await mkdir(path.dirname(local), { recursive: true });
        await cp(path.join(slots[slot]!, ...file.relpath.split('/')), local, { preserveTimestamps: true });
        return local;
      },
      close: async () => {},
    };
  }
}

describe('a camera listing both slots under one path', () => {
  let worker: TestWorker;
  let cards: string;
  let cam: TwoSlotSource;

  beforeAll(async () => {
    cards = await mkdtemp(path.join(tmpdir(), 'aim-dup-slots-'));
    await writeCard(cards, 'slot1', [{ relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('same') } }]);
    await writeCard(cards, 'slot2', [{ relpath: IMG('100A', 1), copyOf: `slot1/${IMG('100A', 1)}` }]);
    cam = new TwoSlotSource([path.join(cards, 'slot1'), path.join(cards, 'slot2')]);
    worker = await startWorker({ sources: [declared(cam)] });
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'cam-slots' && d.state === 'waiting'), 15_000);
    configure(worker, [folder('nas', path.join(worker.configDir, 'nas'))]);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(cards, { recursive: true, force: true });
  });

  it('imports the shot once and skips the second slot’s copy as a duplicate of the file at the same path', async () => {
    const job = await importCard(worker, 'cam-slots');
    expect(cam.downloads).toEqual([IMG('100A', 1), IMG('100A', 1)]);
    expect(job).toMatchObject({ status: 'success', files_total: 2, files_done: 1, files_skipped: 1 });
    const rows = filesOf(worker, job.id);
    expect(rows.map((f) => stateOf(f)).sort()).toEqual(['imported', 'skipped/duplicate']);
    expect(rows.find((f) => f.reason === 'duplicate')).toMatchObject({ relpath: IMG('100A', 1), error: IMG('100A', 1) });
    expect(await tree(path.join(worker.configDir, 'nas'))).toEqual(['2026/2026-10-23/IMG_0001.JPG']);
    expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'cam-slots')).all()).toHaveLength(1);
  });
});

describe('a camera whose two slots hold one name and size with different content (171, R613)', () => {
  let worker: TestWorker;
  let cards: string;
  let cam: TwoSlotSource;

  beforeAll(async () => {
    cards = await mkdtemp(path.join(tmpdir(), 'aim-dup-twins-'));
    // Equal-length descriptions: the files have one size, and one mtime like a PTP listing's, and other bytes.
    await writeCard(cards, 'slot1', [{ relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('twin-1') } }]);
    await writeCard(cards, 'slot2', [{ relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('twin-2') } }]);
    const when = new Date('2026-10-23T10:00:00Z');
    for (const slot of ['slot1', 'slot2']) await utimes(path.join(cards, slot, ...IMG('100A', 1).split('/')), when, when);
    cam = new TwoSlotSource([path.join(cards, 'slot1'), path.join(cards, 'slot2')]);
    worker = await startWorker({ sources: [declared(cam)] });
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'cam-slots' && d.state === 'waiting'), 15_000);
    configure(worker, [folder('nas', path.join(worker.configDir, 'nas'))]);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(cards, { recursive: true, force: true });
  });

  it('does not dedupe the pair against each other: the duplicate check hashes them, finds them different, and both import', async () => {
    const job = await importCard(worker, 'cam-slots');
    expect(job).toMatchObject({ status: 'success', files_total: 2, files_done: 2, files_skipped: 0 });
    expect(filesOf(worker, job.id).map(stateOf)).toEqual(['imported', 'imported']);
    expect(await tree(path.join(worker.configDir, 'nas'))).toEqual(['2026/2026-10-23/IMG_0001.JPG', '2026/2026-10-23/IMG_0001_1.JPG']);
    // Their one name-and-size key is indexed once, and it counts both as imported from then on.
    expect(worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'cam-slots')).all()).toHaveLength(1);
    expect((await importFindingNothing(worker, 'cam-slots')).rows).toBe(0);
  });
});

describe('a camera that downloads', () => {
  let worker: TestWorker;
  let cards: string;
  let cam: DownloadSource;

  beforeAll(async () => {
    cards = await mkdtemp(path.join(tmpdir(), 'aim-dup-cam-'));
    const dir = path.join(cards, 'cam');
    await writeCard(cards, 'cam', [
      { relpath: IMG('100A', 1), tags: { ...BODY_A, ...desc('cam') } },
      { relpath: IMG('200A', 1), copyOf: `cam/${IMG('100A', 1)}` },
    ]);
    cam = new DownloadSource(dir);
    worker = await startWorker({ sources: [declared(cam)] });
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'cam-dual' && d.state === 'waiting'), 15_000);
    configure(worker, [folder('nas', path.join(worker.configDir, 'nas'))]);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(cards, { recursive: true, force: true });
  });

  it('hashes the pair from the work dir, asking the camera for each file once, and skips the mirrored one', async () => {
    const job = await importCard(worker, 'cam-dual');
    expect(cam.downloads).toEqual([IMG('100A', 1), IMG('200A', 1)]);
    expect(job).toMatchObject({ status: 'success', files_done: 1, files_skipped: 1 });
    expect(stateOf(rowOf(worker, job.id, IMG('200A', 1)))).toBe('skipped/duplicate');
    expect(await tree(path.join(worker.configDir, 'nas'))).toEqual(['2026/2026-10-23/IMG_0001.JPG']);
  });
});
