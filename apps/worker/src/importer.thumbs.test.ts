import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { importedFileExporters, importedFiles, jobFiles, jobLog, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { JobView } from '@aim/core/events';
import { thumbStorePath } from '@aim/core/media';
import type { ExportContext, ExporterType, FileResult } from '@aim/core/plugins';
import { writeTinyJpeg, writeTinyWav } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { folderExporter } from './exporters/folder.ts';
import type { FolderConfigSchema } from './exporters/folder.ts';
import { hashFile } from './hash.ts';
import { runImport } from './importer.ts';
import type { ImportDeps } from './importer.ts';
import { CancelToken, USER_CANCEL } from './jobs.ts';
import { thumbsForJob } from './thumbs.ts';
import type { ThumbFile } from './thumbs.ts';

// A pass-through spy, so a test can tell which files were read in full by `hashFile`, and by whom.
vi.mock('./hash.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hash.ts')>();
  return { ...actual, hashFile: vi.fn(actual.hashFile) };
});

/** What the thumbnails phase must do for a job: its place among the phases, what it keeps and what it leaves alone. */

const DCIM = 'DCIM/100TEST';
const OCT_23 = '2026:10:23 10:00:00';
const BODY = { Make: 'SONY', Model: 'ILCE-9M3', 'XMP-aux:SerialNumber': '3012345', DateTimeOriginal: OCT_23 };
const CARDS = ['order', 'failing', 'cut', 'again', 'dup', 'off', 'changed', 'mixed', 'carry'] as const;

const SIZE = 160;

/** Two photos of different content, DSC00001 and DSC00002, on the card `name`. */
async function writeTwo(fakeDir: string, name: string): Promise<void> {
  const dir = path.join(fakeDir, name, ...DCIM.split('/'));
  await mkdir(dir, { recursive: true });
  await writeTinyJpeg(path.join(dir, 'DSC00001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01', ImageDescription: `${name} one` });
  await writeTinyJpeg(path.join(dir, 'DSC00002.JPG'), { DateTimeOriginal: '2026:10:23 14:30:02', ImageDescription: `${name} two` });
}

let worker: TestWorker;
let tests = 0;

beforeAll(async () => {
  worker = await startWorker({
    prepare: async (fakeDir) => {
      for (const name of ['order', 'failing', 'cut', 'again']) await writeTwo(fakeDir, name); // NOSONAR S9382 fixture setup
      // A file and a byte-for-byte copy of it from one body, and a third of other content.
      const dup = path.join(fakeDir, 'dup', ...DCIM.split('/'));
      await mkdir(dup, { recursive: true });
      await writeTinyJpeg(path.join(dup, 'DSC00001.JPG'), { ...BODY, ImageDescription: 'dup one' });
      await cp(path.join(dup, 'DSC00001.JPG'), path.join(dup, 'DSC00002.JPG'), { preserveTimestamps: true });
      await writeTinyJpeg(path.join(dup, 'DSC00003.JPG'), { ...BODY, ImageDescription: 'dup three' });
      await mkdir(path.join(fakeDir, 'off', ...DCIM.split('/')), { recursive: true });
      await writeTinyJpeg(path.join(fakeDir, 'off', ...DCIM.split('/'), 'DSC00001.JPG'), { DateTimeOriginal: OCT_23, ImageDescription: 'off' });
      await mkdir(path.join(fakeDir, 'changed', ...DCIM.split('/')), { recursive: true });
      await writeTinyJpeg(path.join(fakeDir, 'changed', ...DCIM.split('/'), 'DSC00001.JPG'), { DateTimeOriginal: OCT_23, ImageDescription: 'changed' });
      await mkdir(path.join(fakeDir, 'carry', ...DCIM.split('/')), { recursive: true });
      await writeTinyJpeg(path.join(fakeDir, 'carry', ...DCIM.split('/'), 'DSC00001.JPG'), { DateTimeOriginal: OCT_23, ImageDescription: 'carry' });
      const mixed = path.join(fakeDir, 'mixed', ...DCIM.split('/'));
      await mkdir(mixed, { recursive: true });
      await writeTinyJpeg(path.join(mixed, 'DSC00001.JPG'), { DateTimeOriginal: OCT_23, ImageDescription: 'mixed' });
      await writeTinyWav(path.join(mixed, 'REC00001.WAV'));
    },
  });
  await worker.waitFor((s) => CARDS.every((name) => s.devices.some((d) => d.id === `fake-${name}` && d.state === 'waiting')), 15_000);
}, 60_000);

