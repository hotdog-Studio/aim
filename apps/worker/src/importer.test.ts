import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobLog, jobs, settings, sidecarCopies, volumes } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { JobView } from '@aim/core/events';
import { LAYOUT_PRESETS } from '@aim/core/layout';
import type { NotifyEvent } from '@aim/core/notifications';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type {
  ExportContext,
  ExporterType,
  FileResult,
  MediaFile,
  NotifyMessage,
  Source,
  SourceFile,
  SourceSession,
} from '@aim/core/plugins';
import { resolveSettings } from '@aim/core/rules';
import { uploadVolumeId } from '@aim/core/upload';
import type { ManifestFile, UploadCheck } from '@aim/core/upload';
import { z } from 'zod';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { writeTinyJpeg, writeTinyMp4, writeTinyWav } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import type { TestWorker } from '../test/harness.ts';
import { getExiftool } from './dates.ts';
import { NotFoundError } from './errors.ts';
import { SKIP_COLLISION_ERROR, folderExporter } from './exporters/folder.ts';
import type { FolderConfigSchema } from './exporters/folder.ts';
import { hashFile } from './hash.ts';
import { runImport } from './importer.ts';
import type { ImportDeps } from './importer.ts';
import { CancelToken, USER_CANCEL } from './jobs.ts';
import { planRetry } from './retry.ts';
import { DirSession } from './sources/dir-session.ts';
import { UploadSource } from './sources/upload.ts';
import { walkDir } from './sources/walk.ts';
import { classifyManifest } from './uploads/manifest.ts';

const DCIM = 'DCIM/100MSDCF';
const BASIC_MEDIA = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', 'MOV00004.MP4'];

interface Instance {
  id: string;
  type: string;
  name: string;
  order: number;
  config: Record<string, unknown>;
}

const folder = (id: string, root: string, order = 0, type = 'folder'): Instance => ({
  id,
  type,
  name: id.toUpperCase(),
  order,
  config: { root },
});

/** The `basic` card: four photos (one RAW), a clip, a GoPro proxy and an AppleDouble file. */
async function writeBasicCard(cardDir: string): Promise<void> {
  const dir = path.join(cardDir, ...DCIM.split('/'));
  await mkdir(dir, { recursive: true });
  await writeTinyJpeg(path.join(dir, 'DSC00001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01', Model: 'ILCE-7M4' });
  await writeTinyJpeg(path.join(dir, 'DSC00002.JPG'), { DateTimeOriginal: '2026:10:23 14:30:02' });
  await writeTinyJpeg(path.join(dir, 'DSC00003.JPG'), { DateTimeOriginal: '2026:10:23 14:30:03' });
  // A tagged JPEG under a RAW name: exiftool reads it by content.
  await writeTinyJpeg(path.join(dir, 'raw.jpg'), { DateTimeOriginal: '2026:10:23 14:30:04' });
  await rename(path.join(dir, 'raw.jpg'), path.join(dir, 'DSC00003.ARW'));
  await writeTinyMp4(path.join(dir, 'MOV00004.MP4'));
  await getExiftool().write(path.join(dir, 'MOV00004.MP4'), { CreateDate: '2026:10:23 10:30:00' }, {
    writeArgs: ['-overwrite_original'],
  });
  await writeFile(path.join(dir, 'GOPR0005.LRV'), 'proxy');
  await writeFile(path.join(dir, '._DSC00001.JPG'), 'appledouble');
}

/**
 * Jobs here are started by hand: with auto_import on, the reload would start every waiting card
 * (R33), so it is off unless `general` turns it on.
 */
async function configure(
  worker: TestWorker,
  exporters: Instance[],
  general: Record<string, unknown> = {},
  notifiers: Array<Record<string, unknown>> = [],
): Promise<void> {
  const doc = {
    version: 1,
    general: { auto_import: false, ...general },
    exporters: exporters.map((e) => ({ enabled: true, ...e })),
    notifiers,
  };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

/** Waits until every named card is connected and idle (no exporters yet, so they wait). */
async function cardsReady(worker: TestWorker, names: string[]): Promise<void> {
  await worker.waitFor(
    (s) => names.every((n) => s.devices.some((d) => d.id === `fake-${n}` && d.state === 'waiting')),
    15_000,
  );
}

async function importCard(worker: TestWorker, volumeId: string, exporters?: string[]): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', exporters ? { exporters } : {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

const filesOf = (worker: TestWorker, jobId: number) =>
  worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
const resultsOf = (worker: TestWorker, jobId: number) =>
  worker.db.select().from(exportResults).where(eq(exportResults.job_id, jobId)).all();
const dedupeOf = (worker: TestWorker, volumeId: string) =>
  worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, volumeId)).all();
/** The per-instance records of a card (GC7): `<exporter> <basename>` with the job, sorted. */
const recordsOf = (worker: TestWorker, volumeId: string) =>
  worker.db
    .select()
    .from(importedFileExporters)
    .where(eq(importedFileExporters.volume_id, volumeId))
    .all()
    .map((r) => ({ record: `${r.exporter_id} ${path.posix.basename(r.relpath)}`, job: r.job_id }))
    .sort((a, b) => a.record.localeCompare(b.record));
const logOf = (worker: TestWorker, jobId: number) =>
  worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => `${r.level}: ${r.line}`);

/** "Forget this card": its dedupe rows go, the per-instance ones too (as Forget history does); the copies stay. */
function forget(worker: TestWorker, volumeId: string): void {
  worker.db.delete(importedFiles).where(eq(importedFiles.volume_id, volumeId)).run();
  worker.db.delete(importedFileExporters).where(eq(importedFileExporters.volume_id, volumeId)).run();
}

function statusOf(worker: TestWorker, jobId: number): Record<string, string> {
  return Object.fromEntries(filesOf(worker, jobId).map((f) => [path.posix.basename(f.relpath!), f.status!]));
}

/** Every file under `root`, as sorted POSIX paths relative to it. */
async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

/** The folder exporter, with `after` awaited between each result and the next file. */
function tapped(
  typeId: string,
  after: (r: FileResult, ctx: ExportContext) => Promise<void>,
): ExporterType<typeof FolderConfigSchema> {
  return {
    ...folderExporter,
    typeId,
    create: (id, config) => {
      const inner = folderExporter.create(id, config);
      return {
        ...inner,
        export: async function* (files, ctx) {
          for await (const r of inner.export(files, ctx)) {
            yield r;
            await after(r, ctx);
          }
        },
      };
    },
  };
}

