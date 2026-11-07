import fs from 'node:fs';
import { Readable } from 'node:stream';
import { cp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { exportResults, importedFiles, jobFiles, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { LAYOUT_PRESETS } from '@aim/core/layout';
import type { ExporterType, MediaFile } from '@aim/core/plugins';
import { z } from 'zod';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { planRetry, requestRetry } from './retry.ts';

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

function configure(worker: TestWorker, exporters: Instance[]): void {
  const doc = { version: 1, general: { auto_import: false }, exporters: exporters.map((e) => ({ enabled: true, ...e })), notifiers: [] };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

async function importCard(worker: TestWorker, volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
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

const CARDS = ['sony-xavc', 'sony-xavc-checked', 'p2', 'p2-grow', 'p2-lean', 'p2-dates', 'p2-retry', 'p2-read'];

describe('the card-mirror layout through the worker', () => {
  let worker: TestWorker;
  const card = (name: string): string => path.join(worker.fakeDir, name);
  const root = (name: string): string => path.join(worker.configDir, name);

  beforeAll(async () => {
    worker = await startWorker({
      fixtureCards: ['sony-xavc', 'p2'],
      prepare: async (fakeDir) => {
        await cp(path.join(fakeDir, 'sony-xavc'), path.join(fakeDir, 'sony-xavc-checked'), { recursive: true, preserveTimestamps: true });
        await Promise.all(
          ['p2-grow', 'p2-lean', 'p2-dates', 'p2-retry', 'p2-read'].map((name) => cp(path.join(fakeDir, 'p2'), path.join(fakeDir, name), { recursive: true, preserveTimestamps: true })),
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

    it('indexes the support file like the media, once per instance that copied it', async () => {
      const indexed = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-p2')).all().map((r) => r.relpath);
      expect(indexed).toContain('LASTCLIP.TXT');
      const support = filesOf(worker, job.id).find((f) => f.relpath === 'LASTCLIP.TXT')!;
      const results = worker.db.select().from(exportResults).where(eq(exportResults.file_rowid, support.id)).all();
      expect(results.map((r) => `${r.exporter_id}:${r.status}`)).toEqual(['mirror:done']);
    });

    it('copies nothing on a second import of the same card', async () => {
      const before = await snapshot(nas);
      const again = await importCard(worker, 'fake-p2');
      expect([again.status, again.files_total, filesOf(worker, again.id).filter((f) => f.status === 'pending').length]).toEqual(['success', 0, 0]);
      expect(worker.db.select().from(exportResults).where(eq(exportResults.job_id, again.id)).all()).toEqual([]);
      expect(await snapshot(nas)).toEqual(before);
    });
  });

  describe('a Sony XAVC S card', () => {
    it('copies its tree byte for byte, MEDIAPRO.XML included, and a second import copies nothing', async () => {
      const nas = root('mirror-sony');
      configure(worker, [mirror('mirror', nas)]);
      const first = await importCard(worker, 'fake-sony-xavc');
      const before = await snapshot(nas);
      const second = await importCard(worker, 'fake-sony-xavc');
      expect(await snapshot(await mirrorFolder(nas))).toEqual(await snapshot(card('sony-xavc')));
      expect(Object.keys(before)).toContain(`${path.basename(await mirrorFolder(nas))}/PRIVATE/M4ROOT/MEDIAPRO.XML`);
      expect([first.files_total, second.files_total]).toEqual([2, 0]);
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
      worker.db.delete(importedFiles).where(eq(importedFiles.volume_id, 'fake-sony-xavc')).run();
      const job = await importCard(worker, 'fake-sony-xavc');
      const support = filesOf(worker, job.id).find((f) => f.relpath === 'PRIVATE/M4ROOT/MEDIAPRO.XML')!;
      const thumbs = await readdir(path.join(worker.configDir, 'thumbs', String(job.id))).catch(() => [] as string[]);
      expect([support.status, support.reason, thumbs.includes(`${support.id}.webp`)]).toEqual(['ignored', 'support', false]);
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
    expect([retry.status, statusByPath(worker, id)['LASTCLIP.TXT'], await text(path.join(await mirrorFolder(nas), 'LASTCLIP.TXT'))]).toEqual([
      'success',
      'ignored/support',
      '0001AB',
    ]);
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

  it('lands the support file under the folder of a date layout, at its card path, when the option is on (R521)', async () => {
    const nas = root('dates-copy-all');
    configure(worker, [folder('dates', nas, { copy_all_files: true })]);
    await importCard(worker, 'fake-p2-dates');
    const beside = ['0001AB.BMP', '0001AB.MP4', '0001AB.MXF', '0001AB.XML', '0001AB00.MXF', '0001AB01.MXF'].map((n) => `2026/2026-10-23/${n}`);
    expect(await tree(nas)).toEqual([...beside, '2026/2026-10-23/LASTCLIP.TXT'].sort(byName));
  });
});
