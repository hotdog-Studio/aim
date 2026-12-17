import fs from 'node:fs';
import { Readable } from 'node:stream';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobLog, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { LAYOUT_PRESETS } from '@aim/core/layout';
import type { ExporterType, MediaFile, Source } from '@aim/core/plugins';
import { z } from 'zod';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import type { TestWorker } from '../test/harness.ts';
import { planRetry, requestRetry } from './retry.ts';
import { DirSession } from './sources/dir-session.ts';

/**
 * The card-mirror layout (Task 96): a card's whole tree is offloaded byte for byte, the files that are neither media nor
 * sidecars (the `support` files) included, by the instances that copy every file; every other instance of the job
 * receives none.
 */

interface Instance {
  id: string;
  type: string;
  name: string;
  order: number;
  config: Record<string, unknown>;
}

/** The support files the recording exporter, which has no `copy_all_files` option, was handed (always none). */
const seen: string[] = [];

const recorder: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'tap-mirror',
  displayName: 'tap-mirror',
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (files: MediaFile[]) {
      for (const f of files) {
        if (f.support === true) seen.push(f.relpath);
        yield { file: f, status: 'done' as const, location: `remote/${path.posix.basename(f.relpath)}` };
      }
    },
  }),
};

const folder = (id: string, root: string, config: Record<string, unknown> = {}, order = 0): Instance => ({
  id,
  type: 'folder',
  name: id,
  order,
  config: { root, ...config },
});

/** A Card mirror instance: the preset, its template, and the option the layout editor turns on with it. */
const mirror = (id: string, root: string, config: Record<string, unknown> = {}, order = 0): Instance =>
  folder(id, root, { preset: 'card_mirror', folder_template: LAYOUT_PRESETS.card_mirror.folderTemplate, copy_all_files: true, ...config }, order);

function configure(worker: TestWorker, exporters: Instance[], general: Record<string, unknown> = {}): void {
  const doc = { version: 1, general: { auto_import: false, ...general }, exporters: exporters.map((e) => ({ enabled: true, ...e })), notifiers: [] };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

async function importCard(worker: TestWorker, volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

/** An import of a card with nothing new leaves no job (Task w10empty): the number it was given, and how many rows of it are left. */
async function importFindingNothing(worker: TestWorker, volumeId: string): Promise<{ id: number; left: number }> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  const left = worker.db.select().from(jobs).where(eq(jobs.id, id)).all().length + worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all().length;
  return { id, left };
}

const filesOf = (worker: TestWorker, jobId: number) => worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
const stateOf = (f: { status: string | null; reason: string | null }): string => (f.reason ? [f.status, f.reason].join('/') : String(f.status));
const statusByPath = (worker: TestWorker, jobId: number): Record<string, string> =>
  Object.fromEntries(filesOf(worker, jobId).map((f) => [f.relpath!, stateOf(f)]));

const text = (file: string): Promise<string> => readFile(file, 'utf8');
const byName = (a: string, b: string): number => a.localeCompare(b);

/** Every file under `root` by its path relative to it (`/`-separated, sorted). */
async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort(byName);
}

/** Every file under `root` with its bytes (base64), by relative path: two trees are byte-identical when these are equal. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const paths = await tree(root);
  const contents = await Promise.all(paths.map(async (p) => (await readFile(path.join(root, ...p.split('/')))).toString('base64')));
  return Object.fromEntries(paths.map((p, i) => [p, contents[i]!]));
}

/** The one folder an import left under a mirror's root: `<import_date> <card>`. */
async function mirrorFolder(root: string): Promise<string> {
  const folders = await readdir(root);
  if (folders.length !== 1) throw new Error(`Expected one card folder under ${root}, found ${JSON.stringify(folders)}`);
  return path.join(root, folders[0]!);
}

const sizeOf = async (root: string): Promise<number> => {
  const files = await snapshot(root);
  return Object.values(files).reduce((sum, b64) => sum + Buffer.from(b64, 'base64').length, 0);
};