/** Two dated JPEGs, DSC00001 and DSC00002, under DCIM. */
async function writeTwoJpegs(cardDir: string): Promise<void> {
  const dir = path.join(cardDir, ...DCIM.split('/'));
  await mkdir(dir, { recursive: true });
  await writeTinyJpeg(path.join(dir, 'DSC00001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
  await writeTinyJpeg(path.join(dir, 'DSC00002.JPG'), { DateTimeOriginal: '2026:10:23 14:30:02' });
}

// Each case imports a card through the worker (the per-instance index cases import it two or three times): file copies and child processes.
describe('runImport through the worker', { timeout: 20_000 }, () => {
  const CARDS = ['basic', 'multi', 'broken', 'cancel', 'removed', 'release', 'replug', 'offset', 'noexif', 'hooks', 'landed', 'sidecar', 'clash', 'secret', 'notify', 'late', 'added', 'override', 'rerun', 'pair-sidecar'];
  let worker: TestWorker;

  /** Polls the cards until `done` holds, rather than waiting for the worker's own poll. */
  const tickUntil = async (done: () => boolean): Promise<void> => {
    while (!done()) {
      await worker.devices.tick();
      await delay(20);
    }
  };

  beforeAll(async () => {
    worker = await startWorker({
      fixtureCards: ['pair-sidecar'],
      prepare: async (fakeDir) => {
        await writeTwoJpegs(path.join(fakeDir, 'clash'));
        await writeTwoJpegs(path.join(fakeDir, 'secret'));
        await writeTwoJpegs(path.join(fakeDir, 'notify'));
        await writeTwoJpegs(path.join(fakeDir, 'late'));
        await writeBasicCard(path.join(fakeDir, 'basic'));
        for (const name of ['multi', 'broken', 'cancel', 'removed', 'release', 'replug', 'hooks', 'landed', 'added', 'override', 'rerun']) {
          await cp(path.join(fakeDir, 'basic'), path.join(fakeDir, name), { recursive: true, preserveTimestamps: true });
        }
        await mkdir(path.join(fakeDir, 'offset', ...DCIM.split('/')), { recursive: true });
        await writeTinyJpeg(path.join(fakeDir, 'offset', DCIM, 'DSC00001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:12' });
        const sidecarDir = path.join(fakeDir, 'sidecar', ...DCIM.split('/'));
        await mkdir(sidecarDir, { recursive: true });
        await writeTinyJpeg(path.join(sidecarDir, 'raw.jpg'), { DateTimeOriginal: '2026:10:23 14:30:04' });
        await rename(path.join(sidecarDir, 'raw.jpg'), path.join(sidecarDir, 'DSC00003.ARW'));
        await writeFile(path.join(sidecarDir, 'DSC00003.xmp'), '<x:xmpmeta/>');
        await mkdir(path.join(fakeDir, 'noexif', ...DCIM.split('/')), { recursive: true });
        await writeTinyJpeg(path.join(fakeDir, 'noexif', DCIM, 'DSC00001.JPG'), undefined, new Date(0));
      },
    });
    await cardsReady(worker, CARDS);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  describe('the basic card', { timeout: 20_000 }, () => {
    let first: JobRow;

    it('imports every media file: inventory, export results, dedupe index and counters', async () => {
      const root = path.join(worker.configDir, 'nas');
      await configure(worker, [folder('nas', root)]);
      first = await importCard(worker, 'fake-basic');

      expect(first).toMatchObject({
        status: 'success',
        phase: 'finishing',
        trigger: 'manual',
        files_total: 5,
        files_done: 5,
        files_skipped: 0,
        files_failed: 0,
        files_partial: 0,
        files_ignored: 2,
        photos: 4,
        videos: 1,
        date_min: '2026-10-23T10:30:00',
        date_max: '2026-10-23T14:30:04',
        message: null,
        exporters: JSON.stringify(['nas']),
      });
      expect(first.bytes_total).toBeGreaterThan(0);
      expect(first.bytes_done).toBe(first.bytes_total);
      expect(first.started_at).toBeTruthy();
      expect(first.finished_at).toBeTruthy();
      const snapshot = JSON.parse(first.settings_snapshot!) as { exporters: Array<{ id: string }> };
      expect(snapshot.exporters.map((e) => e.id)).toEqual(['nas']);

      const rows = filesOf(worker, first.id);
      expect(rows).toHaveLength(7);
      expect(statusOf(worker, first.id)).toEqual({
        'DSC00001.JPG': 'imported',
        'DSC00002.JPG': 'imported',
        'DSC00003.ARW': 'imported',
        'DSC00003.JPG': 'imported',
        'MOV00004.MP4': 'imported',
        'GOPR0005.LRV': 'ignored',
        '._DSC00001.JPG': 'ignored',
      });
      const byName = new Map(rows.map((r) => [path.posix.basename(r.relpath!), r]));
      // A file under a camera folder that is neither media nor a sidecar is a support file (R482).
      expect(byName.get('GOPR0005.LRV')?.reason).toBe('support');
      expect(byName.get('._DSC00001.JPG')?.reason).toBe('hidden');
      expect(byName.get('DSC00001.JPG')).toMatchObject({ taken_at: '2026-10-23T14:30:01', camera: 'ILCE-7M4' });
      expect(byName.get('DSC00001.JPG')?.checksum).toMatch(/^[0-9a-f]{32}$/);

      const results = resultsOf(worker, first.id);
      expect(results).toHaveLength(5);
      expect(results.every((r) => r.status === 'done' && r.exporter_id === 'nas' && r.verified === 1)).toBe(true);
      expect(dedupeOf(worker, 'fake-basic')).toHaveLength(5);
      expect(dedupeOf(worker, 'fake-basic').every((r) => r.job_id === first.id)).toBe(true);
      expect(await tree(root)).toEqual(BASIC_MEDIA.map((f) => `2026/2026-10-23/${f}`));
      expect(logOf(worker, first.id).length).toBeGreaterThan(0);

      const state = await worker.waitFor((s) => s.devices.find((d) => d.id === 'fake-basic')?.state === 'done');
      expect(state.jobs).toEqual([]);
      expect(state.queue).toEqual([]);
    });

    it('skips every file on a second run as already imported', async () => {
      const second = await importCard(worker, 'fake-basic');
      expect(second).toMatchObject({ status: 'success', files_total: 0, files_done: 0, files_skipped: 5, files_ignored: 2 });
      expect(second).toMatchObject({ photos: 4, videos: 1 });
      const skipped = filesOf(worker, second.id).filter((f) => f.status === 'skipped');
      expect(skipped).toHaveLength(5);
      expect(skipped.every((f) => f.reason === 'already_imported' && f.previous_job_id === first.id)).toBe(true);
      expect(resultsOf(worker, second.id)).toEqual([]);
      expect(dedupeOf(worker, 'fake-basic')).toHaveLength(5);
    });

    it('records files already at the destination as skipped at_destination and indexes them again (R25)', async () => {
      forget(worker, 'fake-basic');
      const third = await importCard(worker, 'fake-basic');

      expect(third).toMatchObject({ status: 'success', files_total: 5, files_done: 0, files_skipped: 5, files_partial: 0 });
      const skipped = filesOf(worker, third.id).filter((f) => f.status === 'skipped');
      expect(skipped).toHaveLength(5);
      expect(skipped.every((f) => f.reason === 'at_destination' && f.previous_job_id === null)).toBe(true);
      const results = resultsOf(worker, third.id);
      expect(results).toHaveLength(5);
      expect(results.every((r) => r.status === 'skipped' && r.location?.includes('2026-10-23'))).toBe(true);
      const index = dedupeOf(worker, 'fake-basic');
      expect(index).toHaveLength(5);
      expect(index.every((r) => r.job_id === third.id)).toBe(true);
    });
  });

  it('records a validate() failure of a second instance per file: partial files, partial job', async () => {
    const notADir = path.join(worker.configDir, 'not-a-dir');
    await writeFile(notADir, 'a regular file where the root should be');
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas-multi')), folder('backup', notADir, 1)]);
    const job = await importCard(worker, 'fake-multi');

    expect(job).toMatchObject({ status: 'partial', files_total: 5, files_done: 0, files_partial: 5, files_failed: 0 });
    const results = resultsOf(worker, job.id);
    expect(results.filter((r) => r.exporter_id === 'nas').map((r) => r.status)).toEqual(Array(5).fill('done'));
    const backup = results.filter((r) => r.exporter_id === 'backup');
    expect(backup).toHaveLength(5);
    expect(backup.every((r) => r.status === 'failed' && r.error?.includes('Root is not a directory'))).toBe(true);
    expect(filesOf(worker, job.id).filter((f) => f.status === 'partial')).toHaveLength(5);
    expect(dedupeOf(worker, 'fake-multi')).toEqual([]);
    expect(logOf(worker, job.id).some((l) => l.startsWith('error:') && l.includes('BACKUP'))).toBe(true);
  });

  it('records every broken instance per file and still runs the others (Review Focus 4)', async () => {
    const simple = (typeId: string, impl: Partial<ReturnType<ExporterType['create']>>): ExporterType => ({
      pluginKind: 'exporter',
      typeId,
      displayName: typeId,
      config: z.object({}),
      create: () => ({ validate: async () => [], export: async function* () {}, ...impl }),
    });
    worker.plugins.register(
      simple('grumpy', {
        validate: async () => {
          throw new Error('validate exploded');
        },
      }),
    );
    worker.plugins.register(
      simple('flaky', {
        export: async function* (files: MediaFile[]) {
          yield { file: files[0], status: 'done' as const, location: 'remote-1' };
          throw new Error('connection reset');
        },
      }),
    );
    worker.plugins.register(simple('silent', {}));
    // Reads the NAS copy, not the card: its read error must not turn the file into a card read error.
    worker.plugins.register(
      simple('misread', {
        export: async function* (files: MediaFile[]) {
          for (const file of files) yield { file, status: 'failed' as const, error: `read error: EIO on ${file.path}` };
        },
      }),
    );
    const broken = (id: string, type: string, order: number, config: Record<string, unknown> = {}): Instance => ({
      id,
      type,
      name: id,
      order,
      config,
    });
    await configure(worker, [
      folder('nas', path.join(worker.configDir, 'nas-broken')),
      broken('ghost', 'nope', 1),
      broken('strict', 'folder', 2, { root: path.join(worker.configDir, 'strict'), collision: 'sideways' }),
      broken('grumpy', 'grumpy', 3),
      broken('flaky', 'flaky', 4),
      broken('silent', 'silent', 5),
      broken('misread', 'misread', 6),
    ]);
    const job = await importCard(worker, 'fake-broken');

    expect(job).toMatchObject({ status: 'partial', files_partial: 5, files_done: 0 });
    const results = resultsOf(worker, job.id);
    const errorsOf = (id: string) => results.filter((r) => r.exporter_id === id).map((r) => r.error);
    expect(results.filter((r) => r.exporter_id === 'nas' && r.status === 'done')).toHaveLength(5);
    expect(errorsOf('ghost')).toEqual(Array(5).fill('Unknown exporter type "nope"'));
    expect(errorsOf('strict').every((e) => e?.startsWith('Invalid settings: collision'))).toBe(true);
    expect(errorsOf('grumpy')).toEqual(Array(5).fill('validate exploded'));
    expect(errorsOf('flaky')).toEqual([null, ...Array(4).fill('Exporter error: connection reset')]);
    expect(errorsOf('silent')).toEqual(Array(5).fill('No result from exporter'));
    expect(errorsOf('misread').every((e) => e?.startsWith('read error: EIO on ') && e.includes('nas-broken'))).toBe(true);
    expect(filesOf(worker, job.id).filter((f) => f.reason === 'read_error')).toEqual([]);
    const log = logOf(worker, job.id);
    for (const text of ['Unknown exporter type "nope"', 'Invalid settings', 'validate exploded', 'connection reset']) {
      expect(log.some((l) => l.startsWith('error:') && l.includes(text)), text).toBe(true);
    }
    expect(filesOf(worker, job.id).find((f) => f.status === 'partial')?.error).toContain('ghost: Unknown exporter type');
  });

  it('keeps a file another instance already has partial when a later instance cannot read it', async () => {
    // An uploader (no local copy) takes every file; it removes one from the card after sending it.
    worker.plugins.register({
      pluginKind: 'exporter',
      typeId: 'uploader',
      displayName: 'Uploader',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        export: async function* (files: MediaFile[]) {
          for (const file of files) {
            yield { file, status: 'done' as const, location: `asset-${file.fileRowId}` };
            if (file.relpath.endsWith('DSC00002.JPG')) await rm(file.path);
          }
        },
      }),
    });
    await configure(worker, [
      { id: 'cloud', type: 'uploader', name: 'Cloud', order: 0, config: {} },
      folder('nas', path.join(worker.configDir, 'nas-landed'), 1),
    ]);
    const job = await importCard(worker, 'fake-landed');

    expect(job).toMatchObject({ status: 'partial', files_done: 4, files_partial: 1, files_failed: 0 });
    const row = filesOf(worker, job.id).find((f) => f.relpath?.endsWith('DSC00002.JPG'));
    expect(row).toMatchObject({ status: 'partial', reason: null });
    expect(row?.error).toMatch(/^nas: read error: /);
    expect(dedupeOf(worker, 'fake-landed').map((r) => path.posix.basename(r.relpath))).not.toContain('DSC00002.JPG');
    expect(dedupeOf(worker, 'fake-landed')).toHaveLength(4);
  });

  it('inventories a sidecar as such and copies it only when the instance asks (R26)', async () => {
    const off = path.join(worker.configDir, 'nas-sidecar-off');
    await configure(worker, [folder('nas', off)]);
    const first = await importCard(worker, 'fake-sidecar');
    expect(first.status).toBe('success');
    const xmp = filesOf(worker, first.id).find((f) => f.relpath?.endsWith('.xmp'));
    expect(xmp).toMatchObject({ status: 'ignored', reason: 'sidecar' });
    expect(await tree(off)).toEqual(['2026/2026-10-23/DSC00003.ARW']);

    forget(worker, 'fake-sidecar');
    const on = path.join(worker.configDir, 'nas-sidecar-on');
    await configure(worker, [{ ...folder('nas', on), config: { root: on, sidecars: true } }]);
    const second = await importCard(worker, 'fake-sidecar');
    expect(second.status).toBe('success');
    expect(filesOf(worker, second.id).find((f) => f.relpath?.endsWith('.xmp'))).toMatchObject({ reason: 'sidecar' });
    expect(await tree(on)).toEqual(['2026/2026-10-23/DSC00003.ARW', '2026/2026-10-23/DSC00003.xmp']);
  });

  it('a later instance copies the sidecar the first instance left behind (DO5)', async () => {
    const nas = path.join(worker.configDir, 'nas-pair');
    const backup = path.join(worker.configDir, 'backup-pair');
    await configure(worker, [
      { ...folder('nas', nas, 0), config: { root: nas, sidecars: false } },
      { ...folder('backup', backup, 1), config: { root: backup, sidecars: true } },
    ]);
    const job = await importCard(worker, 'fake-pair-sidecar');

    expect(job.status).toBe('success');
    // `backup` reads nas's copy of DSC.ARW, which has no sidecar beside it: the card's is copied.
    expect(await tree(nas)).toEqual(['2026/2026-10-23/DSC.ARW', '2026/2026-10-23/DSC.JPG']);
    expect(await tree(backup)).toEqual(['2026/2026-10-23/DSC.ARW', '2026/2026-10-23/DSC.JPG', '2026/2026-10-23/DSC.xmp']);
    expect(logOf(worker, job.id).filter((line) => line.includes('Sidecar'))).toEqual([]);
  });

  it('leaves a file whose name holds a different file under collision skip failed, unindexed and retryable (R39)', async () => {
    const root = path.join(worker.configDir, 'nas-clash');
    const taken = path.join(root, '2026', '2026-10-23', 'DSC00001.JPG');
    await mkdir(path.dirname(taken), { recursive: true });
    await writeFile(taken, 'a different photo, same name');
    await configure(worker, [{ ...folder('nas', root), config: { root, collision: 'skip' } }]);
    const job = await importCard(worker, 'fake-clash');

    expect(job).toMatchObject({ status: 'partial', files_total: 2, files_done: 1, files_failed: 1, files_skipped: 0 });
    const row = filesOf(worker, job.id).find((f) => f.relpath?.endsWith('DSC00001.JPG'));
    expect(row).toMatchObject({ status: 'failed', reason: null, error: `nas: ${SKIP_COLLISION_ERROR}` });
    expect(resultsOf(worker, job.id).find((r) => r.file_rowid === row?.id)).toMatchObject({
      status: 'failed',
      location: null,
      error: SKIP_COLLISION_ERROR,
    });
    expect(dedupeOf(worker, 'fake-clash').map((r) => path.posix.basename(r.relpath))).toEqual(['DSC00002.JPG']);
    expect(await readFile(taken, 'utf8')).toBe('a different photo, same name');
    expect(planRetry(worker.db, job.id).files.map((f) => path.posix.basename(f.relpath))).toEqual(['DSC00001.JPG']);
  });

  it('masks a secret config field in the settings snapshot (R8)', async () => {
    worker.plugins.register({
      pluginKind: 'exporter',
      typeId: 'vault',
      displayName: 'Vault',
      config: z.object({ host: z.string(), token: z.string().meta({ secret: true }) }),
      create: () => ({
        validate: async () => [],
        export: async function* (files: MediaFile[]) {
          for (const file of files) yield { file, status: 'done' as const, location: `vault:${file.relpath}` };
        },
      }),
    });
    const token = 'tok-supersecret-7f3a';
    await configure(worker, [{ id: 'vault', type: 'vault', name: 'Vault', order: 0, config: { host: 'vault.local', token } }]);
    const job = await importCard(worker, 'fake-secret');

    expect(job.status).toBe('success');
    expect(job.settings_snapshot).not.toContain('supersecret');
    const snapshot = JSON.parse(job.settings_snapshot!) as { exporters: Array<{ id: string; config: unknown }> };
    expect(snapshot.exporters).toEqual([
      expect.objectContaining({ id: 'vault', config: { host: 'vault.local', token: '••••7f3a' } }),
    ]);
  });

  it('runs only the instances a job names', async () => {
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas-only')), folder('usb', path.join(worker.configDir, 'usb'), 1)]);
    const job = await importCard(worker, 'fake-offset', ['usb', 'gone']);
    expect(job.exporters).toBe(JSON.stringify(['usb']));
    expect(new Set(resultsOf(worker, job.id).map((r) => r.exporter_id))).toEqual(new Set(['usb']));
    expect(logOf(worker, job.id)).toContain('warn: Exporter "gone" is not enabled; ignored');
    // No reset: the clock-offset case below imports this card again through `nas`, which has no record of it (GC7).
    expect(recordsOf(worker, 'fake-offset')).toEqual([{ record: 'usb DSC00001.JPG', job: job.id }]);
  });

  describe('the per-instance index (GC7)', () => {
    const roots = (card: string) => ({
      nas: path.join(worker.configDir, `nas-${card}`),
      backup: path.join(worker.configDir, `backup-${card}`),
    });
    const copied = BASIC_MEDIA.map((f) => `2026/2026-10-23/${f}`);
    const exportersOf = (jobId: number) => [...new Set(resultsOf(worker, jobId).map((r) => r.exporter_id))];

    it('a second exporter added after an import receives the files on the next insert', async () => {
      const { nas, backup } = roots('added');
      await configure(worker, [folder('nas', nas)]);
      const first = await importCard(worker, 'fake-added');
      expect(first).toMatchObject({ status: 'success', files_done: 5 });
      expect(recordsOf(worker, 'fake-added').map((r) => r.job)).toEqual(Array(5).fill(first.id));

      await configure(worker, [folder('nas', nas), folder('backup', backup, 1)]);
      const second = await importCard(worker, 'fake-added');
      expect(second).toMatchObject({ status: 'success', files_total: 5, files_done: 5, files_skipped: 0, files_ignored: 2 });
      expect(resultsOf(worker, second.id)).toHaveLength(5);
      expect(exportersOf(second.id)).toEqual(['backup']);
      expect(await tree(backup)).toEqual(copied);
      expect(await tree(nas)).toEqual(copied);
      expect(logOf(worker, second.id)).toContain(
        'info: Scanned 7 files: 0 new, 5 for new exporters, 0 already imported, 2 ignored, 0 unreadable',
      );
      expect(recordsOf(worker, 'fake-added').filter((r) => r.record.startsWith('backup '))).toHaveLength(5);

      const third = await importCard(worker, 'fake-added');
      expect(third).toMatchObject({ status: 'success', files_total: 0, files_skipped: 5 });
      const skipped = filesOf(worker, third.id).filter((f) => f.status === 'skipped');
      expect(skipped.every((f) => f.reason === 'already_imported' && f.previous_job_id === second.id)).toBe(true);
    });

    it('an override that names one exporter does not count the files as imported for the rest', async () => {
      const { nas, backup } = roots('override');
      await configure(worker, [folder('nas', nas), folder('backup', backup, 1)]);
      const override = await importCard(worker, 'fake-override', ['nas']);
      expect(override).toMatchObject({ status: 'success', files_done: 5, exporters: JSON.stringify(['nas']) });

      const next = await importCard(worker, 'fake-override');
      expect(next).toMatchObject({ status: 'success', files_total: 5, files_done: 5, exporters: JSON.stringify(['nas', 'backup']) });
      expect(resultsOf(worker, next.id)).toHaveLength(5);
      expect(exportersOf(next.id)).toEqual(['backup']);
      // The instance that already had the files is not run again: no `_1` copies.
      expect(await tree(nas)).toEqual(copied);
      expect(await tree(backup)).toEqual(copied);
    });

    it('a card read error on a file re-run for a new exporter leaves it failed and retryable, not read_error (R22)', async () => {
      // `backup` cannot read DSC00002.JPG from the card; `nas` landed it in the first job, which is why it runs for `backup` alone.
      worker.plugins.register({
        pluginKind: 'exporter',
        typeId: 'unreadable',
        displayName: 'Unreadable',
        config: z.object({}),
        create: () => ({
          validate: async () => [],
          export: async function* (files: MediaFile[]) {
            for (const file of files) {
              yield file.relpath.endsWith('DSC00002.JPG')
                ? { file, status: 'failed' as const, error: `${READ_ERROR_PREFIX}EIO on ${file.path}` }
                : { file, status: 'done' as const, location: `kept-${file.fileRowId}` };
            }
          },
        }),
      });
      const { nas } = roots('rerun');
      await configure(worker, [folder('nas', nas)]);
      expect(await importCard(worker, 'fake-rerun')).toMatchObject({ status: 'success', files_done: 5 });

      await configure(worker, [folder('nas', nas), { id: 'backup', type: 'unreadable', name: 'Backup', order: 1, config: {} }]);
      const rerun = await importCard(worker, 'fake-rerun');
      expect(exportersOf(rerun.id)).toEqual(['backup']);
      const row = filesOf(worker, rerun.id).find((f) => f.relpath?.endsWith('DSC00002.JPG'));
      expect(row).toMatchObject({ status: 'failed', reason: null });
      expect(row?.error?.startsWith(`backup: ${READ_ERROR_PREFIX}EIO on `)).toBe(true);
      expect(planRetry(worker.db, rerun.id).files.map((f) => [path.posix.basename(f.relpath), f.instances])).toEqual([
        ['DSC00002.JPG', ['backup']],
      ]);
    });
  });

  it('cancelled after the first result: that file imported and indexed, the rest cancelled', async () => {
    let indexedBeforeFinish = -1;
    worker.plugins.register(
      tapped('tap-cancel', (_r, ctx) => {
        // R23: the dedupe row is written as the file completes, not when the job finishes.
        indexedBeforeFinish = dedupeOf(worker, 'fake-cancel').length;
        return worker.queue.cancel(ctx.jobId);
      }),
    );
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas-cancel'), 0, 'tap-cancel')]);
    const job = await importCard(worker, 'fake-cancel');

    expect(indexedBeforeFinish).toBe(1);
    expect(job).toMatchObject({ status: 'cancelled', message: 'Cancelled', files_done: 1 });
    expect(resultsOf(worker, job.id)).toHaveLength(1);
    const statuses = Object.values(statusOf(worker, job.id));
    expect(statuses.filter((s) => s === 'imported')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'cancelled')).toHaveLength(4);
    expect(dedupeOf(worker, 'fake-cancel')).toHaveLength(1);
  });

  describe('the first result after a cancel (SW-A-06)', () => {
    /** An exporter that cancels its job after its first file, then reports its second as `late`. */
    const cancelsThenReports = (typeId: string, late: Omit<FileResult, 'file'>): void => {
      worker.plugins.register({
        pluginKind: 'exporter',
        typeId,
        displayName: typeId,
        config: z.object({}),
        create: () => ({
          validate: async () => [],
          export: async function* (files: MediaFile[], ctx: ExportContext) {
            yield { file: files[0]!, status: 'done' as const, location: 'kept-1' };
            await worker.queue.cancel(ctx.jobId);
            yield { file: files[1]!, ...late };
          },
        }),
      });
    };

    it('an aborted result is the cancel itself: it is not recorded, so the file ends cancelled, whatever its text', async () => {
      cancelsThenReports('cancels-marked', { status: 'failed', error: 'Cancelled', aborted: true });
      await configure(worker, [{ id: 'mid', type: 'cancels-marked', name: 'Mid', order: 0, config: {} }]);
      const job = await importCard(worker, 'fake-cancel');
      expect(job).toMatchObject({ status: 'cancelled' });
      expect(resultsOf(worker, job.id).map((r) => [r.status, r.error])).toEqual([['done', null]]);
      // Only the file that landed is imported and indexed; the dropped one, and the rest, ended cancelled and are not in the dedupe index.
      const statuses = Object.values(statusOf(worker, job.id));
      expect(statuses.filter((s) => s === 'imported')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'cancelled')).toHaveLength(4);
      expect(dedupeOf(worker, 'fake-cancel')).toHaveLength(1);
    });

    it('a failure without the mark is recorded even when its text says "aborted"', async () => {
      cancelsThenReports('cancels-unmarked', { status: 'failed', error: 'the destination aborted the transfer' });
      await configure(worker, [{ id: 'mid', type: 'cancels-unmarked', name: 'Mid', order: 0, config: {} }]);
      const job = await importCard(worker, 'fake-cancel');
      expect(job).toMatchObject({ status: 'cancelled' });
      expect(resultsOf(worker, job.id).map((r) => [r.status, r.error])).toEqual([
        ['done', null],
        ['failed', 'the destination aborted the transfer'],
      ]);
    });
  });

  it('fails the job with "Device removed" when the card is pulled mid-copy', async () => {
    const card = path.join(worker.fakeDir, 'removed');
    worker.plugins.register(
      tapped('tap-remove', async () => {
        await rm(card, { recursive: true, force: true });
        await tickUntil(() => worker.devices.get('fake-removed') === undefined);
        // Plugged straight back in while the old job winds down.
        await cp(path.join(worker.fakeDir, 'basic'), card, { recursive: true, preserveTimestamps: true });
        await tickUntil(() => worker.devices.get('fake-removed')?.state === 'waiting');
      }),
    );
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas-removed'), 0, 'tap-remove')]);
    const job = await importCard(worker, 'fake-removed');

    expect(job).toMatchObject({ status: 'failed', message: 'Device removed', files_done: 1 });
    // The old job's late finish must not mark the re-plugged card as done or failed.
    expect(worker.devices.get('fake-removed')).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    const statuses = Object.values(statusOf(worker, job.id));
    expect(statuses.filter((s) => s === 'imported')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'cancelled')).toHaveLength(4);
    expect(dedupeOf(worker, 'fake-removed')).toHaveLength(1);
  });

  it('releases the card once every pending file reads from a local copy, so a pull then lets the job finish', async () => {
    const card = path.join(worker.fakeDir, 'release');
    const nas = path.join(worker.configDir, 'nas-release');
    const backup = path.join(worker.configDir, 'backup-release');
    const spy = vi.spyOn(worker.devices, 'cardReleased');
    /** How often the card had been released as each result came in: nas's five, then backup's. */
    const released: number[] = [];
    worker.plugins.register(
      tapped('tap-release', async () => {
        released.push(spy.mock.calls.length);
        if (released.length !== BASIC_MEDIA.length + 1) return;
        // Backup's first file: it reads nas's copies, so the card is pulled while the job runs.
        await rm(card, { recursive: true, force: true });
        await tickUntil(() => worker.devices.get('fake-release') === undefined);
      }),
    );
    await configure(worker, [folder('nas', nas, 0, 'tap-release'), folder('backup', backup, 1, 'tap-release')]);
    let job: JobRow | undefined;
    let calls: unknown[][] = [];
    try {
      job = await importCard(worker, 'fake-release');
      calls = [...spy.mock.calls];
    } finally {
      spy.mockRestore();
    }

    expect(calls).toEqual([['fake-release', job?.id]]);
    expect(released).toEqual([0, 0, 0, 0, 0, 1, 1, 1, 1, 1]);
    expect(job).toMatchObject({ status: 'success', message: null, files_done: 5 });
    expect(worker.devices.get('fake-release')).toBeUndefined();
    expect(await tree(backup)).toEqual(await tree(nas));
    expect(await tree(backup)).toHaveLength(5);
  });

  it('lets a released job finish when its card is pulled and plugged in again meanwhile, and leaves the plugged-in card waiting, never done (R6)', async () => {
    const card = path.join(worker.fakeDir, 'replug');
    const nas = path.join(worker.configDir, 'nas-replug');
    const backup = path.join(worker.configDir, 'backup-replug');
    let replugged: ReturnType<TestWorker['devices']['get']>;
    let released = 0;
    worker.plugins.register(
      tapped('tap-replug', async () => {
        released++;
        if (released !== BASIC_MEDIA.length + 1) return;
        // Backup's first file reads nas's copies, so the card is released: it is pulled, and the same card plugged in again, while the job runs.
        await rm(card, { recursive: true, force: true });
        await tickUntil(() => worker.devices.get('fake-replug') === undefined);
        await cp(path.join(worker.fakeDir, 'basic'), card, { recursive: true, preserveTimestamps: true });
        await tickUntil(() => worker.devices.get('fake-replug')?.state === 'waiting');
        replugged = worker.devices.get('fake-replug');
      }),
    );
    await configure(worker, [folder('nas', nas, 0, 'tap-replug'), folder('backup', backup, 1, 'tap-replug')]);

    const job = await importCard(worker, 'fake-replug');

    // The job went on from its local copies and ended as it would have with the card in place.
    expect(job).toMatchObject({ status: 'success', message: null, files_done: 5 });
    expect(await tree(backup)).toEqual(await tree(nas));
    expect(await tree(backup)).toHaveLength(5);
    // The card plugged in meanwhile is a new card: its job's late end must not mark it done or failed.
    expect(replugged).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    expect(worker.devices.get('fake-replug')).toMatchObject({ state: 'waiting', message: 'Auto-import is off' });
    expect(dedupeOf(worker, 'fake-replug')).toHaveLength(5);
  });

  it('applies the card clock offset to taken_at', async () => {
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas-offset'))]);
    worker.db.update(volumes).set({ rules: JSON.stringify({ clock_offset: '+1h' }) }).where(eq(volumes.id, 'fake-offset')).run();
    const job = await importCard(worker, 'fake-offset');
    expect(job.status).toBe('success');
    expect(filesOf(worker, job.id)[0]?.taken_at).toBe('2026-10-23T15:30:12');
    expect(await tree(path.join(worker.configDir, 'nas-offset'))).toEqual(['2026/2026-10-23/DSC00001.JPG']);
  });

  it('reports suspicious dates for a card with no EXIF and a 1970 mtime', async () => {
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas-noexif'))]);
    const job = await importCard(worker, 'fake-noexif');
    expect(job.status).toBe('success');
    expect(job.message).toContain('suspicious');
    expect(job.date_min).toBeNull();
    expect(await tree(path.join(worker.configDir, 'nas-noexif'))).toEqual(['Unsorted/DSC00001.JPG']);
  });

  it('hands imported files to afterExport and notifies once the row is final, never for a cancel', async () => {
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas-hooks'))]);
    const events: NotifyEvent[] = [];
    const after: Array<[number, string[]]> = [];
    const deps: ImportDeps = {
      db: worker.db,
      bus: worker.bus,
      devices: worker.devices,
      settings: worker.settings,
      plugins: worker.plugins,
      queue: worker.queue,
      configDir: worker.configDir,
      tz: 'UTC',
      afterExport: async (jobId, files) => {
        after.push([jobId, files.map((f) => path.posix.basename(f.relpath))]);
      },
      notify: (ev) => events.push(ev),
    };
    const run = async (d: ImportDeps, token = new CancelToken()) => {
      const { id } = worker.db
        .insert(jobs)
        .values({ volume_id: 'fake-hooks', trigger: 'manual', status: 'running' })
        .returning({ id: jobs.id })
        .get();
      return { id, status: await runImport(d, { id, volumeId: 'fake-hooks', trigger: 'manual' }, token) };
    };

    const first = await run(deps);
    expect(first.status).toBe('success');
    expect(after).toEqual([[first.id, BASIC_MEDIA]]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: 'job.finished',
      job: { id: first.id, status: 'success', files_done: 5 },
      volume: { id: 'fake-hooks' },
    });
    expect(events[0]?.job).not.toHaveProperty('settings_snapshot');

    // Hooks that throw are logged and never change the outcome (a fresh root, so the files are copied again).
    forget(worker, 'fake-hooks');
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas-hooks-again'))]);
    const second = await run({
      ...deps,
      afterExport: () => Promise.reject(new Error('thumbs down')),
      notify: () => {
        throw new Error('notifier down');
      },
    });
    expect(second.status).toBe('success');
    expect(logOf(worker, second.id)).toEqual(
      expect.arrayContaining(['warn: After-export step failed: thumbs down', 'warn: Notification failed: notifier down']),
    );

    // A job the user cancelled is neither finished nor a problem: nothing is sent.
    events.length = 0;
    const cancel = new CancelToken();
    cancel.cancel(USER_CANCEL);
    const third = await run(deps, cancel);
    expect(third.status).toBe('cancelled');
    expect(events).toEqual([]);
  });

  /**
   * Imports the `late` card (two JPEGs) with `afterExport`, under `token`, into a fresh `root`
   * through an exporter of `type`, so both files are copied again rather than found there.
   */
  async function runLate(
    root: string,
    token: CancelToken,
    afterExport: NonNullable<ImportDeps['afterExport']>,
    type = 'folder',
  ): Promise<{ id: number; status: string; events: NotifyEvent[] }> {
    forget(worker, 'fake-late');
    await configure(worker, [folder('nas', path.join(worker.configDir, root), 0, type)]);
    const events: NotifyEvent[] = [];
    const deps: ImportDeps = {
      db: worker.db,
      bus: worker.bus,
      devices: worker.devices,
      settings: worker.settings,
      plugins: worker.plugins,
      queue: worker.queue,
      configDir: worker.configDir,
      tz: 'UTC',
      afterExport,
      notify: (ev) => events.push(ev),
    };
    const { id } = worker.db
      .insert(jobs)
      .values({ volume_id: 'fake-late', trigger: 'manual', status: 'running' })
      .returning({ id: jobs.id })
      .get();
    const status = await runImport(deps, { id, volumeId: 'fake-late', trigger: 'manual' }, token);
    return { id, status, events };
  }

  it('a cancel or a pulled card while afterExport runs stops it and leaves the outcome to the files (R120)', async () => {
    for (const reason of ['Device removed', USER_CANCEL]) {
      const token = new CancelToken();
      // Recorded, not asserted, in the hook: the importer logs a throwing hook and goes on.
      const aborted: boolean[] = [];
      const job = await runLate(`nas-late-${reason}`, token, async (_jobId, _files, signal) => {
        aborted.push(signal.aborted);
        token.cancel(reason);
        aborted.push(signal.aborted);
      });

      expect(aborted).toEqual([false, true]);
      expect(job.status).toBe('success');
      expect(worker.db.select().from(jobs).where(eq(jobs.id, job.id)).get()).toMatchObject({
        status: 'success',
        message: null,
        files_done: 2,
      });
      expect(Object.values(statusOf(worker, job.id))).toEqual(['imported', 'imported']);
      expect(job.events.map((e) => e.name)).toEqual(['job.finished']);
    }
  });

  it('a job cancelled or failed by a pulled card before it finishes skips the after-export step (R134)', async () => {
    let afterFirstResult: (() => void) | undefined;
    worker.plugins.register(
      tapped('tap-late', async () => {
        afterFirstResult?.();
      }),
    );
    const cases = [
      { reason: USER_CANCEL, status: 'cancelled' },
      { reason: 'Device removed', status: 'failed' },
    ];
    for (const { reason, status } of cases) {
      const token = new CancelToken();
      afterFirstResult = () => token.cancel(reason);
      const calls: number[] = [];
      const job = await runLate(`nas-late-cut-${reason}`, token, async (jobId) => {
        calls.push(jobId);
      }, 'tap-late');

      expect(job.status).toBe(status);
      // The first file landed before the cancel, yet it gets no after-export step.
      expect(Object.values(statusOf(worker, job.id)).sort((a, b) => a.localeCompare(b))).toEqual(['cancelled', 'imported']);
      expect(calls).toEqual([]);
    }
  });

  it('hands a finished job, an instance that cannot run and the removable card to the notifier queue', async () => {
    const sent: NotifyMessage[] = [];
    worker.plugins.register({
      pluginKind: 'notifier',
      typeId: 'recorder',
      displayName: 'Recorder',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        test: async () => ({ ok: true, message: 'ok' }),
        send: async (msg) => {
          sent.push(msg);
        },
      }),
    });
    const phone = {
      id: 'phone',
      type: 'recorder',
      name: 'Phone',
      events: ['job.finished', 'job.problem', 'card.removable', 'system.error'],
    };
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas-notify'))], {}, [phone]);
    const done = await importCard(worker, 'fake-notify');
    expect(done.status).toBe('success');
    await worker.notify.drain();
    expect(sent.map((m) => [m.event.name, m.title, m.priority])).toEqual([
      ['job.finished', 'AIM: notify imported', 'default'],
      ['card.removable', 'AIM: notify safe to remove', 'default'],
    ]);
    expect(sent[0]?.event.job).toMatchObject({ id: done.id, status: 'success', files_done: 2 });

    // validate() fails for the only instance: a system error for it, then the failed job.
    sent.length = 0;
    forget(worker, 'fake-notify');
    const notADir = path.join(worker.configDir, 'notify-not-a-dir');
    await writeFile(notADir, 'a regular file where the root should be');
    await configure(worker, [folder('nas', notADir)], {}, [phone]);
    const failed = await importCard(worker, 'fake-notify');
    expect(failed.status).toBe('failed');
    await worker.notify.drain();
    expect(sent.map((m) => [m.event.name, m.priority])).toEqual([
      ['system.error', 'default'],
      ['job.problem', 'high'],
    ]);
    expect(sent[0]?.event).toMatchObject({
      message: `Exporter "NAS" (nas): Root is not a directory: ${notADir}`,
      job: { id: failed.id },
      volume: { id: 'fake-notify' },
    });
    expect(worker.notify.lastResults()).toEqual({ phone: { ok: true, at: expect.any(String) } });
  });

  it('fails a job at once when no instance is enabled', async () => {
    await configure(worker, []);
    const job = await importCard(worker, 'fake-noexif');
    expect(job).toMatchObject({ status: 'failed', message: 'No exporters enabled' });
    expect(filesOf(worker, job.id)).toEqual([]);
  });
});