afterAll(async () => {
  await worker?.stop();
});

beforeEach(() => {
  tests += 1;
  vi.mocked(hashFile).mockClear();
});

const realHash = async (file: string): Promise<string> => {
  const actual = await vi.importActual<typeof import('./hash.ts')>('./hash.ts');
  return (await actual.hashFile(file)).xxh128;
};

interface Instance {
  id: string;
  type: string;
  name: string;
  order: number;
  config: Record<string, unknown>;
}

const folder = (id: string, root: string, type = 'folder', config: Record<string, unknown> = {}): Instance => ({ id, type, name: id, order: 0, config: { root, ...config } });

/** One enabled exporter set, auto-import off, `general` as given (thumbnails are on by default). */
function configure(exporters: Instance[], general: Record<string, unknown> = {}): void {
  const doc = { version: 1, general: { auto_import: false, ...general }, exporters: exporters.map((e) => ({ enabled: true, ...e })), notifiers: [] };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

const root = (name: string): string => path.join(worker.configDir, `${name}-${tests}`);

async function importCard(volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

/** "Forget this card": the dedupe rows go, the per-instance ones too; the copies stay. */
function forget(volumeId: string): void {
  worker.db.delete(importedFiles).where(eq(importedFiles.volume_id, volumeId)).run();
  worker.db.delete(importedFileExporters).where(eq(importedFileExporters.volume_id, volumeId)).run();
}

const rowsOf = (jobId: number) =>
  worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all().sort((a, b) => a.relpath!.localeCompare(b.relpath!));
const logOf = (jobId: number): string[] => worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => `${r.level}: ${r.line}`);

/** Every thumbnail in the store, as POSIX paths below `thumbs/by-checksum`. */
async function storeNow(): Promise<string[]> {
  const entries = await readdir(path.join(worker.configDir, 'thumbs', 'by-checksum'), { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(path.join(worker.configDir, 'thumbs', 'by-checksum'), path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

/** The dependencies a job needs, as the worker wires them but for what `extra` replaces. */
function depsOf(extra: Partial<ImportDeps> = {}): ImportDeps {
  return {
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
}

/** The thumbnail step as the worker wires it. */
const realThumbs: NonNullable<ImportDeps['makeThumbs']> = (jobId, files, opts) =>
  thumbsForJob({ db: worker.db, bus: worker.bus, configDir: worker.configDir, size: opts.size, signal: opts.signal, onDone: opts.onDone }, jobId, files);

/** Runs a job of `volumeId` here, under `token`, in a row of its own. */
async function run(deps: ImportDeps, volumeId: string, token = new CancelToken()): Promise<{ id: number; status: string }> {
  const { id } = worker.db.insert(jobs).values({ volume_id: volumeId, trigger: 'manual', status: 'running' }).returning({ id: jobs.id }).get();
  return { id, status: await runImport(deps, { id, volumeId, trigger: 'manual' }, token) };
}

/** The folder exporter under another type id, with `onFile` told of each result once it is yielded. */
function watched(typeId: string, hooks: { start?: () => void; after?: (r: FileResult, ctx: ExportContext) => void }): ExporterType<typeof FolderConfigSchema> {
  return {
    ...folderExporter,
    typeId,
    create: (id, config) => {
      const inner = folderExporter.create(id, config);
      return {
        ...inner,
        export: async function* (files, ctx) {
          hooks.start?.();
          for await (const r of inner.export(files, ctx)) {
            yield r;
            hooks.after?.(r, ctx);
          }
        },
      };
    },
  };
}

describe('the thumbnails phase', { timeout: 20_000 }, () => {
  it('runs right after the dates and before the duplicate check and the first exporter, counting its files up', async () => {
    const timeline: string[] = [];
    const patches: Array<Partial<JobView>> = [];
    const original = worker.queue.updateView.bind(worker.queue);
    const spy = vi.spyOn(worker.queue, 'updateView').mockImplementation((id, patch) => {
      patches.push(patch);
      if (patch.phase !== undefined) timeline.push(patch.phase);
      if (patch.thumbs !== undefined) timeline.push(`${patch.thumbs.done}/${patch.thumbs.total}`);
      original(id, patch);
    });
    worker.plugins.register(watched(`timed-${tests}`, { start: () => timeline.push('export') }));
    configure([folder('nas', root('nas-order'), `timed-${tests}`)]);
    let job: JobRow;
    try {
      job = await importCard('fake-order');
    } finally {
      spy.mockRestore();
    }

    expect(job.status).toBe('success');
    expect(timeline.slice(timeline.indexOf('reading_dates'), timeline.indexOf('reading_dates') + 7)).toEqual(['reading_dates', 'making_thumbnails', '0/2', '1/2', '2/2', 'copying', 'export']);
    // The next phase's patch takes the count off the view.
    const copying = patches.find((p) => p.phase === 'copying');
    expect(copying).toHaveProperty('thumbs', undefined);
    // The checksums the phase read are on the rows, as the dedupe index and a later import compare them.
    const rows = rowsOf(job.id);
    const sums = await Promise.all(['DSC00001.JPG', 'DSC00002.JPG'].map((name) => realHash(path.join(worker.fakeDir, 'order', ...DCIM.split('/'), name))));
    expect(rows.map((r) => [r.thumb, r.checksum])).toEqual(sums.map((sum) => [SIZE, sum]));
    expect(await storeNow()).toEqual(expect.arrayContaining(sums.map((sum) => `${SIZE}/${sum.slice(0, 2)}/${sum}.webp`)));
    expect(logOf(job.id)).toContain('info: Made 2 of 2 thumbnails');
  });

  it('keeps the thumbnails and the rows’ flags when an exporter fails', async () => {
    const failing: ExporterType = {
      pluginKind: 'exporter',
      typeId: `failing-${tests}`,
      displayName: 'Failing',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        export: async function* (files) {
          for (const file of files) yield { file, status: 'failed' as const, error: 'disk full' };
        },
      }),
    };
    worker.plugins.register(failing);
    configure([folder('nas', root('nas-failing'), `failing-${tests}`)]);

    const job = await importCard('fake-failing');

    expect(['partial', 'failed']).toContain(job.status);
    const rows = rowsOf(job.id);
    expect(rows.map((r) => [r.status, r.thumb])).toEqual([['failed', SIZE], ['failed', SIZE]]);
    for (const row of rows) expect(existsSync(thumbStorePath(worker.configDir, SIZE, row.checksum!))).toBe(true);
  });

  it.each([
    ['a cancel', USER_CANCEL, 'cancelled'],
    ['a pulled card', 'Device removed', 'failed'],
  ])('keeps the thumbnails and the rows’ flags when %s comes after the phase', async (_name, reason, status) => {
    const token = new CancelToken();
    worker.plugins.register(watched(`cut-${tests}`, { after: () => token.cancel(reason) }));
    forget('fake-cut');
    configure([folder('nas', root('nas-cut'), `cut-${tests}`)]);

    const job = await run(depsOf({ makeThumbs: realThumbs }), 'fake-cut', token);

    expect(job.status).toBe(status);
    const rows = rowsOf(job.id);
    expect(rows.map((r) => r.status).sort((a, b) => a!.localeCompare(b!))).toEqual(['cancelled', 'imported']);
    expect(rows.map((r) => r.thumb)).toEqual([SIZE, SIZE]);
    for (const row of rows) expect(existsSync(thumbStorePath(worker.configDir, SIZE, row.checksum!))).toBe(true);
  });

  it('stops with a cancel that comes while it runs, and leaves the thumbnails made', async () => {
    const token = new CancelToken();
    let aborted: boolean | undefined;
    const reached: string[] = [];
    forget('fake-cut');
    configure([folder('nas', root('nas-cut-mid'), 'folder')]);
    const makeThumbs: NonNullable<ImportDeps['makeThumbs']> = async (jobId, files, opts) => {
      reached.push(...files.map((f) => f.relpath));
      const result = await realThumbs(jobId, files.slice(0, 1), opts);
      token.cancel(USER_CANCEL);
      aborted = opts.signal.aborted;
      return result;
    };

    const job = await run(depsOf({ makeThumbs }), 'fake-cut', token);

    expect(job.status).toBe('cancelled');
    expect(reached).toHaveLength(2);
    expect(rowsOf(job.id).map((r) => r.thumb)).toEqual([SIZE, 0]);
    // Nothing was copied.
    expect(existsSync(root('nas-cut-mid'))).toBe(false);
    expect(aborted).toBe(true);
  });

  it('gives a file skipped as already at the destination its thumbnail and checksum too', async () => {
    const nas = root('nas-again');
    configure([folder('nas', nas)]);
    const first = await importCard('fake-again');
    expect(first.status).toBe('success');
    forget('fake-again');

    const second = await importCard('fake-again');

    const rows = rowsOf(second.id);
    expect(rows.map((r) => [r.status, r.reason, r.thumb])).toEqual([['skipped', 'at_destination', SIZE], ['skipped', 'at_destination', SIZE]]);
    expect(rows.map((r) => r.checksum)).toEqual(rowsOf(first.id).map((r) => r.checksum));
    // The first job made them; the second found them.
    expect(logOf(second.id)).toContain('info: Made 0 of 2 thumbnails; 2 already had one');
  });

  it('gives a duplicate its thumbnail and checksum, and the duplicate check reads no file the phase read', async () => {
    configure([folder('nas', root('nas-dup'))]);

    const job = await importCard('fake-dup');

    const rows = rowsOf(job.id);
    expect(rows.map((r) => [r.status, r.reason, r.thumb])).toEqual([['imported', null, SIZE], ['skipped', 'duplicate', SIZE], ['imported', null, SIZE]]);
    expect(rows[0]!.checksum).toBe(rows[1]!.checksum);
    expect(rows[2]!.checksum).not.toBe(rows[0]!.checksum);
    // One read in full for each file of the card, from the phase alone: the duplicate check took the checksums the phase had read.
    const read = vi.mocked(hashFile).mock.calls.map(([file]) => file).filter((file) => file.startsWith(path.join(worker.fakeDir, 'dup')));
    expect(read.map((file) => path.basename(file)).sort((a, b) => a.localeCompare(b))).toEqual(['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG']);
  });

  it('is left out with thumbnails off: no phase, no read in full and no thumbnail', async () => {
    const timeline: string[] = [];
    const original = worker.queue.updateView.bind(worker.queue);
    const spy = vi.spyOn(worker.queue, 'updateView').mockImplementation((id, patch) => {
      if (patch.phase !== undefined) timeline.push(patch.phase);
      if (patch.thumbs !== undefined) timeline.push('thumbs');
      original(id, patch);
    });
    configure([folder('nas', root('nas-off'))], { thumbnails: false });
    const before = await storeNow();
    let job: JobRow;
    try {
      job = await importCard('fake-off');
    } finally {
      spy.mockRestore();
    }

    expect(job.status).toBe('success');
    expect(timeline).not.toContain('making_thumbnails');
    expect(timeline).not.toContain('thumbs');
    expect(rowsOf(job.id).map((r) => r.thumb)).toEqual([0]);
    expect(await storeNow()).toEqual(before);
    expect(vi.mocked(hashFile)).not.toHaveBeenCalled();
    expect(logOf(job.id).filter((line) => line.includes('humbnail'))).toEqual([]);
  });

  it('hands over the dated photos and clips with the card’s thumbnail size and the job’s signal, never audio, and takes the checksums it gets back', async () => {
    configure([folder('nas', root('nas-mixed'))], { thumb_size: 96 });
    const given: Array<{ files: ThumbFile[]; size: number; signaled: boolean }> = [];
    const photo = path.join(worker.fakeDir, 'mixed', ...DCIM.split('/'), 'DSC00001.JPG');
    const sum = await realHash(photo);
    const makeThumbs: NonNullable<ImportDeps['makeThumbs']> = (_jobId, files, opts) => {
      given.push({ files, size: opts.size, signaled: opts.signal instanceof AbortSignal });
      opts.onDone(files.length);
      return Promise.resolve({ made: 0, had: 0, checksums: new Map(files.map((f) => [f.rowid, sum])) });
    };
    forget('fake-mixed');

    const job = await run(depsOf({ makeThumbs }), 'fake-mixed');

    expect(job.status).toBe('success');
    expect(given.map((g) => [g.files.map((f) => f.relpath), g.size, g.signaled])).toEqual([[[`${DCIM}/DSC00001.JPG`], 96, true]]);
    expect(given[0]!.files[0]).toMatchObject({ kind: 'photo', ext: 'jpg', path: photo });
    expect(given[0]!.files[0]!.checksum).toBeUndefined();
    expect(rowsOf(job.id).find((r) => r.relpath === `${DCIM}/DSC00001.JPG`)!.checksum).toBe(sum);
  });

  it('never replaces the checksum a retried file carries, whatever the step returns for it', async () => {
    // A job whose copy fails (another file holds the name and the instance skips on collision), so its file is retried with the checksum its row recorded.
    const nas = root('nas-carry');
    const blocked = path.join(nas, '2026', '2026-10-23', 'DSC00001.JPG');
    await mkdir(path.dirname(blocked), { recursive: true });
    await writeFile(blocked, 'a different photo, same name');
    configure([folder('nas', nas, 'folder', { collision: 'skip', verify: 'stream' })]);
    const first = await importCard('fake-carry');
    expect(first.status).toBe('failed');
    const carried = await realHash(path.join(worker.fakeDir, 'carry', ...DCIM.split('/'), 'DSC00001.JPG'));
    expect(rowsOf(first.id)[0]!.checksum).toBe(carried);

    await rm(blocked);
    const other = 'ef'.repeat(16);
    const given: Array<string | undefined> = [];
    const makeThumbs: NonNullable<ImportDeps['makeThumbs']> = (_jobId, files) => {
      given.push(...files.map((f) => f.checksum));
      return Promise.resolve({ made: 0, had: 0, checksums: new Map(files.map((f) => [f.rowid, other])) });
    };
    const { id } = worker.db.insert(jobs).values({ volume_id: 'fake-carry', trigger: 'manual', status: 'running', retry_of: first.id }).returning({ id: jobs.id }).get();
    const status = await runImport(depsOf({ makeThumbs }), { id, volumeId: 'fake-carry', trigger: 'manual', retryOf: first.id }, new CancelToken());

    // The step was told the carried checksum, and the one it answered with replaced nothing: the copy verified against the carried one.
    expect(given).toEqual([carried]);
    expect(status).toBe('success');
    expect(rowsOf(id).map((r) => [r.status, r.checksum])).toEqual([['imported', carried]]);
  });

  it('is a warn line, and the job goes on, when the step itself fails', async () => {
    configure([folder('nas', root('nas-mixed-fail'))]);
    forget('fake-mixed');

    const job = await run(depsOf({ makeThumbs: () => Promise.reject(new Error('thumbs down')) }), 'fake-mixed');

    expect(job.status).toBe('success');
    expect(logOf(job.id)).toContain('warn: Thumbnails failed: thumbs down');
  });

  it('leaves the flag and checksum a row already holds when the step fails after flagging it', async () => {
    // An exporter that hashes nothing, so no result gives the row a checksum of its own.
    const nohash: ExporterType = {
      pluginKind: 'exporter',
      typeId: `nohash-${tests}`,
      displayName: 'nohash',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        export: async function* (files) {
          for (const file of files) yield { file, status: 'done' as const, location: `remote://${file.relpath}` };
        },
      }),
    };
    worker.plugins.register(nohash);
    configure([{ id: 'far', type: `nohash-${tests}`, name: 'Far', order: 0, config: {} }]);
    forget('fake-carry');
    const makeThumbs: NonNullable<ImportDeps['makeThumbs']> = (_jobId, files) => {
      const [first] = files;
      // The step got as far as the first file, as the real one does row by row, and then failed as a whole: the importer never gets its checksums.
      worker.db.update(jobFiles).set({ thumb: SIZE, checksum: 'ab'.repeat(16) }).where(eq(jobFiles.id, first!.rowid)).run();
      return Promise.reject(new Error('disk full'));
    };

    const job = await run(depsOf({ makeThumbs }), 'fake-carry');

    expect(job.status).toBe('success');
    expect(rowsOf(job.id).map((r) => [r.thumb, r.checksum])).toEqual([[SIZE, 'ab'.repeat(16)]]);
    expect(logOf(job.id)).toContain('warn: Thumbnails failed: disk full');
  });

  it('fails a file whose bytes changed between the phase and its copy with a checksum mismatch, under stream verify, and a Retry reads it again', async () => {
    configure([folder('nas', root('nas-changed'), 'folder', { verify: 'stream' })]);
    forget('fake-changed');
    const file = path.join(worker.fakeDir, 'changed', ...DCIM.split('/'), 'DSC00001.JPG');
    const original = await readFile(file);
    const originalTime = (await stat(file)).mtime;
    const makeThumbs: NonNullable<ImportDeps['makeThumbs']> = async (_jobId, files) => {
      const checksums = new Map(await Promise.all(files.map(async (f): Promise<[number, string]> => [f.rowid, await realHash(f.path)])));
      // Other bytes of the same size: the copy then reads what the phase did not.
      const changed = Buffer.from(original);
      changed[changed.length - 1] = changed.at(-1)! ^ 0xff;
      changed[changed.length - 2] = changed.at(-2)! ^ 0xff;
      await writeFile(file, changed);
      return { made: 0, had: 0, checksums };
    };
    try {
      const job = await run(depsOf({ makeThumbs }), 'fake-changed');

      const row = rowsOf(job.id)[0]!;
      expect(row.status).toBe('failed');
      expect(row.error).toContain('checksum mismatch');
      expect(logOf(job.id).some((line) => line.includes('Checksum mismatch copying') && line.includes('(attempt 1 of 2)'))).toBe(true);
      // The checksum that no copy matched may be the bad read: the failed row does not keep it, so the Retry hashes the file again.
      expect(row.checksum).toBeNull();

      // The file as the card had it: its bytes and its time, so the Retry finds it listed as it was planned.
      await writeFile(file, original);
      await utimes(file, originalTime, originalTime);
      const { id } = worker.db.insert(jobs).values({ volume_id: 'fake-changed', trigger: 'manual', status: 'running', retry_of: job.id }).returning({ id: jobs.id }).get();
      const status = await runImport(depsOf({ makeThumbs: realThumbs }), { id, volumeId: 'fake-changed', trigger: 'manual', retryOf: job.id }, new CancelToken());

      expect(status).toBe('success');
      expect(rowsOf(id).map((r) => [r.status, r.checksum])).toEqual([['imported', await realHash(file)]]);
    } finally {
      await writeFile(file, original);
    }
  });
});