/** Files a Sony card holds outside its camera roots: `MP_ROOT`, `AVF_INFO` and a loose folder, at several depths. */
async function outsideTheRoots(card: string): Promise<void> {
  const files: Record<string, string> = {
    'MP_ROOT/MEDIAPRO.XML': '<mp/>',
    'MP_ROOT/100ANV01/INDEX.BIN': 'index',
    'AVF_INFO/AVIN0001.INP': 'avin',
    'NOTES/deep/readme.txt': 'read me',
    'TOP.TXT': 'top',
  };
  await Promise.all(
    Object.entries(files).map(async ([relpath, contents]) => {
      await mkdir(path.dirname(path.join(card, relpath)), { recursive: true });
      await writeFile(path.join(card, relpath), contents);
    }),
  );
}

const CARDS = ['sony-xavc', 'sony-xavc-checked', 'p2', 'p2-grow', 'p2-lean', 'p2-dates', 'p2-retry', 'p2-read', 'p2-both', 'sony-whole', 'p2-left'];

// Each case imports a card through the worker: file copies and child processes.
describe('the card-mirror layout through the worker', { timeout: 20_000 }, () => {
  let worker: TestWorker;
  const card = (name: string): string => path.join(worker.fakeDir, name);
  const root = (name: string): string => path.join(worker.configDir, name);

  beforeAll(async () => {
    worker = await startWorker({
      fixtureCards: ['sony-xavc', 'p2'],
      prepare: async (fakeDir) => {
        await cp(path.join(fakeDir, 'sony-xavc'), path.join(fakeDir, 'sony-xavc-checked'), { recursive: true, preserveTimestamps: true });
        await cp(path.join(fakeDir, 'sony-xavc'), path.join(fakeDir, 'sony-whole'), { recursive: true, preserveTimestamps: true });
        await outsideTheRoots(path.join(fakeDir, 'sony-whole'));
        await Promise.all(
          ['p2-grow', 'p2-lean', 'p2-dates', 'p2-retry', 'p2-read', 'p2-both', 'p2-left'].map((name) => cp(path.join(fakeDir, 'p2'), path.join(fakeDir, name), { recursive: true, preserveTimestamps: true })),
        );
      },
    });
    worker.plugins.register(recorder);
    await worker.waitFor((s) => CARDS.every((n) => s.devices.some((d) => d.id === `fake-${n}` && d.state === 'waiting')), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  beforeEach(() => {
    seen.length = 0;
  });

  describe('a Panasonic P2 card with a date layout beside the mirror', () => {
    let job: JobRow;
    let nas: string;
    let dates: string;

    beforeAll(async () => {
      nas = root('mirror-p2');
      dates = root('dates-p2');
      configure(worker, [
        mirror('mirror', nas),
        folder('dates', dates, {}, 1),
        { id: 'tap', type: 'tap-mirror', name: 'tap', order: 2, config: {} },
      ]);
      job = await importCard(worker, 'fake-p2');
    });

    it('copies the card’s tree byte for byte under its import date and name, the support file included', async () => {
      expect(job.status).toBe('success');
      expect(await snapshot(await mirrorFolder(nas))).toEqual(await snapshot(card('p2')));
    });

    it('names the card folder by the import date and the card, with the card’s own folders inside', async () => {
      const folderName = path.basename(await mirrorFolder(nas));
      expect(folderName).toMatch(/^\d{4}-\d{2}-\d{2} p2$/);
      expect(await tree(await mirrorFolder(nas))).toContain('LASTCLIP.TXT');
    });

    it('gives a date-layout instance of the same job no support file, and the other exporters none', async () => {
      expect(await tree(dates)).toEqual(['2026/2026-10-23/0001AB.MXF', '2026/2026-10-23/0001AB00.MXF', '2026/2026-10-23/0001AB01.MXF']);
      expect(seen).toEqual([]);
    });

    it('lists the support file as ignored, counts the clip as the only file, and counts every byte', async () => {
      expect(statusByPath(worker, job.id)).toMatchObject({
        'LASTCLIP.TXT': 'ignored/support',
        'CONTENTS/VIDEO/0001AB.MXF': 'imported',
        'CONTENTS/CLIP/0001AB.XML': 'ignored/sidecar',
      });
      expect([job.files_total, job.files_done, job.files_ignored, job.videos, job.photos, job.audio]).toEqual([1, 1, 6, 1, 0, 0]);
      expect(job.bytes_total).toBe(await sizeOf(card('p2')));
    });

    it('finishes with bytes_done equal to bytes_total: the sidecars and the support file the run moved are counted (M8)', async () => {
      expect([job.bytes_done, job.bytes_done === job.bytes_total]).toEqual([await sizeOf(card('p2')), true]);
    });

    it('indexes the support file like the media, once per instance that copied it', async () => {
      const indexed = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-p2')).all().map((r) => r.relpath);
      expect(indexed).toContain('LASTCLIP.TXT');
      const support = filesOf(worker, job.id).find((f) => f.relpath === 'LASTCLIP.TXT')!;
      const results = worker.db.select().from(exportResults).where(eq(exportResults.file_rowid, support.id)).all();
      expect(results.map((r) => `${r.exporter_id}:${r.status}`)).toEqual(['mirror:done']);
    });

    it('copies nothing on a second import of the same card', async () => {
      const before = await snapshot(nas);
      const again = await importFindingNothing(worker, 'fake-p2');
      expect(again.left).toBe(0);
      expect(worker.db.select().from(exportResults).where(eq(exportResults.job_id, again.id)).all()).toEqual([]);
      expect(await snapshot(nas)).toEqual(before);
    });

    it('adds no bytes for what it found already at the destination: a job that moved nothing ends with bytes_done 0 (M8)', async () => {
      // The mirror alone: the recording exporter would call the clip done again.
      configure(worker, [mirror('mirror', nas)]);
      worker.db.delete(importedFiles).where(eq(importedFiles.volume_id, 'fake-p2')).run();
      worker.db.delete(importedFileExporters).where(eq(importedFileExporters.volume_id, 'fake-p2')).run();
      const again = await importCard(worker, 'fake-p2');
      expect([again.status, again.files_skipped, again.bytes_done, again.bytes_total]).toEqual(['success', 1, 0, job.bytes_total]);
    });
  });

  describe('a Sony XAVC S card', () => {
    it('copies its tree byte for byte, MEDIAPRO.XML included, and a second import copies nothing', async () => {
      const nas = root('mirror-sony');
      configure(worker, [mirror('mirror', nas)]);
      const first = await importCard(worker, 'fake-sony-xavc');
      const before = await snapshot(nas);
      const second = await importFindingNothing(worker, 'fake-sony-xavc');
      expect(await snapshot(await mirrorFolder(nas))).toEqual(await snapshot(card('sony-xavc')));
      expect(Object.keys(before)).toContain(`${path.basename(await mirrorFolder(nas))}/PRIVATE/M4ROOT/MEDIAPRO.XML`);
      expect([first.files_total, second.left]).toEqual([2, 0]);
      expect(await snapshot(nas)).toEqual(before);
    });

    it('verifies the support file like media and lists it in the folder’s manifest', async () => {
      const nas = root('mirror-sony-checked');
      configure(worker, [mirror('mirror', nas, { verify: 'reread', write_manifest: true })]);
      const job = await importCard(worker, 'fake-sony-xavc-checked');
      const support = filesOf(worker, job.id).find((f) => f.relpath === 'PRIVATE/M4ROOT/MEDIAPRO.XML')!;
      const result = worker.db.select().from(exportResults).where(eq(exportResults.file_rowid, support.id)).get();
      const names = async (...folders: string[]): Promise<string[]> =>
        (await readFile(path.join(await mirrorFolder(nas), ...folders, '.aim-manifest.xxh128'), 'utf8'))
          .split('\n')
          .filter((l) => l !== '')
          .map((l) => l.slice(34));
      // Each folder's manifest lists the files of that folder the exporter copied: the clip in CLIP, the support file beside it in M4ROOT.
      expect([result?.status, result?.verified, await names('PRIVATE', 'M4ROOT'), await names('PRIVATE', 'M4ROOT', 'CLIP')]).toEqual([
        'done',
        1,
        ['MEDIAPRO.XML'],
        ['C0001.MP4'],
      ]);
    });

    it('gives a support file no thumbnail and no catalogue row', async () => {
      const nas = root('mirror-sony-thumbs');
      configure(worker, [mirror('mirror', nas)]);
      // Both indexes forgotten, or the card has nothing new and the check leaves no job to look at.
      worker.db.delete(importedFiles).where(eq(importedFiles.volume_id, 'fake-sony-xavc')).run();
      worker.db.delete(importedFileExporters).where(eq(importedFileExporters.volume_id, 'fake-sony-xavc')).run();
      const job = await importCard(worker, 'fake-sony-xavc');
      const support = filesOf(worker, job.id).find((f) => f.relpath === 'PRIVATE/M4ROOT/MEDIAPRO.XML')!;
      const thumbs = await readdir(path.join(worker.configDir, 'thumbs', String(job.id))).catch(() => [] as string[]);
      expect([support.status, support.reason, thumbs.includes(`${support.id}.webp`)]).toEqual(['ignored', 'support', false]);
    });
  });

  describe('a card with files outside its camera roots (decision 3)', () => {
    it('mirrors the whole card byte for byte with "Only camera folders" off: MP_ROOT, AVF_INFO and the loose files included', async () => {
      const nas = root('mirror-whole');
      configure(worker, [mirror('mirror', nas)], { require_dcim: false });
      const job = await importCard(worker, 'fake-sony-whole');
      expect(job.status).toBe('success');
      expect(await snapshot(await mirrorFolder(nas))).toEqual(await snapshot(card('sony-whole')));
      expect(statusByPath(worker, job.id)).toMatchObject({ 'MP_ROOT/MEDIAPRO.XML': 'ignored/support', 'NOTES/deep/readme.txt': 'ignored/support', 'TOP.TXT': 'ignored/support' });
      expect(job.bytes_done).toBe(job.bytes_total);
    });

    it('mirrors only the camera roots and the top-level files with the option on, as before (R522)', async () => {
      const nas = root('mirror-roots');
      configure(worker, [mirror('mirror', nas)], { require_dcim: true });
      worker.db.delete(importedFiles).where(eq(importedFiles.volume_id, 'fake-sony-whole')).run();
      worker.db.delete(importedFileExporters).where(eq(importedFileExporters.volume_id, 'fake-sony-whole')).run();
      await importCard(worker, 'fake-sony-whole');
      const copied = await tree(await mirrorFolder(nas));
      expect(copied.filter((p) => !p.startsWith('PRIVATE/') && !p.startsWith('DCIM/'))).toEqual(['TOP.TXT']);
    });
  });

  it('imports only a new file of a card whose tree changed, into the same card folder', async () => {
    const nas = root('mirror-grow');
    configure(worker, [mirror('mirror', nas)]);
    await importCard(worker, 'fake-p2-grow');
    const folderBefore = await mirrorFolder(nas);
    await writeFile(path.join(card('p2-grow'), 'CONTENTS', 'NOTE.TXT'), 'a note');
    const job = await importCard(worker, 'fake-p2-grow');
    expect([await mirrorFolder(nas), job.files_total]).toEqual([folderBefore, 0]);
    expect(await snapshot(folderBefore)).toEqual(await snapshot(card('p2-grow')));
    expect(worker.db.select().from(exportResults).where(eq(exportResults.job_id, job.id)).all().map((r) => r.status)).toEqual(['done']);
  });

  it('keeps the tree without support files, sidecars or kind roots when the option is off: only the clip and its essential audio', async () => {
    const nas = root('mirror-lean');
    configure(worker, [mirror('mirror', nas, { copy_all_files: false, videos_root: root('ignored-videos'), split_kind: true, raw_subfolder: 'RAW' })]);
    await importCard(worker, 'fake-p2-lean');
    expect([await tree(await mirrorFolder(nas)), await tree(root('ignored-videos'))]).toEqual([
      ['CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/AUDIO/0001AB01.MXF', 'CONTENTS/VIDEO/0001AB.MXF'],
      [],
    ]);
  });

  it('makes a support file whose copy failed a failed row of the job, which the retry copies', async () => {
    const nas = root('mirror-retry');
    configure(worker, [mirror('mirror', nas, { verify: 'reread' })]);
    const create = fs.createWriteStream;
    const spy = vi.spyOn(fs, 'createWriteStream').mockImplementation((file, options) => {
      const stream = create(file, options);
      if (!String(file).includes('LASTCLIP')) return stream;
      const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
      stream.write = ((chunk: unknown, ...rest: unknown[]) => write(Buffer.isBuffer(chunk) ? Buffer.alloc(chunk.length, 0xff) : chunk, ...rest)) as typeof stream.write;
      return stream;
    });
    let first: JobRow;
    try {
      first = await importCard(worker, 'fake-p2-retry');
    } finally {
      spy.mockRestore();
    }
    const before = [first.status, first.files_failed, first.photos, statusByPath(worker, first.id)['LASTCLIP.TXT']];
    const id = await requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, first.id);
    await worker.queue.drain();
    const retry = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    expect(before).toEqual(['partial', 1, 0, 'failed/support']);
    // The support file that failed to copy is not in the bytes done: the clip and its sidecars that landed are (M8).
    expect(first.bytes_done).toBe(first.bytes_total! - Buffer.byteLength('0001AB'));
    expect([retry.status, statusByPath(worker, id)['LASTCLIP.TXT'], await text(path.join(await mirrorFolder(nas), 'LASTCLIP.TXT'))]).toEqual([
      'success',
      'ignored/support',
      '0001AB',
    ]);
  });

  it('leaves a failed support file alone on retry when the instance’s layout is no card mirror any more, and says so (decision 2)', async () => {
    const nas = root('mirror-left');
    configure(worker, [mirror('mirror', nas, { verify: 'reread' })]);
    const create = fs.createWriteStream;
    const spy = vi.spyOn(fs, 'createWriteStream').mockImplementation((file, options) => {
      const stream = create(file, options);
      if (!String(file).includes('LASTCLIP')) return stream;
      const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
      stream.write = ((chunk: unknown, ...rest: unknown[]) => write(Buffer.isBuffer(chunk) ? Buffer.alloc(chunk.length, 0xff) : chunk, ...rest)) as typeof stream.write;
      return stream;
    });
    let first: JobRow;
    try {
      first = await importCard(worker, 'fake-p2-left');
    } finally {
      spy.mockRestore();
    }
    // The instance is a date layout now, with the option still on.
    configure(worker, [folder('mirror', nas, { copy_all_files: true })]);
    const id = await requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, first.id);
    await worker.queue.drain();
    const retry = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    const lines = worker.db.select().from(jobLog).where(eq(jobLog.job_id, id)).all().map((l) => l.line ?? '');
    expect([first.status, retry.status, filesOf(worker, id), lines.filter((l) => l.includes('card-mirror layout'))]).toEqual([
      'partial',
      'success',
      [],
      ['mirror: support files are copied only by a card-mirror layout; 1 skipped'],
    ]);
    expect(fs.existsSync(path.join(await mirrorFolder(nas), 'LASTCLIP.TXT'))).toBe(false);
  });

  it('treats a card read error on a support file as it does on media: failed / read_error, never retried, and no photo of the job', async () => {
    const nas = root('mirror-read');
    configure(worker, [mirror('mirror', nas)]);
    const open = fs.createReadStream;
    const spy = vi.spyOn(fs, 'createReadStream').mockImplementation((file, options) => {
      if (!String(file).includes('LASTCLIP')) return open(file, options);
      return new Readable({
        read() {
          this.destroy(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }));
        },
      }) as fs.ReadStream;
    });
    let job: JobRow;
    try {
      job = await importCard(worker, 'fake-p2-read');
    } finally {
      spy.mockRestore();
    }
    const row = filesOf(worker, job.id).find((f) => f.relpath === 'LASTCLIP.TXT')!;
    expect([row.status, row.reason, job.status, job.photos, job.files_total]).toEqual(['failed', 'read_error', 'partial', 0, 1]);
    expect(planRetry(worker.db, job.id).files).toEqual([]);
  });

  it('copies no support file under a date layout even with the option on, logs one line for it once, and lists the file as ignored (decision 2, 2026-11-08)', async () => {
    const nas = root('dates-copy-all');
    configure(worker, [folder('dates', nas, { copy_all_files: true })]);
    const job = await importCard(worker, 'fake-p2-dates');
    const beside = ['0001AB.BMP', '0001AB.MP4', '0001AB.MXF', '0001AB.XML', '0001AB00.MXF', '0001AB01.MXF'].map((n) => `2026/2026-10-23/${n}`);
    const lines = worker.db.select().from(jobLog).where(eq(jobLog.job_id, job.id)).all().map((l) => l.line ?? '');
    expect(await tree(nas)).toEqual(beside);
    expect(lines.filter((l) => l.includes('support files are copied only by a card-mirror layout'))).toEqual([
      'dates: support files are copied only by a card-mirror layout; 1 skipped',
    ]);
    expect(statusByPath(worker, job.id)['LASTCLIP.TXT']).toBe('ignored/support');
    // Said once (134): a second scan of the unchanged card finds the file already listed and logs no line. It finds nothing new, so it leaves no job, and the one line stays the only one.
    const second = await importFindingNothing(worker, 'fake-p2-dates');
    expect(second.left).toBe(0);
    const everywhere = worker.db.select().from(jobLog).all().map((l) => l.line ?? '');
    expect(everywhere.filter((l) => l.includes('dates: support files are copied only by a card-mirror layout'))).toHaveLength(1);
  });

  it('gives the support file to the mirror instance of a job and not to its date-layout copy-all instance (decision 2)', async () => {
    const mirrored = root('both-mirror');
    const dated = root('both-dates');
    configure(worker, [mirror('mirror', mirrored), folder('dates', dated, { copy_all_files: true }, 1)]);
    worker.db.delete(importedFiles).where(eq(importedFiles.volume_id, 'fake-p2-both')).run();
    await importCard(worker, 'fake-p2-both');
    expect([(await tree(await mirrorFolder(mirrored))).includes('LASTCLIP.TXT'), (await tree(dated)).some((p) => p.endsWith('LASTCLIP.TXT'))]).toEqual([true, false]);
  });
});