describe('Review Focus 1: a worker in Pacific/Auckland', () => {
  let worker: TestWorker;

  afterAll(async () => {
    await worker?.stop();
  });

  it('files a photo by its EXIF wall clock and a clip by its UTC instant in local time', async () => {
    worker = await startWorker({
      env: { TZ: 'Pacific/Auckland' },
      prepare: async (fakeDir) => {
        const dir = path.join(fakeDir, 'nz', ...DCIM.split('/'));
        await mkdir(dir, { recursive: true });
        await writeTinyJpeg(path.join(dir, 'DSC00001.JPG'), { DateTimeOriginal: '2026:10:23 23:30:00' });
        await writeTinyMp4(path.join(dir, 'MOV00002.MP4'));
        await getExiftool().write(path.join(dir, 'MOV00002.MP4'), { CreateDate: '2026:10:23 12:30:00' }, {
          writeArgs: ['-overwrite_original'],
        });
      },
    });
    await cardsReady(worker, ['nz']);
    const root = path.join(worker.configDir, 'nas');
    await configure(worker, [folder('nas', root)]);
    const job = await importCard(worker, 'fake-nz');

    expect(job.status).toBe('success');
    expect(await tree(root)).toEqual(['2026/2026-10-23/DSC00001.JPG', '2026/2026-10-24/MOV00002.MP4']);
    const taken = Object.fromEntries(filesOf(worker, job.id).map((f) => [path.posix.basename(f.relpath!), f.taken_at]));
    expect(taken).toEqual({ 'DSC00001.JPG': '2026-10-23T23:30:00', 'MOV00002.MP4': '2026-10-24T01:30:00' });
  }, 30_000);
});

/** A card over a real directory that also lists entries the directory cannot back. */
class StubSource implements Source {
  kind = 'fake' as const;
  private readonly dirs: Record<string, string>;
  private readonly extra: Record<string, SourceFile[]>;

  constructor(dirs: Record<string, string>, extra: Record<string, SourceFile[]>) {
    this.dirs = dirs;
    this.extra = extra;
  }

  async poll() {
    return Object.keys(this.dirs).map((name) => ({ id: `stub-${name}`, sourceKind: 'fake' as const, sourceInstance: 'fake', label: name }));
  }

  async open(dev: { id: string; label?: string }) {
    const name = dev.label!;
    const session = new DirSession(dev.id, this.dirs[name], async () => {});
    const listed = session.list.bind(session);
    const extra = this.extra[name] ?? [];
    session.list = async function* () {
      for (const f of extra) yield f;
      yield* listed();
    };
    return session;
  }
}

/** A camera that is not a directory (PTP-like): each file is downloaded into the job's work dir. */
class DownloadSource implements Source {
  kind = 'fake' as const;
  readonly downloads: Array<{ relpath: string; workDir: string; phase: string | null | undefined }> = [];
  /** Reads the job's phase while a file downloads; set once the worker exists. */
  phase: () => string | null | undefined = () => undefined;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async poll() {
    return [{ id: 'cam-ptp', sourceKind: 'fake' as const, sourceInstance: 'fake', label: 'ptp' }];
  }

  async open(): Promise<SourceSession> {
    const { dir, downloads } = this;
    return {
      volumeId: 'cam-ptp',
      hasCameraFolders: async () => true,
      list: () => walkDir(dir, { skipHidden: false }),
      materialize: async (f, workDir) => {
        downloads.push({ relpath: f.relpath, workDir, phase: this.phase() });
        if (f.relpath.endsWith('IMG_0002.JPG')) throw new Error('PTP transfer failed');
        const local = path.join(workDir, path.posix.basename(f.relpath));
        await copyFile(path.join(dir, ...f.relpath.split('/')), local);
        return local;
      },
      close: async () => {},
    };
  }
}