describe('a card copied into a drop folder’s subfolder (decision 4, R522 amended)', () => {
  let worker: TestWorker;
  let folders: string;
  const source: Source = {
    kind: 'drop',
    poll: async () => [
      { id: 'drop-holiday', sourceKind: 'drop' as const, sourceInstance: 'drop', label: 'holiday', model: 'Drop folder', fstype: 'drop', revision: '1:1:1' },
    ],
    open: async (dev) => new DirSession(dev.id, path.join(folders, dev.label!), async () => {}, { kind: 'drop' }),
  };

  beforeAll(async () => {
    folders = await mkdtemp(path.join(tmpdir(), 'aim-drop-mirror-'));
    const card = path.join(folders, 'holiday', 'Trip');
    await mkdir(path.join(card, 'DCIM', '100A'), { recursive: true });
    await writeTinyJpeg(path.join(card, 'DCIM', '100A', 'IMG_0001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    await writeFile(path.join(card, 'DCIM', '100A', 'notes.txt'), 'in the root');
    await writeFile(path.join(card, 'CARDINFO.TXT'), 'beside the root');
    await mkdir(path.join(card, 'other'));
    await writeFile(path.join(card, 'other', 'deeper.txt'), 'not the card’s');
    await writeFile(path.join(folders, 'holiday', 'loose.txt'), 'the drop subfolder’s own');
    worker = await startWorker({ sources: [declared(source)] });
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'drop-holiday' && d.state === 'waiting'), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(folders, { recursive: true, force: true });
  });

  it('copies the files beside and inside the root the card mirror copies, and none of the rest', async () => {
    const nas = path.join(worker.configDir, 'nas-drop-mirror');
    configure(worker, [mirror('mirror', nas)]);
    const job = await importCard(worker, 'drop-holiday');
    expect(job.status).toBe('success');
    expect(await tree(await mirrorFolder(nas))).toEqual(['Trip/CARDINFO.TXT', 'Trip/DCIM/100A/IMG_0001.JPG', 'Trip/DCIM/100A/notes.txt']);
    expect(statusByPath(worker, job.id)).toMatchObject({
      'Trip/CARDINFO.TXT': 'ignored/support',
      'Trip/DCIM/100A/notes.txt': 'ignored/support',
      'Trip/other/deeper.txt': 'ignored/file_type',
    });
  });
});