describe('source read errors', () => {
  let worker: TestWorker;
  let cards: string;
  let ptp: DownloadSource;

  beforeAll(async () => {
    cards = await mkdtemp(path.join(tmpdir(), 'aim-stub-'));
    const dir = path.join(cards, 'bad', ...DCIM.split('/'));
    await mkdir(dir, { recursive: true });
    await writeTinyJpeg(path.join(dir, 'DSC00001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    await writeTinyJpeg(path.join(dir, 'DSC00002.JPG'), { DateTimeOriginal: '2026:10:23 14:30:02' });
    // The root card has a DCIM folder (so it is a camera card) but its listing fails at the root.
    await mkdir(path.join(cards, 'root', 'DCIM'), { recursive: true });
    const source = new StubSource(
      { bad: path.join(cards, 'bad'), root: path.join(cards, 'root') },
      {
        bad: [
          { relpath: `${DCIM}/DSC00003.JPG`, size: 0, mtime: 0, readError: 'EIO' },
          // Listed but gone by the time it is copied: the read fails inside the exporter.
          { relpath: `${DCIM}/DSC00004.JPG`, size: 10, mtime: Date.UTC(2026, 9, 23) },
        ],
        root: [{ relpath: '.', size: 0, mtime: 0, readError: 'EACCES' }],
      },
    );
    const camera = path.join(cards, 'ptp', ...DCIM.split('/'));
    await mkdir(camera, { recursive: true });
    // Own names, so nothing the other cards put in the same roots is already at the destination.
    await writeTinyJpeg(path.join(camera, 'IMG_0001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    await writeTinyJpeg(path.join(camera, 'IMG_0002.JPG'), { DateTimeOriginal: '2026:10:23 14:30:02' });
    ptp = new DownloadSource(path.join(cards, 'ptp'));
    worker = await startWorker({ sources: [source, ptp].map((s) => declared(s)) });
    ptp.phase = () => worker.db.select({ phase: jobs.phase }).from(jobs).where(eq(jobs.volume_id, 'cam-ptp')).get()?.phase;
    await worker.waitFor((s) => s.devices.length === 3 && s.devices.every((d) => d.state === 'waiting'), 15_000);
    await configure(worker, [
      folder('nas', path.join(worker.configDir, 'nas')),
      folder('backup', path.join(worker.configDir, 'backup'), 1),
    ]);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(cards, { recursive: true, force: true });
  });

  it('marks unreadable files failed read_error, never partial, and imports the rest', async () => {
    const job = await importCard(worker, 'stub-bad');
    expect(job).toMatchObject({ status: 'partial', files_total: 3, files_done: 2, files_failed: 2, files_partial: 0 });
    const rows = new Map(filesOf(worker, job.id).map((f) => [path.posix.basename(f.relpath!), f]));
    expect(rows.get('DSC00003.JPG')).toMatchObject({ status: 'failed', reason: 'read_error', error: 'EIO' });
    expect(rows.get('DSC00004.JPG')).toMatchObject({ status: 'failed', reason: 'read_error' });
    expect(rows.get('DSC00004.JPG')?.error).toMatch(/^read error: /);
    expect(rows.get('DSC00001.JPG')?.status).toBe('imported');
    expect(rows.get('DSC00002.JPG')?.status).toBe('imported');

    // The copy-time read error is recorded for the instance that hit it; later instances never see the file.
    const ghost = resultsOf(worker, job.id).filter((r) => r.file_rowid === rows.get('DSC00004.JPG')?.id);
    expect(ghost).toEqual([expect.objectContaining({ exporter_id: 'nas', status: 'failed' })]);
    expect(dedupeOf(worker, 'stub-bad')).toHaveLength(2);
  });

  it('has nothing to retry when every failed file is a card read error (R141)', async () => {
    const job = await importCard(worker, 'stub-bad');
    expect(Object.values(statusOf(worker, job.id))).toContain('failed');

    expect(planRetry(worker.db, job.id)).toEqual({ files: [] });
    const res = await worker.post(`/jobs/${job.id}/retry`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Nothing to retry' });
  });

  it('downloads a non-directory card into the work dir, then removes the work dir', async () => {
    const job = await importCard(worker, 'cam-ptp');
    const workDir = path.join(worker.configDir, 'work', String(job.id));
    expect(ptp.downloads).toEqual([
      { relpath: `${DCIM}/IMG_0001.JPG`, workDir, phase: 'downloading' },
      { relpath: `${DCIM}/IMG_0002.JPG`, workDir, phase: 'downloading' },
    ]);
    expect(job).toMatchObject({ status: 'partial', files_done: 1, files_failed: 1 });
    expect(statusOf(worker, job.id)).toEqual({ 'IMG_0001.JPG': 'imported', 'IMG_0002.JPG': 'failed' });
    expect(filesOf(worker, job.id)[1]).toMatchObject({ reason: 'read_error', error: 'PTP transfer failed' });
    expect(await tree(path.join(worker.configDir, 'nas'))).toContain('2026/2026-10-23/IMG_0001.JPG');
    expect(existsSync(workDir)).toBe(false);
  });

  it('fails the job when the card root cannot be read', async () => {
    const job = await importCard(worker, 'stub-root');
    expect(job.status).toBe('failed');
    expect(job.message).toContain('EACCES');
    expect(filesOf(worker, job.id)).toEqual([]);
  });
});

/** The listing a PTP camera gives: sizes rounded to whole KiB (here 2 KiB each) and no mtime. */
const LISTED_SIZE = 2048;

/**
 * A camera that downloads in batches (`materializeMany`), as the PTP source does. It lists and
 * copies whatever its folder holds (a sidecar too); each copy keeps its real size and time;
 * IMG_0002 fails to download, and so does `fail`.
 */
class BatchSource implements Source {
  kind = 'fake' as const;
  /** The relpaths of each `materializeMany` call. */
  readonly calls: string[][] = [];
  /** A name whose result `materializeMany` leaves out, as a faulty session might. */
  drop?: string;
  /** A name whose download fails, besides IMG_0002. */
  fail?: string;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async poll() {
    return [{ id: 'cam-batch', sourceKind: 'fake' as const, sourceInstance: 'fake', label: 'batch' }];
  }

  async open(): Promise<SourceSession> {
    const { dir, calls } = this;
    // Read at download time: the device manager opens the session before a test sets `drop` or `fail`.
    const dropped = (file: SourceFile): boolean => this.drop !== undefined && file.relpath.endsWith(this.drop);
    const failed = (file: SourceFile): boolean =>
      file.relpath.endsWith('IMG_0002.JPG') || (this.fail !== undefined && file.relpath.endsWith(this.fail));
    return {
      volumeId: 'cam-batch',
      hasCameraFolders: async () => true,
      list: async function* () {
        for await (const f of walkDir(dir, { skipHidden: false })) yield { ...f, size: LISTED_SIZE, mtime: 0 };
      },
      materialize: async () => {
        throw new Error('downloads go through materializeMany');
      },
      materializeMany: async function* (files: SourceFile[], workDir: string) {
        calls.push(files.map((f) => f.relpath));
        for (const file of files) {
          if (dropped(file)) continue;
          if (failed(file)) {
            yield { file, error: "Download failed: Error (-7: 'PTP I/O Error')" };
            continue;
          }
          const local = path.join(workDir, ...file.relpath.split('/'));
          await mkdir(path.dirname(local), { recursive: true });
          await cp(path.join(dir, ...file.relpath.split('/')), local, { preserveTimestamps: true });
          yield { file, path: local };
        }
      },
      close: async () => {},
    };
  }
}

describe('a camera that downloads in batches (R147, R159)', () => {
  const OCT_25 = new Date('2026-10-25T09:00:00Z');
  let worker: TestWorker;
  let cards: string;
  let cam: BatchSource;
  let job: JobRow;
  let patches: Array<Partial<JobView>>;
  const exported: MediaFile[] = [];

  beforeAll(async () => {
    cards = await mkdtemp(path.join(tmpdir(), 'aim-batch-'));
    const dir = path.join(cards, 'cam', ...DCIM.split('/'));
    await mkdir(dir, { recursive: true });
    await writeTinyJpeg(path.join(dir, 'IMG_0001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    await writeTinyJpeg(path.join(dir, 'IMG_0002.JPG'), { DateTimeOriginal: '2026:10:23 14:30:02' });
    // No EXIF date: the copy's own time dates it, not the listing's mtime 0.
    await writeTinyJpeg(path.join(dir, 'IMG_0003.JPG'), undefined, OCT_25);
    cam = new BatchSource(path.join(cards, 'cam'));
    worker = await startWorker({ sources: [cam].map((s) => declared(s)) });
    worker.plugins.register(
      tapped('tap-batch', async (r) => {
        exported.push(r.file);
      }),
    );
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'cam-batch' && d.state === 'waiting'), 15_000);
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas'), 0, 'tap-batch')]);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(cards, { recursive: true, force: true });
  });

  const real = async (name: string) => stat(path.join(cards, 'cam', ...DCIM.split('/'), name));

  it('downloads every new file in one call, with progress per file; a failed one is a read error', async () => {
    const spy = vi.spyOn(worker.queue, 'updateView');
    try {
      job = await importCard(worker, 'cam-batch');
      patches = spy.mock.calls.filter(([id]) => id === job.id).map(([, patch]) => patch);
    } finally {
      spy.mockRestore();
    }

    expect(cam.calls).toEqual([[`${DCIM}/IMG_0001.JPG`, `${DCIM}/IMG_0002.JPG`, `${DCIM}/IMG_0003.JPG`]]);
    expect(job).toMatchObject({ status: 'partial', files_done: 2, files_failed: 1 });
    expect(filesOf(worker, job.id)[1]).toMatchObject({
      status: 'failed',
      reason: 'read_error',
      error: "Download failed: Error (-7: 'PTP I/O Error')",
    });
    const from = patches.findIndex((p) => p.phase === 'downloading');
    const to = patches.findIndex((p) => p.phase === 'reading_dates');
    const downloading = patches.slice(from, to).filter((p) => p.current_file !== undefined);
    expect(downloading.map((p) => [p.current_file, p.bytes_done])).toEqual([
      [`${DCIM}/IMG_0001.JPG`, LISTED_SIZE],
      [`${DCIM}/IMG_0002.JPG`, 2 * LISTED_SIZE],
      [`${DCIM}/IMG_0003.JPG`, 3 * LISTED_SIZE],
    ]);
    // Once downloaded, the total counts the copies' real sizes (the failed file keeps its listed one).
    const copied = (await real('IMG_0001.JPG')).size + (await real('IMG_0003.JPG')).size;
    expect(patches.slice(from, to)).toContainEqual({ files_total: 3, bytes_total: copied + LISTED_SIZE });
  });

  it("hands on each copy's own size and time, while the inventory and dedupe keep the listing's (R159)", async () => {
    const one = exported.find((f) => f.relpath.endsWith('IMG_0001.JPG'));
    const three = exported.find((f) => f.relpath.endsWith('IMG_0003.JPG'));
    expect(one?.size).toBe((await real('IMG_0001.JPG')).size);
    expect(three).toMatchObject({ size: (await real('IMG_0003.JPG')).size, mtime: OCT_25.getTime() });
    expect(filesOf(worker, job.id).map((f) => [f.size, f.mtime])).toEqual([
      [LISTED_SIZE, 0],
      [LISTED_SIZE, 0],
      [LISTED_SIZE, 0],
    ]);
    expect(dedupeOf(worker, 'cam-batch').map((r) => [r.size, r.mtime])).toEqual([
      [LISTED_SIZE, 0],
      [LISTED_SIZE, 0],
    ]);
    expect(await tree(path.join(worker.configDir, 'nas'))).toEqual(['2026/2026-10-23/IMG_0001.JPG', '2026/2026-10-25/IMG_0003.JPG']);
  });

  /**
   * The camera imported again from scratch (its dedupe rows cleared), straight through `runImport`
   * with `extra` on top of the worker's own deps, as a retry of `retryOf` when given: the job row
   * and the `materializeMany` calls made.
   */
  async function importAgain(extra: Partial<ImportDeps> = {}, retryOf?: number): Promise<{ row: JobRow; calls: string[][] }> {
    forget(worker, 'cam-batch');
    const before = cam.calls.length;
    const { id } = worker.db
      .insert(jobs)
      .values({ volume_id: 'cam-batch', trigger: 'manual', status: 'running', retry_of: retryOf ?? null })
      .returning({ id: jobs.id })
      .get();
    const deps: ImportDeps = {
      db: worker.db,
      bus: worker.bus,
      devices: worker.devices,
      settings: worker.settings,
      plugins: worker.plugins,
      queue: worker.queue,
      configDir: worker.configDir,
      tz: 'UTC',
      ...extra,
    };
    await runImport(deps, { id, volumeId: 'cam-batch', trigger: 'manual', retryOf }, new CancelToken());
    return { row: worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!, calls: cam.calls.slice(before) };
  }

  it('fails fast, before any download, when the work dir cannot hold the new files', async () => {
    const asked: string[] = [];
    const { row, calls } = await importAgain({
      freeBytes: async (dir) => {
        asked.push(dir);
        return LISTED_SIZE;
      },
    });

    const workDir = path.join(worker.configDir, 'work', String(row.id));
    expect(asked).toEqual([workDir]);
    expect(row).toMatchObject({ status: 'failed', message: `Not enough free space in ${workDir}: need 6.1 KB, 2 KB free` });
    expect(calls).toEqual([]);
    // No file was read, so none is a read error: each fails with the job's message and stays retryable.
    expect(filesOf(worker, row.id).map((f) => [f.status, f.reason, f.error])).toEqual(
      Array.from({ length: 3 }, () => ['failed', null, row.message]),
    );
  });

  it('downloads as before when the work dir holds exactly the new files', async () => {
    const { row, calls } = await importAgain({ freeBytes: async () => 3 * LISTED_SIZE });

    expect(calls).toEqual([[`${DCIM}/IMG_0001.JPG`, `${DCIM}/IMG_0002.JPG`, `${DCIM}/IMG_0003.JPG`]]);
    expect(row.message).toBeNull();
    expect(statusOf(worker, row.id)).toEqual({ 'IMG_0001.JPG': 'skipped', 'IMG_0002.JPG': 'failed', 'IMG_0003.JPG': 'skipped' });
  });

  it('marks a file the session returned no result for a read error', async () => {
    cam.drop = 'IMG_0003.JPG';
    try {
      const { row } = await importAgain();
      expect(filesOf(worker, row.id)[2]).toMatchObject({ status: 'failed', reason: 'read_error', error: 'No download result' });
    } finally {
      cam.drop = undefined;
    }
  });

  it('releases the camera once its download phase ends', async () => {
    const release = worker.devices.cardReleased.bind(worker.devices);
    /** The job's phase, and whether the last file was downloaded, when the camera was released. */
    const seen: Array<{ phase: string | null | undefined; downloaded: boolean }> = [];
    const spy = vi.spyOn(worker.devices, 'cardReleased').mockImplementation((volumeId, jobId) => {
      const workDir = path.join(worker.configDir, 'work', String(jobId));
      seen.push({
        phase: worker.db.select({ phase: jobs.phase }).from(jobs).where(eq(jobs.id, jobId)).get()?.phase,
        downloaded: existsSync(path.join(workDir, ...DCIM.split('/'), 'IMG_0003.JPG')),
      });
      release(volumeId, jobId);
    });
    let row: JobRow | undefined;
    let calls: unknown[][] = [];
    try {
      ({ row } = await importAgain());
      calls = [...spy.mock.calls];
    } finally {
      spy.mockRestore();
    }

    expect(calls).toEqual([['cam-batch', row?.id]]);
    expect(seen).toEqual([{ phase: 'downloading', downloaded: true }]);
  });

  /** A `partial` job of the camera in which `relpath` landed on "other" (not enabled now) and failed on nas: its id. */
  function landedOnOtherOnly(relpath: string): number {
    const original = worker.db
      .insert(jobs)
      .values({ volume_id: 'cam-batch', trigger: 'manual', status: 'partial' })
      .returning({ id: jobs.id })
      .get().id;
    const rowId = worker.db
      .insert(jobFiles)
      .values({ job_id: original, relpath, size: LISTED_SIZE, mtime: 0, status: 'partial' })
      .returning({ id: jobFiles.id })
      .get().id;
    worker.db
      .insert(exportResults)
      .values([
        { job_id: original, file_rowid: rowId, exporter_id: 'other', status: 'done' },
        { job_id: original, file_rowid: rowId, exporter_id: 'nas', status: 'failed', error: 'nas offline' },
      ])
      .run();
    return original;
  }

  it('keeps a retried file another instance landed retryable when its download fails (R22)', async () => {
    const relpath = `${DCIM}/IMG_0002.JPG`;
    const original = landedOnOtherOnly(relpath);

    const { row, calls } = await importAgain({}, original);

    expect(calls).toEqual([[relpath]]);
    expect(row).toMatchObject({ retry_of: original, status: 'failed', files_total: 1, files_failed: 1 });
    expect(filesOf(worker, row.id)).toEqual([
      expect.objectContaining({ relpath, status: 'failed', reason: null, error: "Download failed: Error (-7: 'PTP I/O Error')" }),
    ]);
    expect(planRetry(worker.db, row.id).files.map((f) => [f.relpath, f.instances, f.landed])).toEqual([
      [relpath, ['nas'], ['other']],
    ]);
  });

  /** IMG_0001.XMP, a sidecar of IMG_0001.JPG, on the camera while `run` runs. */
  async function withSidecar<T>(run: () => Promise<T>): Promise<T> {
    const xmp = path.join(cards, 'cam', ...DCIM.split('/'), 'IMG_0001.XMP');
    await writeFile(xmp, '<x:xmpmeta/>');
    try {
      return await run();
    } finally {
      await rm(xmp, { force: true });
    }
  }

  /** One folder instance, `nas`, with `sidecars` on, under `name` in the config dir: its root. */
  async function sidecarsOn(name: string): Promise<string> {
    const root = path.join(worker.configDir, name);
    await configure(worker, [{ ...folder('nas', root), config: { root, sidecars: true } }]);
    return root;
  }

  it("downloads a camera file's sidecar with it, outside the download progress (DO5)", async () => {
    const root = await sidecarsOn('nas-sidecars');
    const spy = vi.spyOn(worker.queue, 'updateView');
    let updates: Array<[number, Partial<JobView>]> = [];
    const { row, calls } = await withSidecar(() => importAgain()).finally(() => {
      updates = [...spy.mock.calls];
      spy.mockRestore();
    });

    expect(calls).toEqual([[`${DCIM}/IMG_0001.JPG`, `${DCIM}/IMG_0001.XMP`, `${DCIM}/IMG_0002.JPG`, `${DCIM}/IMG_0003.JPG`]]);
    expect(statusOf(worker, row.id)).toEqual({
      'IMG_0001.JPG': 'imported',
      'IMG_0001.XMP': 'ignored',
      'IMG_0002.JPG': 'failed',
      'IMG_0003.JPG': 'imported',
    });
    expect(await tree(root)).toEqual([
      '2026/2026-10-23/IMG_0001.JPG',
      '2026/2026-10-23/IMG_0001.XMP',
      '2026/2026-10-25/IMG_0003.JPG',
    ]);
    // The download progress counts the media files alone.
    const patches = updates.filter(([id]) => id === row.id).map(([, patch]) => patch);
    const from = patches.findIndex((p) => p.phase === 'downloading');
    const to = patches.findIndex((p) => p.phase === 'reading_dates');
    expect(
      patches
        .slice(from, to)
        .filter((p) => p.current_file !== undefined)
        .map((p) => [p.current_file, p.bytes_done]),
    ).toEqual([
      [`${DCIM}/IMG_0001.JPG`, LISTED_SIZE],
      [`${DCIM}/IMG_0002.JPG`, 2 * LISTED_SIZE],
      [`${DCIM}/IMG_0003.JPG`, 3 * LISTED_SIZE],
    ]);
  });

  it('a sidecar that fails to download leaves the parent imported (DO5)', async () => {
    const root = await sidecarsOn('nas-sidecar-lost');
    cam.fail = 'IMG_0001.XMP';
    const { row } = await withSidecar(() => importAgain()).finally(() => {
      cam.fail = undefined;
    });

    expect(statusOf(worker, row.id)).toMatchObject({ 'IMG_0001.JPG': 'imported', 'IMG_0001.XMP': 'ignored' });
    expect(logOf(worker, row.id)).toContain(
      `warn: Sidecar ${DCIM}/IMG_0001.XMP not downloaded: Download failed: Error (-7: 'PTP I/O Error')`,
    );
    expect(await tree(root)).toEqual(['2026/2026-10-23/IMG_0001.JPG', '2026/2026-10-25/IMG_0003.JPG']);
  });

  it('logs a camera sidecar that could not be downloaded once, not again when the exporter finds it missing (SW-B-06)', async () => {
    await sidecarsOn('nas-sidecar-once');
    cam.fail = 'IMG_0001.XMP';
    const { row } = await withSidecar(() => importAgain()).finally(() => {
      cam.fail = undefined;
    });
    const about = logOf(worker, row.id).filter((line) => line.includes('IMG_0001.XMP') && line.startsWith('warn'));
    expect(about).toHaveLength(1);
    expect(about[0]).toContain('not downloaded');
  });

  it("fails the clip when an essential sidecar (a P2 audio channel) cannot be downloaded: the importer's line and the exporter's both stay (SW-B-06)", async () => {
    await sidecarsOn('nas-sidecar-essential');
    const contents = path.join(cards, 'cam', 'CONTENTS');
    await mkdir(path.join(contents, 'VIDEO'), { recursive: true });
    await mkdir(path.join(contents, 'AUDIO'), { recursive: true });
    await writeFile(path.join(contents, 'VIDEO', '0001AB.MXF'), 'video');
    await writeFile(path.join(contents, 'AUDIO', '0001AB00.MXF'), 'audio');
    cam.fail = '0001AB00.MXF';
    try {
      const { row } = await importAgain();
      // The channel is the clip's essential sidecar: its loss fails the clip, as before.
      expect(statusOf(worker, row.id)['0001AB.MXF']).toBe('failed');
      const lines = logOf(worker, row.id).filter((line) => line.includes('0001AB00.MXF') && line.startsWith('warn'));
      expect(lines).toEqual([
        expect.stringContaining('not downloaded'),
        expect.stringContaining('not copied'),
      ]);
    } finally {
      cam.fail = undefined;
      await rm(contents, { recursive: true, force: true });
    }
  });

  it("counts a sidecar in the work dir's space check (DO5)", async () => {
    await sidecarsOn('nas-sidecar-space');
    const { row, calls } = await withSidecar(() => importAgain({ freeBytes: async () => 3 * LISTED_SIZE }));

    const workDir = path.join(worker.configDir, 'work', String(row.id));
    expect(row).toMatchObject({ status: 'failed', message: `Not enough free space in ${workDir}: need 8.2 KB, 6.1 KB free` });
    expect(calls).toEqual([]);
  });

  it("downloads a retried camera file's sidecar with it (DO5)", async () => {
    const root = await sidecarsOn('nas-sidecar-retry');
    const relpath = `${DCIM}/IMG_0001.JPG`;
    const original = landedOnOtherOnly(relpath);

    const { row, calls } = await withSidecar(() => importAgain({}, original));

    expect(calls).toEqual([[relpath, `${DCIM}/IMG_0001.XMP`]]);
    expect(row).toMatchObject({ retry_of: original, status: 'success', files_total: 1, files_done: 1 });
    expect(await tree(root)).toEqual(['2026/2026-10-23/IMG_0001.JPG', '2026/2026-10-23/IMG_0001.XMP']);
  });
});

describe('a drop folder job lists only the files it acted on (R245, R285)', { timeout: 20_000 }, () => {
  let worker: TestWorker;
  let folders: string;
  /** `files_skipped` on the job's row as each file is exported by the `peek` exporter. */
  const skippedWhileRunning: Array<number | null | undefined> = [];

  const FOLDERS = ['roll', 'mixed', 'live', 'basic', 'floor', 'moved', 'support', 'untaken'];
  /** The drop source as the importer meets it: each folder is a settled card, read in place by a drop session. */
  const source: Source = {
    kind: 'drop',
    poll: async () =>
      FOLDERS.map((name) => ({ id: `drop-${name}`, sourceKind: 'drop' as const, sourceInstance: 'drop', label: name, model: 'Drop folder', fstype: 'drop', revision: '1:1:1' })),
    open: async (dev) => new DirSession(dev.id, path.join(folders, dev.label!), async () => {}, { kind: 'drop' }),
  };

  beforeAll(async () => {
    folders = await mkdtemp(path.join(tmpdir(), 'aim-drop-importer-'));
    // No DCIM in either: a drop folder is scanned whole.
    await mkdir(path.join(folders, 'roll'));
    await writeTinyJpeg(path.join(folders, 'roll', 'IMG_0001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    await mkdir(path.join(folders, 'mixed', 'Camera'), { recursive: true });
    await writeTinyJpeg(path.join(folders, 'mixed', 'Camera', 'PXL_0001.JPG'), { DateTimeOriginal: '2026:10:24 09:00:01' });
    await mkdir(path.join(folders, 'live'));
    await writeTinyJpeg(path.join(folders, 'live', 'DJI_0001.JPG'), { DateTimeOriginal: '2026:10:25 08:00:01' });
    await copyCard(fixtureCard('basic'), path.join(folders, 'basic'));
    await copyCard(fixtureCard('basic'), path.join(folders, 'floor'));
    await copyCard(fixtureCard('basic'), path.join(folders, 'support'));
    await mkdir(path.join(folders, 'moved'));
    await writeTinyJpeg(path.join(folders, 'moved', 'IMG_0001.JPG'), { DateTimeOriginal: '2026:10:26 10:00:01' });
    await mkdir(path.join(folders, 'untaken'));
    await writeTinyJpeg(path.join(folders, 'untaken', 'IMG_0001.JPG'), { DateTimeOriginal: '2026:10:27 10:00:01' });
    await writeTinyWav(path.join(folders, 'untaken', 'TAKE_0001.WAV'));
    worker = await startWorker({ sources: [source].map((s) => declared(s)) });
    worker.plugins.register({ ...folderExporter, typeId: 'photos-only', displayName: 'Photos only', takes: ['photo'] });
    worker.plugins.register(
      tapped('peek', async (_r, ctx) => {
        skippedWhileRunning.push(worker.db.select({ skipped: jobs.files_skipped }).from(jobs).where(eq(jobs.id, ctx.jobId)).get()?.skipped);
      }),
    );
    await worker.waitFor((s) => FOLDERS.every((name) => s.devices.some((d) => d.id === `drop-${name}` && d.state === 'waiting')), 15_000);
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas'))]);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(folders, { recursive: true, force: true });
  });

  it('inserts a row for the new file only and counts the one already imported as skipped (review focus 4)', async () => {
    const first = await importCard(worker, 'drop-roll');
    expect(first).toMatchObject({ status: 'success', files_done: 1, files_skipped: 0 });
    await writeTinyJpeg(path.join(folders, 'roll', 'IMG_0002.JPG'), { DateTimeOriginal: '2026:10:23 14:30:02' });

    const second = await importCard(worker, 'drop-roll');
    expect(second).toMatchObject({ status: 'success', files_total: 1, files_done: 1, files_skipped: 1, photos: 1, videos: 0 });
    expect(statusOf(worker, second.id)).toEqual({ 'IMG_0002.JPG': 'imported' });
    expect(logOf(worker, second.id)).toEqual(
      expect.arrayContaining([
        'info: Scanned 2 files: 1 new, 1 already imported, 0 ignored, 0 unreadable',
        'info: Finished success: 1 imported, 0 partial, 0 failed, 0 cancelled, 1 skipped, 0 ignored',
      ]),
    );
  });

  it('still lists the files it ignores, beside the new ones, while the imported ones stay unlisted', async () => {
    await importCard(worker, 'drop-mixed');
    await writeFile(path.join(folders, 'mixed', 'Camera', 'GOPR0001.LRV'), 'proxy');
    await writeFile(path.join(folders, 'mixed', '.stignore'), '');
    await writeTinyJpeg(path.join(folders, 'mixed', 'Camera', 'PXL_0002.JPG'), { DateTimeOriginal: '2026:10:24 09:00:02' });

    const second = await importCard(worker, 'drop-mixed');
    expect(second).toMatchObject({ status: 'success', files_done: 1, files_skipped: 1, files_ignored: 2 });
    expect(statusOf(worker, second.id)).toEqual({ 'PXL_0002.JPG': 'imported', 'GOPR0001.LRV': 'ignored', '.stignore': 'ignored' });
  });

  it('shows the files skipped without rows on the job while it runs, and keeps the count at the finish (R307)', async () => {
    await importCard(worker, 'drop-live');
    await writeTinyJpeg(path.join(folders, 'live', 'DJI_0002.JPG'), { DateTimeOriginal: '2026:10:25 08:00:02' });
    // The same instance, so the file it imported counts as imported; its type now reads the job's row as it exports.
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas'), 0, 'peek')]);

    const second = await importCard(worker, 'drop-live');
    expect(skippedWhileRunning).toEqual([1]);
    expect(second).toMatchObject({ status: 'success', files_done: 1, files_skipped: 1 });
  });

  it('lists an ignored file once per card: a later job counts it as skipped, with no row (R347)', async () => {
    const first = await importCard(worker, 'drop-basic');
    expect(first).toMatchObject({ status: 'success', files_done: 5, files_skipped: 0, files_ignored: 2 });
    expect(statusOf(worker, first.id)).toMatchObject({ 'GOPR0005.LRV': 'ignored', '._DSC00001.JPG': 'ignored' });

    const second = await importCard(worker, 'drop-basic');
    expect(second).toMatchObject({ status: 'success', files_total: 0, files_done: 0, files_skipped: 7, files_ignored: 0 });
    expect(statusOf(worker, second.id)).toEqual({});
    // The log line still counts every file the job saw.
    expect(logOf(worker, second.id)).toContain('info: Scanned 7 files: 0 new, 5 already imported, 2 ignored, 0 unreadable');
  });

  it("lists the ignored files again after Forget history: the card's jobs below the floor no longer count (decision 4)", async () => {
    const first = await importCard(worker, 'drop-floor');
    expect(first).toMatchObject({ files_ignored: 2 });
    expect((await worker.send('DELETE', '/volumes/drop-floor/history')).status).toBe(200);

    const again = await importCard(worker, 'drop-floor');
    expect(again).toMatchObject({ status: 'success', files_ignored: 2 });
    expect(statusOf(worker, again.id)).toMatchObject({ 'GOPR0005.LRV': 'ignored', '._DSC00001.JPG': 'ignored' });

    // The third job is above the new floor too: once listed, they are not listed a second time.
    const third = await importCard(worker, 'drop-floor');
    expect(third).toMatchObject({ files_ignored: 0 });
  });

  it('lists a support file again for an instance that copies every file, though an earlier job listed it as ignored (Task 96)', async () => {
    const first = await importCard(worker, 'drop-support');
    expect(statusOf(worker, first.id)).toMatchObject({ 'GOPR0005.LRV': 'ignored' });
    const everything = path.join(worker.configDir, 'nas-everything');
    await configure(worker, [folder('nas', path.join(worker.configDir, 'nas')), { ...folder('all', everything, 1), config: { root: everything, preset: 'card_mirror', folder_template: LAYOUT_PRESETS.card_mirror.folderTemplate, copy_all_files: true } }]);

    const second = await importCard(worker, 'drop-support');
    expect(logOf(worker, second.id)).toContain('info: Scanned 7 files: 0 new, 5 for new exporters, 0 already imported, 2 ignored, 1 support files to copy, 0 unreadable');
    expect([statusOf(worker, second.id)['GOPR0005.LRV'], (await tree(everything)).some((p) => p.endsWith(' support/DCIM/100MSDCF/GOPR0005.LRV'))]).toEqual(['ignored', true]);
  });

  it('lists a file no exporter takes once: the first job has its row, a later job counts it as skipped with none (406, R347)', async () => {
    await configure(worker, [folder('only', path.join(worker.configDir, 'only-photos'), 0, 'photos-only')]);
    const first = await importCard(worker, 'drop-untaken');
    expect(first).toMatchObject({ status: 'success', files_done: 1, files_skipped: 1, audio: 1 });
    expect(statusOf(worker, first.id)).toEqual({ 'IMG_0001.JPG': 'imported', 'TAKE_0001.WAV': 'skipped' });
    expect(filesOf(worker, first.id).find((f) => f.relpath === 'TAKE_0001.WAV')?.reason).toBe('not_taken');

    const second = await importCard(worker, 'drop-untaken');
    expect(second).toMatchObject({ status: 'success', files_total: 0, files_done: 0, files_skipped: 2 });
    expect(statusOf(worker, second.id)).toEqual({});
  });

  it('lists the file again, as a file to import, once an exporter that takes audio is added (406)', async () => {
    const everything = path.join(worker.configDir, 'untaken-everything');
    await configure(worker, [folder('only', path.join(worker.configDir, 'only-photos'), 0, 'photos-only'), folder('all', everything, 1)]);
    const third = await importCard(worker, 'drop-untaken');
    expect(statusOf(worker, third.id)).toMatchObject({ 'TAKE_0001.WAV': 'imported' });
  });

  it('never imports a renamed file again, moved into a subfolder or not (R345)', async () => {
    const nas = path.join(worker.configDir, 'nas');
    await importCard(worker, 'drop-moved');
    const copies = await tree(nas);
    await mkdir(path.join(folders, 'moved', 'Trip'));
    await rename(path.join(folders, 'moved', 'IMG_0001.JPG'), path.join(folders, 'moved', 'Trip', 'Day 1.JPG'));

    const second = await importCard(worker, 'drop-moved');
    expect(second).toMatchObject({ status: 'success', files_total: 0, files_done: 0, files_skipped: 1 });
    expect(statusOf(worker, second.id)).toEqual({});
    expect(await tree(nas)).toEqual(copies);
  });
});

describe('an upload (R238–R255)', () => {
  const BROWSER = 'c'.repeat(32);
  const VOLUME = uploadVolumeId(BROWSER);
  const MTIME = Date.UTC(2026, 9, 24, 8, 0, 0);
  let worker: TestWorker;
  let photos: string;
  let nas: string;

  /** A picked photo: its bytes and their XXH128, as the browser hashes them. */
  interface Photo {
    bytes: Buffer;
    xxh128: string;
  }

  async function photo(name: string, tags: Record<string, string>): Promise<Photo> {
    const file = path.join(photos, name);
    await writeTinyJpeg(file, tags);
    return { bytes: await readFile(file), xxh128: (await hashFile(file)).xxh128 };
  }

  const entry = (n: number, relpath: string, p: Photo, mtime = MTIME): ManifestFile => ({
    n,
    relpath,
    size: p.bytes.length,
    mtime,
    xxh128: p.xxh128,
  });

  /**
   * Task 77's create sequence over the worker's registry: classify against the card's history,
   * register, attach the device, queue the job, track it and bind it.
   */
  async function create(files: ManifestFile[]): Promise<{ jobId: number; check: UploadCheck }> {
    const { extensions, exporters } = resolveSettings(worker.settings.get(), null);
    const check = classifyManifest(worker.db, VOLUME, files, extensions, exporters.map((i) => i.id));
    worker.uploads.register(VOLUME, { card: { id: BROWSER, name: 'iPhone · Safari' }, files }, check.send);
    const info = { id: VOLUME, sourceKind: 'upload' as const, sourceInstance: 'upload', label: 'iPhone · Safari', model: 'Upload', fstype: 'upload' };
    worker.devices.attach(info, new UploadSource(worker.uploads), 'Upload');
    const jobId = await worker.queue.enqueue(VOLUME, 'manual');
    worker.devices.jobStarted(VOLUME, jobId);
    worker.uploads.bind(VOLUME, jobId);
    return { jobId, check };
  }

  async function receivingStarts(jobId: number): Promise<void> {
    await vi.waitFor(() => expect(worker.uploads.offsets(jobId).phase).toBe('receiving'), { timeout: 10_000, interval: 20 });
  }

  /** Sends file `n` in chunks of at most `chunk` bytes, one after the other, as the browser does. */
  function send(jobId: number, n: number, p: Photo, chunk = p.bytes.length): Promise<unknown> {
    const starts = Array.from({ length: Math.ceil(p.bytes.length / chunk) }, (_, i) => i * chunk);
    return starts.reduce<Promise<unknown>>(
      (previous, start) =>
        previous.then(() => {
          const end = Math.min(start + chunk, p.bytes.length) - 1;
          const range = { start, end, total: p.bytes.length };
          return worker.uploads.appendChunk(jobId, n, range, Readable.from([p.bytes.subarray(start, end + 1)]));
        }),
      Promise.resolve(),
    );
  }

  const rowsOf = (jobId: number) =>
    filesOf(worker, jobId).map((f) => ({ relpath: f.relpath, status: f.status, reason: f.reason, previous_job_id: f.previous_job_id }));

  let a: Photo;
  let b: Photo;

  beforeAll(async () => {
    photos = await mkdtemp(path.join(tmpdir(), 'aim-upload-photos-'));
    a = await photo('a.jpg', { DateTimeOriginal: '2026:10:23 14:30:01' });
    b = await photo('b.jpg', { DateTimeOriginal: '2026:10:23 14:30:02' });
    // No source of its own: only the upload source the worker always has.
    worker = await startWorker({ sources: [] });
    nas = path.join(worker.configDir, 'nas');
    await configure(worker, [folder('nas', nas)]);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(photos, { recursive: true, force: true });
  });

  it('receives the files in chunks, then exports them as a camera download is (R244, R251a)', async () => {
    const spy = vi.spyOn(worker.queue, 'updateView');
    const third = Math.ceil(a.bytes.length / 3);
    let patches: Array<Partial<JobView>> = [];
    let first: JobRow;
    try {
      const { jobId, check } = await create([entry(0, 'IMG_0001.JPG', a), entry(1, 'DCIM/IMG_0002.JPG', b)]);
      expect(check.send).toEqual([0, 1]);
      await receivingStarts(jobId);
      await send(jobId, 0, a, third);
      await send(jobId, 1, b);
      first = await worker.finishedJob(VOLUME);
      patches = spy.mock.calls.filter(([id]) => id === jobId).map(([, patch]) => patch);
    } finally {
      spy.mockRestore();
    }

    expect(first).toMatchObject({ status: 'success', files_total: 2, files_done: 2 });
    expect(await tree(nas)).toEqual(['2026/2026-10-23/IMG_0001.JPG', '2026/2026-10-23/IMG_0002.JPG']);
    expect(existsSync(path.join(worker.configDir, 'work', String(first.id)))).toBe(false);
    // The rows carry the hashes the browser sent (in relpath order), which a later upload looks up.
    expect(filesOf(worker, first.id).map((f) => f.checksum)).toEqual([b.xxh128, a.xxh128]);

    // Received bytes drive the progress, chunk by chunk, and never pass the total.
    const from = patches.findIndex((p) => p.phase === 'receiving');
    const to = patches.findIndex((p) => p.phase === 'reading_dates');
    expect(from).toBeGreaterThan(-1);
    const done = patches.slice(from, to).flatMap((p) => (p.bytes_done === undefined ? [] : [p.bytes_done]));
    expect([...new Set(done)]).toEqual([third, 2 * third, a.bytes.length, a.bytes.length + b.bytes.length]);
    const views = patches.map((_, i) => Object.assign({}, ...patches.slice(0, i + 1)) as Partial<JobView>);
    expect(views.filter((v) => (v.bytes_done ?? 0) > (v.bytes_total ?? 0))).toEqual([]);

    // The row lasts as long as the job; the registry lets the upload go.
    expect(worker.devices.get(VOLUME)).toBeUndefined();
    expect(worker.uploads.entries()).toEqual([]);
  });

  it('sends nothing for the same photos under new names and times, nor for a type it ignores (R253)', async () => {
    // Its own earlier import (SW-B-13): no other case's job or copies are needed.
    const e = await photo('e.jpg', { DateTimeOriginal: '2026:10:24 10:00:00' });
    const g = await photo('g.jpg', { DateTimeOriginal: '2026:10:24 10:00:01' });
    const earlier = await create([entry(0, 'Old/IMG_8001.JPG', e), entry(1, 'Old/IMG_8002.JPG', g)]);
    await receivingStarts(earlier.jobId);
    await send(earlier.jobId, 0, e);
    await send(earlier.jobId, 1, g);
    expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: earlier.jobId, status: 'success', files_done: 2 });
    const copies = (await tree(nas)).length;

    const later = MTIME + 86_400_000;
    const files = [
      entry(0, 'Camera/IMG_9001.JPG', e, later),
      entry(1, 'Camera/IMG_9002.JPG', g, later),
      { n: 2, relpath: 'Camera/notes.txt', size: 4, mtime: later, xxh128: '0'.repeat(32) },
    ];
    const { jobId, check } = await create(files);
    expect(check).toEqual({
      send: [],
      skipped: [
        { n: 0, job_id: earlier.jobId },
        { n: 1, job_id: earlier.jobId },
      ],
      ignored: [{ n: 2, reason: 'file_type' }],
      bytes_to_send: 0,
    });

    const job = await worker.finishedJob(VOLUME);
    expect(job).toMatchObject({ id: jobId, status: 'success', files_done: 0, files_skipped: 2, files_ignored: 1 });
    expect(rowsOf(jobId)).toEqual([
      { relpath: 'Camera/IMG_9001.JPG', status: 'skipped', reason: 'already_imported', previous_job_id: earlier.jobId },
      { relpath: 'Camera/IMG_9002.JPG', status: 'skipped', reason: 'already_imported', previous_job_id: earlier.jobId },
      { relpath: 'Camera/notes.txt', status: 'ignored', reason: 'file_type', previous_job_id: null },
    ]);
    expect(await tree(nas)).toHaveLength(copies);
  });

  it('goes on without a file the browser finished without, which is failed / not received', async () => {
    const c = await photo('c.jpg', { DateTimeOriginal: '2026:10:25 09:00:00' });
    const d = await photo('d.jpg', { DateTimeOriginal: '2026:10:25 09:00:01' });
    const { jobId } = await create([entry(0, 'IMG_0003.JPG', c), entry(1, 'IMG_0004.JPG', d)]);
    await receivingStarts(jobId);
    await send(jobId, 0, c);
    worker.uploads.finish(jobId);

    const job = await worker.finishedJob(VOLUME);
    expect(job).toMatchObject({ status: 'partial', files_done: 1, files_failed: 1 });
    expect(rowsOf(jobId)).toEqual([
      { relpath: 'IMG_0003.JPG', status: 'imported', reason: null, previous_job_id: null },
      { relpath: 'IMG_0004.JPG', status: 'failed', reason: 'not_received', previous_job_id: null },
    ]);
  });

  /** A picked non-photo file (a sidecar): its bytes and their XXH128. */
  async function text(name: string, body: string): Promise<Photo> {
    const file = path.join(photos, name);
    await writeFile(file, body);
    return { bytes: await readFile(file), xxh128: (await hashFile(file)).xxh128 };
  }

  /** The `nas` folder as the other cases have it, restored after a case that gave it `sidecars`. */
  const restoreNas = (): Promise<void> => configure(worker, [folder('nas', nas)]);

  it('sends a sidecar with its RAW and copies it beside the RAW as a card import does (D15, R254)', async () => {
    const raw = await photo('raw1.jpg', { DateTimeOriginal: '2026:10:29 10:00:00' });
    const xmp = await text('IMG_0020.xmp', '<x:xmpmeta><rdf:Description xmp:Rating="5"/></x:xmpmeta>');
    const root = path.join(worker.configDir, 'nas-upload-sidecar');
    await configure(worker, [{ ...folder('nas', root), config: { root, sidecars: true } }]);
    try {
      const { jobId, check } = await create([entry(0, 'Trip/IMG_0020.CR2', raw), entry(1, 'Trip/IMG_0020.xmp', xmp)]);
      expect(check.send).toEqual([0, 1]);
      await receivingStarts(jobId);
      // The sidecar first, as two parallel sends may land it: it waits for its RAW's place.
      await Promise.all([send(jobId, 1, xmp), send(jobId, 0, raw)]);

      const job = await worker.finishedJob(VOLUME);
      expect(job).toMatchObject({ id: jobId, status: 'success', files_done: 1, files_failed: 0 });
      expect(rowsOf(jobId)).toEqual([
        { relpath: 'Trip/IMG_0020.CR2', status: 'imported', reason: null, previous_job_id: null },
        { relpath: 'Trip/IMG_0020.xmp', status: 'ignored', reason: 'sidecar', previous_job_id: null },
      ]);
      const copies = await tree(root);
      expect(copies.map((p) => path.posix.basename(p))).toEqual(['IMG_0020.CR2', 'IMG_0020.xmp']);
      expect(new Set(copies.map((p) => path.posix.dirname(p))).size).toBe(1); // beside it
      expect((await readFile(path.join(root, copies[1]!))).equals(xmp.bytes)).toBe(true);
      expect(logOf(worker, jobId).filter((line) => line.includes('Sidecar'))).toEqual([]);
      const placed = worker.db.select().from(sidecarCopies).where(eq(sidecarCopies.job_id, jobId)).all();
      expect(placed).toEqual([
        {
          volume_id: VOLUME,
          relpath: 'Trip/IMG_0020.xmp',
          size: xmp.bytes.length,
          mtime: MTIME,
          exporter_id: 'nas',
          job_id: jobId,
          copied_at: expect.any(String),
          // Where it was placed and the hash it was written with, so a later step can look again (R869); a Folder's identity is its location (R870).
          location: path.join(root, copies[1]!),
          xxh128: expect.stringMatching(/^[0-9a-f]{32}$/),
          destination: null,
        },
      ]);
    } finally {
      await restoreNas();
    }
  });

  it('copies no sidecar to a destination that does not take them, though the browser sent it, as a card’s is (R26)', async () => {
    const photoBytes = await photo('raw2.jpg', { DateTimeOriginal: '2026:10:29 11:00:00' });
    const xmp = await text('IMG_0021.xmp', '<x:xmpmeta/>');
    const { jobId } = await create([entry(0, 'IMG_0021.JPG', photoBytes), entry(1, 'IMG_0021.xmp', xmp)]);
    await receivingStarts(jobId);
    await Promise.all([send(jobId, 0, photoBytes), send(jobId, 1, xmp)]);

    expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'success', files_done: 1 });
    expect(rowsOf(jobId)[1]).toEqual({ relpath: 'IMG_0021.xmp', status: 'ignored', reason: 'sidecar', previous_job_id: null });
    expect((await tree(nas)).filter((p) => p.endsWith('.xmp'))).toEqual([]);
  });

  it('goes on without a sidecar the browser finished without: the RAW is imported, the sidecar is logged', async () => {
    const raw = await photo('raw3.jpg', { DateTimeOriginal: '2026:10:29 12:00:00' });
    const xmp = await text('IMG_0022.xmp', '<x:xmpmeta/>');
    const root = path.join(worker.configDir, 'nas-upload-sidecar-late');
    await configure(worker, [{ ...folder('nas', root), config: { root, sidecars: true } }]);
    try {
      const { jobId } = await create([entry(0, 'IMG_0022.CR2', raw), entry(1, 'IMG_0022.xmp', xmp)]);
      await receivingStarts(jobId);
      await send(jobId, 0, raw);
      worker.uploads.finish(jobId);

      expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'success', files_done: 1 });
      expect((await tree(root)).map((p) => path.posix.basename(p))).toEqual(['IMG_0022.CR2']);
      expect(logOf(worker, jobId).some((line) => line.includes('Sidecar IMG_0022.xmp not downloaded'))).toBe(true);
    } finally {
      await restoreNas();
    }
  });

  /** The work dir of an upload's job, where each file lands under its own number (R255). */
  const workOf = (jobId: number, n: number, ...segments: string[]): string => path.join(worker.configDir, 'work', String(jobId), String(n), ...segments);

  describe('a P2 clip with its essential audio channel (R860, R861)', { timeout: 30_000 }, () => {
    const CLIP = 'CONTENTS/VIDEO/0001AB.MXF';
    const AUDIO = 'CONTENTS/AUDIO/0001AB00.MXF';
    const root = (): string => path.join(worker.configDir, 'nas-upload-p2');
    let clip: Photo;
    let channel: Photo;
    let n = 0;

    /** A fresh clip and channel per case: the card knows the earlier cases' bytes by their hash. */
    const p2 = async (): Promise<ManifestFile[]> => {
      n += 1;
      clip = await text(`0001AB-${n}.MXF`, `video essence of clip ${n}`);
      channel = await text(`0001AB00-${n}.MXF`, `audio channel 1 of clip ${n}`);
      return [entry(0, CLIP, clip, MTIME + n * 60_000), entry(1, AUDIO, channel, MTIME + n * 60_000)];
    };

    beforeEach(() => configure(worker, [{ ...folder('nas', root()), config: { root: root(), sidecars: false } }]));
    afterEach(async () => {
      await rm(root(), { recursive: true, force: true });
      await restoreNas();
    });

    it('sends the audio channel with the clip and copies it with the option off, as a card’s is', async () => {
      const { jobId, check } = await create(await p2());
      expect(check.send).toEqual([0, 1]);
      await receivingStarts(jobId);
      await Promise.all([send(jobId, 1, channel), send(jobId, 0, clip)]);

      expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'success', files_done: 1, files_failed: 0 });
      expect((await tree(root())).map((p) => path.posix.basename(p))).toEqual(['0001AB.MXF', '0001AB00.MXF']);
    });

    it('fails the clip, never a success, when the channel did not arrive: the browser finished without it', async () => {
      const { jobId } = await create(await p2());
      await receivingStarts(jobId);
      await send(jobId, 0, clip);
      worker.uploads.finish(jobId);

      const job = await worker.finishedJob(VOLUME);
      expect(job).toMatchObject({ id: jobId, status: 'failed', files_done: 0, files_failed: 1 });
      expect(rowsOf(jobId).find((r) => r.relpath === CLIP)).toMatchObject({ status: 'failed' });
      expect(rowsOf(jobId).find((r) => r.relpath === AUDIO)).toMatchObject({ status: 'ignored', reason: 'sidecar' });
      expect(worker.db.select().from(exportResults).where(eq(exportResults.job_id, jobId)).all().map((r) => r.error)).toEqual([
        expect.stringContaining(`Sidecar ${AUDIO} not copied`),
      ]);
      expect(logOf(worker, jobId).some((line) => line.includes('Sidecar 0001AB00.MXF') || line.includes(`Sidecar ${AUDIO} not downloaded`))).toBe(true);
    });

    it('fails the clip the same way when the channel arrived but could not be placed beside it', async () => {
      const { jobId } = await create(await p2());
      await receivingStarts(jobId);
      // Its place is taken by a folder: the move is refused and logged, and the exporter finds no file there.
      await mkdir(workOf(jobId, 0, ...AUDIO.split('/')), { recursive: true });
      await Promise.all([send(jobId, 1, channel), send(jobId, 0, clip)]);

      const job = await worker.finishedJob(VOLUME);
      expect(job).toMatchObject({ id: jobId, status: 'failed', files_done: 0, files_failed: 1 });
      expect(rowsOf(jobId).find((r) => r.relpath === CLIP)).toMatchObject({ status: 'failed' });
      expect(rowsOf(jobId).find((r) => r.relpath === AUDIO)).toMatchObject({ status: 'ignored', reason: 'sidecar' });
      expect(worker.db.select().from(exportResults).where(eq(exportResults.job_id, jobId)).all().map((r) => r.error)).toEqual([
        expect.stringContaining(`Sidecar ${AUDIO} not copied`),
      ]);
      expect(logOf(worker, jobId).some((line) => line.startsWith('warn: Sidecar') && line.includes('not placed beside its file'))).toBe(true);
    });
  });

  it('fails two P2 clips of one path, never imports them without their audio, when the channels share a path too (R860, R881)', async () => {
    const root = path.join(worker.configDir, 'nas-upload-p2-same-path');
    await configure(worker, [{ ...folder('nas', root), config: { root, sidecars: false } }]);
    try {
      const clipA = await text('p2-same-a.MXF', 'video essence of the first card');
      const clipB = await text('p2-same-b.MXF', 'video essence of the second card, longer');
      const audioA = await text('p2-same-a00.MXF', 'audio channel of the first card');
      const audioB = await text('p2-same-b00.MXF', 'audio channel of the second card, longer');
      const CLIP = 'CONTENTS/VIDEO/0002AB.MXF';
      const AUDIO = 'CONTENTS/AUDIO/0002AB00.MXF';
      const { jobId, check } = await create([
        entry(0, CLIP, clipA, MTIME + 7_000_000),
        entry(1, AUDIO, audioA, MTIME + 7_000_000),
        entry(2, CLIP, clipB, MTIME + 8_000_000),
        entry(3, AUDIO, audioB, MTIME + 8_000_000),
      ]);
      expect(check.send).toEqual([0, 2]);
      await receivingStarts(jobId);
      await Promise.all([send(jobId, 0, clipA), send(jobId, 2, clipB)]);

      expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'failed', files_done: 0, files_failed: 2 });
      expect(rowsOf(jobId).filter((r) => r.status === 'failed').map((r) => r.relpath)).toEqual([CLIP, CLIP]);
      expect(rowsOf(jobId).filter((r) => r.relpath === AUDIO).map((r) => r.status)).toEqual(['ignored', 'ignored']);
      expect(worker.db.select().from(exportResults).where(eq(exportResults.job_id, jobId)).all().map((r) => r.error)).toEqual([
        expect.stringContaining(`Sidecar ${AUDIO} not copied`),
        expect.stringContaining(`Sidecar ${AUDIO} not copied`),
      ]);
      expect(logOf(worker, jobId).some((line) => line.includes(AUDIO) && line.includes('more than once') && line.includes('its clips fail without it'))).toBe(true);
    } finally {
      await restoreNas();
    }
  });

  it('sends no sidecar when only one of two clips of one path has one: it cannot be told whose it is (D50)', async () => {
    const rawA = await photo('rawE.jpg', { DateTimeOriginal: '2026:11:01 09:00:00' });
    const rawB = await photo('rawF.jpg', { DateTimeOriginal: '2026:11:01 09:00:01' });
    const xmp = await text('E-IMG_0003.xmp', '<x:xmpmeta>edits of one of them</x:xmpmeta>');
    const root = path.join(worker.configDir, 'nas-upload-one-sided');
    await configure(worker, [{ ...folder('nas', root), config: { root, sidecars: true } }]);
    try {
      const { jobId, check } = await create([
        entry(0, 'IMG_0003.CR2', rawA, MTIME + 9_000_000),
        entry(1, 'IMG_0003.xmp', xmp, MTIME + 9_000_000),
        entry(2, 'IMG_0003.CR2', rawB, MTIME + 9_100_000),
      ]);
      expect(check.send).toEqual([0, 2]);
      await receivingStarts(jobId);
      await Promise.all([send(jobId, 0, rawA), send(jobId, 2, rawB)]);

      expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'success', files_done: 2 });
      expect((await tree(root)).filter((p) => p.endsWith('.xmp'))).toEqual([]);
      expect(logOf(worker, jobId).some((line) => line.includes('IMG_0003.xmp') && line.includes('more than once'))).toBe(true);
    } finally {
      await restoreNas();
    }
  });

  it('sends no sidecar for a clip path the pick holds twice when one of the twins was imported by an earlier job (D50, R882)', async () => {
    const rawA = await photo('rawG.jpg', { DateTimeOriginal: '2026:11:02 09:00:00' });
    const rawB = await photo('rawH.jpg', { DateTimeOriginal: '2026:11:02 09:00:01' });
    const xmp = await text('G-IMG_0004.xmp', '<x:xmpmeta>edits of one of them</x:xmpmeta>');
    const root = path.join(worker.configDir, 'nas-upload-imported-twin');
    await configure(worker, [{ ...folder('nas', root), config: { root, sidecars: true } }]);
    try {
      const earlier = await create([entry(0, 'IMG_0004.CR2', rawA, MTIME + 11_000_000)]);
      await receivingStarts(earlier.jobId);
      await send(earlier.jobId, 0, rawA);
      expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: earlier.jobId, status: 'success', files_done: 1 });

      // The same path again: the first twin is the earlier job's file, the second is new, and the one .xmp could be either's.
      const { jobId, check } = await create([
        entry(0, 'IMG_0004.CR2', rawA, MTIME + 11_000_000),
        entry(1, 'IMG_0004.CR2', rawB, MTIME + 11_100_000),
        entry(2, 'IMG_0004.xmp', xmp, MTIME + 11_100_000),
      ]);
      expect(check.send).toEqual([1]);
      expect(check.ignored).toEqual([{ n: 2, reason: 'same_path' }]);
      await receivingStarts(jobId);
      await send(jobId, 1, rawB);

      expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'success', files_done: 1 });
      expect((await tree(root)).filter((p) => p.endsWith('.xmp'))).toEqual([]);
      expect(logOf(worker, jobId).some((line) => line.includes('IMG_0004.xmp') && line.includes('more than once'))).toBe(true);
    } finally {
      await restoreNas();
    }
  });

  it('fails both clips of one path when only one of them has its essential audio channel: it cannot be told whose it is (R860, R881)', async () => {
    const root = path.join(worker.configDir, 'nas-upload-p2-one-sided');
    await configure(worker, [{ ...folder('nas', root), config: { root, sidecars: false } }]);
    try {
      const clipA = await text('p2-one-a.MXF', 'video essence of the first card');
      const clipB = await text('p2-one-b.MXF', 'video essence of the second card, longer');
      const audioA = await text('p2-one-a00.MXF', 'audio channel of the first card');
      const CLIP = 'CONTENTS/VIDEO/0003AB.MXF';
      const AUDIO = 'CONTENTS/AUDIO/0003AB00.MXF';
      const { jobId, check } = await create([
        entry(0, CLIP, clipA, MTIME + 10_000_000),
        entry(1, AUDIO, audioA, MTIME + 10_000_000),
        entry(2, CLIP, clipB, MTIME + 11_000_000),
      ]);
      expect(check.send).toEqual([0, 2]);
      await receivingStarts(jobId);
      await Promise.all([send(jobId, 0, clipA), send(jobId, 2, clipB)]);

      expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'failed', files_done: 0, files_failed: 2 });
      expect(worker.db.select().from(exportResults).where(eq(exportResults.job_id, jobId)).all().map((r) => r.error)).toEqual([
        expect.stringContaining(`Sidecar ${AUDIO} not copied`),
        expect.stringContaining(`Sidecar ${AUDIO} not copied`),
      ]);
      expect(logOf(worker, jobId).some((line) => line.includes(AUDIO) && line.includes('its clips fail without it'))).toBe(true);
    } finally {
      await restoreNas();
    }
  });

  it('logs an optional sidecar that could not be placed and still imports its RAW (the placement’s catch path)', async () => {
    const raw = await photo('raw4.jpg', { DateTimeOriginal: '2026:10:30 09:00:00' });
    const xmp = await text('IMG_0030.xmp', '<x:xmpmeta/>');
    const root = path.join(worker.configDir, 'nas-upload-sidecar-blocked');
    await configure(worker, [{ ...folder('nas', root), config: { root, sidecars: true } }]);
    try {
      const { jobId } = await create([entry(0, 'IMG_0030.CR2', raw), entry(1, 'IMG_0030.xmp', xmp)]);
      await receivingStarts(jobId);
      await mkdir(workOf(jobId, 0, 'IMG_0030.xmp'), { recursive: true });
      await Promise.all([send(jobId, 1, xmp), send(jobId, 0, raw)]);

      expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'success', files_done: 1, files_failed: 0 });
      expect((await tree(root)).map((p) => path.posix.basename(p))).toEqual(['IMG_0030.CR2']);
      expect(logOf(worker, jobId).some((line) => line.startsWith('warn: Sidecar IMG_0030.xmp not placed beside its file'))).toBe(true);
    } finally {
      await restoreNas();
    }
  });

  it('gives each of two same-named RAW + XMP pairs from different folders its own sidecar (R255)', async () => {
    const rawA = await photo('rawA.jpg', { DateTimeOriginal: '2026:10:31 09:00:00' });
    const rawB = await photo('rawB.jpg', { DateTimeOriginal: '2026:10:31 09:00:01' });
    const xmpA = await text('A-IMG_0001.xmp', '<x:xmpmeta>edits of A</x:xmpmeta>');
    const xmpB = await text('B-IMG_0001.xmp', '<x:xmpmeta>edits of B, longer</x:xmpmeta>');
    const root = path.join(worker.configDir, 'nas-upload-pairs');
    await configure(worker, [{ ...folder('nas', root), config: { root, sidecars: true } }]);
    try {
      const { jobId, check } = await create([
        entry(0, 'A/IMG_0001.CR2', rawA),
        entry(1, 'A/IMG_0001.xmp', xmpA),
        entry(2, 'B/IMG_0001.CR2', rawB),
        entry(3, 'B/IMG_0001.xmp', xmpB),
      ]);
      expect(check.send).toEqual([0, 1, 2, 3]);
      await receivingStarts(jobId);
      await Promise.all([send(jobId, 3, xmpB), send(jobId, 1, xmpA), send(jobId, 2, rawB), send(jobId, 0, rawA)]);

      expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'success', files_done: 2 });
      const copies = await tree(root);
      expect(copies).toHaveLength(4);
      // Each RAW's copy has the sidecar of its own name beside it (the second pair takes `_1`), holding its own bytes.
      const raws = copies.filter((p) => p.endsWith('.CR2'));
      expect(raws).toHaveLength(2);
      for (const p of raws) {
        const mine = (await readFile(path.join(root, p))).equals(rawA.bytes) ? xmpA : xmpB;
        const beside = p.replace(/\.CR2$/, '.xmp');
        expect(copies).toContain(beside);
        expect((await readFile(path.join(root, beside))).equals(mine.bytes)).toBe(true);
      }
    } finally {
      await restoreNas();
    }
  });

  it('pairs no sidecar when two picked files have the same path: it cannot be told which clip is whose, and says so', async () => {
    const rawA = await photo('rawC.jpg', { DateTimeOriginal: '2026:10:31 10:00:00' });
    const rawB = await photo('rawD.jpg', { DateTimeOriginal: '2026:10:31 10:00:01' });
    const xmpA = await text('C-IMG_0002.xmp', '<x:xmpmeta>edits of the first</x:xmpmeta>');
    const xmpB = await text('D-IMG_0002.xmp', '<x:xmpmeta>edits of the second, longer</x:xmpmeta>');
    const root = path.join(worker.configDir, 'nas-upload-same-path');
    await configure(worker, [{ ...folder('nas', root), config: { root, sidecars: true } }]);
    try {
      const { jobId, check } = await create([
        entry(0, 'IMG_0002.CR2', rawA),
        entry(1, 'IMG_0002.xmp', xmpA, MTIME + 1000),
        entry(2, 'IMG_0002.CR2', rawB, MTIME + 2000),
        entry(3, 'IMG_0002.xmp', xmpB, MTIME + 3000),
      ]);
      expect(check.send).toEqual([0, 2]);
      await receivingStarts(jobId);
      await Promise.all([send(jobId, 0, rawA), send(jobId, 2, rawB)]);

      expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'success', files_done: 2 });
      expect((await tree(root)).filter((p) => p.endsWith('.xmp'))).toEqual([]);
      expect(logOf(worker, jobId).some((line) => line.includes('IMG_0002.xmp') && line.includes('more than once'))).toBe(true);
    } finally {
      await restoreNas();
    }
  });

  it('receives two picked files with one name and exports both (R255)', async () => {
    const f = await photo('f.jpg', { DateTimeOriginal: '2026:10:27 09:00:00', Model: 'iPhone 15' });
    const g = await photo('g.jpg', { DateTimeOriginal: '2026:10:27 09:00:00', Model: 'iPhone 16' });
    const { jobId } = await create([entry(0, 'IMG_0001.JPG', f), entry(1, 'IMG_0001.JPG', g, MTIME + 1000)]);
    await receivingStarts(jobId);
    await Promise.all([send(jobId, 0, f), send(jobId, 1, g)]);

    expect(await worker.finishedJob(VOLUME)).toMatchObject({ status: 'success', files_done: 2 });
    const exported = (await tree(nas)).filter((p) => p.startsWith('2026/2026-10-27/'));
    expect(exported).toHaveLength(2);
    const copies = await Promise.all(exported.map((p) => readFile(path.join(nas, ...p.split('/')))));
    expect(copies.map((bytes) => bytes.equals(f.bytes) || bytes.equals(g.bytes))).toEqual([true, true]);
    expect(copies[0].equals(copies[1])).toBe(false);
  });

  it('cancels a receiving job at once, discarding what arrived', async () => {
    const h = await photo('h.jpg', { DateTimeOriginal: '2026:10:28 09:00:00' });
    const { jobId } = await create([entry(0, 'IMG_0008.JPG', h)]);
    await receivingStarts(jobId);
    const half = Math.ceil(h.bytes.length / 2);
    const head = { start: 0, end: half - 1, total: h.bytes.length };
    await worker.uploads.appendChunk(jobId, 0, head, Readable.from([h.bytes.subarray(0, half)]));

    await worker.queue.cancel(jobId);
    expect(await worker.finishedJob(VOLUME)).toMatchObject({ id: jobId, status: 'cancelled' });
    expect(rowsOf(jobId)).toEqual([{ relpath: 'IMG_0008.JPG', status: 'cancelled', reason: null, previous_job_id: null }]);
    expect(existsSync(path.join(worker.configDir, 'work', String(jobId)))).toBe(false);
    const tail = { start: half, end: h.bytes.length - 1, total: h.bytes.length };
    await expect(worker.uploads.appendChunk(jobId, 0, tail, Readable.from([h.bytes.subarray(half)]))).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('keeps the manifest hash on the rows when no exporter hashes the files (R251a)', async () => {
    // An exporter that sends files on without reading them, so it computes no checksum.
    worker.plugins.register({
      pluginKind: 'exporter',
      typeId: 'remote',
      displayName: 'Remote',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        export: async function* (files: MediaFile[]) {
          for (const file of files) yield { file, status: 'done' as const };
        },
      }),
    });
    await configure(worker, [{ id: 'remote', type: 'remote', name: 'Remote', order: 0, config: {} }]);
    const i = await photo('i.jpg', { DateTimeOriginal: '2026:10:29 09:00:00' });
    const { jobId } = await create([entry(0, 'IMG_0009.JPG', i)]);
    await receivingStarts(jobId);
    await send(jobId, 0, i);

    expect(await worker.finishedJob(VOLUME)).toMatchObject({ status: 'success', files_done: 1 });
    expect(filesOf(worker, jobId).map((f) => f.checksum)).toEqual([i.xxh128]);
  });
});
