import fs from 'node:fs';
import { cp, readFile, readdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { exportResults, jobLog, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { LAYOUT_PRESETS } from '@aim/core/layout';
import type { ExportContext, Exporter, ExporterType, FileResult, MediaFile } from '@aim/core/plugins';
import { z } from 'zod';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { xsdErrors } from '../test/helpers/ascmhl-xsd.ts';
import { FolderConfigSchema, folderExporter } from './exporters/folder.ts';
import { requestRetry } from './retry.ts';

/**
 * The end-of-job hook (`Exporter.afterJob`, R469) and the Folder exporter's ASC MHL generations (Task 97b), through the worker:
 * a Panasonic P2 card is offloaded whole by a Card mirror instance, one generation per job in the card's own folder.
 */

interface Instance {
  id: string;
  type: string;
  name: string;
  order: number;
  config: Record<string, unknown>;
}

const MIRROR = { preset: 'card_mirror', folder_template: LAYOUT_PRESETS.card_mirror.folderTemplate, copy_all_files: true };
const instance = (id: string, type: string, config: Record<string, unknown>, order = 0): Instance => ({ id, type, name: id, order, config });
const mirror = (root: string, config: Record<string, unknown> = {}): Instance => instance('mirror', 'folder', { root, ...MIRROR, ...config });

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

const logOf = (worker: TestWorker, jobId: number): string[] =>
  worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => `${r.level}: ${r.line}`);
const rowsOf = (worker: TestWorker, jobId: number) => worker.db.select().from(exportResults).where(eq(exportResults.job_id, jobId)).all();
const byName = (a: string, b: string): number => a.localeCompare(b);

/** Every file under `dir` but the ascmhl folder, as sorted `/` paths relative to it. */
async function treeOf(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .filter((p) => !p.startsWith('ascmhl/'))
    .sort(byName);
}

/** The one folder an import left under a mirror's root: `<import_date> <card>`. */
async function cardFolder(root: string): Promise<string> {
  const folders = await readdir(root);
  if (folders.length !== 1) throw new Error(`Expected one card folder under ${root}, found ${JSON.stringify(folders)}`);
  return path.join(root, folders[0]!);
}

const mhlFolder = (dir: string): string => path.join(dir, 'ascmhl');
const generationNames = async (dir: string): Promise<string[]> =>
  (await readdir(mhlFolder(dir)).catch(() => [] as string[])).filter((f) => f.endsWith('.mhl')).sort(byName);
const generationXml = async (dir: string, n: number): Promise<string> => readFile(path.join(mhlFolder(dir), (await generationNames(dir))[n - 1]!), 'utf8');
const relpathsOf = async (dir: string, n: number): Promise<string[]> =>
  [...(await generationXml(dir, n)).matchAll(/<path [^>]*>([^<]*)<\/path>/g)].map((m) => m[1]!).sort(byName);

/** The Folder exporter with its hook swapped: `hook` runs in place of the exporter's own (the instance keeps its config). */
function hooked(
  typeId: string,
  hook: (ctx: ExportContext, results: FileResult[]) => Promise<void>,
  extra: Partial<ExporterType<typeof FolderConfigSchema>> = {},
): ExporterType<typeof FolderConfigSchema> {
  return { ...folderExporter, typeId, ...extra, create: (id, config): Exporter => ({ ...folderExporter.create(id, config), afterJob: hook }) };
}

/** The Folder exporter that cancels the job once its first result is out. */
function cancelling(typeId: string, hook?: (ctx: ExportContext, results: FileResult[]) => Promise<void>): ExporterType<typeof FolderConfigSchema> {
  return {
    ...folderExporter,
    typeId,
    create: (id, config): Exporter => {
      const inner = folderExporter.create(id, config);
      return {
        ...inner,
        afterJob: hook ?? inner.afterJob,
        export: async function* (files: MediaFile[], ctx: ExportContext) {
          for await (const r of inner.export(files, ctx)) {
            yield r;
            await worker.queue.cancel(ctx.jobId);
          }
        },
      };
    },
  };
}

let worker: TestWorker;
const card = (name: string): string => path.join(worker.fakeDir, name);
const root = (name: string): string => path.join(worker.configDir, name);

const CARDS = ['hook-ok', 'hook-throw', 'hook-cancel', 'hook-none', 'mhl-grow', 'mhl-retry', 'mhl-cancel', 'mhl-off'];

// Each case imports a card through the worker: file copies and child processes.
describe('the end-of-job hook and the ASC MHL generations through the worker', { timeout: 20_000 }, () => {
  beforeAll(async () => {
    worker = await startWorker({
      env: { APP_VERSION: '1.13.0-test' },
      fixtureCards: ['p2'],
      prepare: async (fakeDir) => {
        await Promise.all(CARDS.map((name) => cp(path.join(fakeDir, 'p2'), path.join(fakeDir, name), { recursive: true, preserveTimestamps: true })));
      },
    });
    await worker.waitFor((s) => CARDS.every((n) => s.devices.some((d) => d.id === `fake-${n}` && d.state === 'waiting')), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  describe('Exporter.afterJob', () => {
    it('is called once, after every result of the instance is recorded, with those results', async () => {
      const calls: Array<{ jobId: number; results: number; rows: number }> = [];
      worker.plugins.register(
        hooked('hook-ok', async (ctx, results) => {
          calls.push({ jobId: ctx.jobId, results: results.length, rows: rowsOf(worker, ctx.jobId).length });
        }),
      );
      configure(worker, [instance('nas', 'hook-ok', { root: root('hook-ok'), ...MIRROR })]);
      const job = await importCard(worker, 'fake-hook-ok');
      expect(calls).toEqual([{ jobId: job.id, results: rowsOf(worker, job.id).length, rows: rowsOf(worker, job.id).length }]);
      expect(calls[0]!.results).toBeGreaterThan(1);
    });

    it('may throw: the job still succeeds and the job log carries a warning', async () => {
      worker.plugins.register(
        hooked('hook-throw', async () => {
          throw new Error('the manifest disk is full');
        }),
      );
      configure(worker, [instance('nas', 'hook-throw', { root: root('hook-throw'), ...MIRROR })]);
      const job = await importCard(worker, 'fake-hook-throw');
      expect(job.status).toBe('success');
      expect(logOf(worker, job.id).filter((l) => l.startsWith('warn:') && l.includes('the manifest disk is full'))).toHaveLength(1);
    });

    it('is not called for a cancelled job', async () => {
      const calls: number[] = [];
      worker.plugins.register(
        cancelling('hook-cancel', async (ctx) => {
          calls.push(ctx.jobId);
        }),
      );
      configure(worker, [instance('nas', 'hook-cancel', { root: root('hook-cancel'), ...MIRROR })]);
      const job = await importCard(worker, 'fake-hook-cancel');
      expect([job.status, calls]).toEqual(['cancelled', []]);
    });

    it('is not called for an instance that took no file of the job', async () => {
      const calls: string[] = [];
      worker.plugins.register({
        pluginKind: 'exporter',
        typeId: 'hook-audio-only',
        displayName: 'hook-audio-only',
        config: z.object({}),
        takes: ['audio'],
        create: (id) => ({
          validate: async () => [],
          export: async function* () {},
          afterJob: async () => {
            calls.push(id);
          },
        }),
      });
      configure(worker, [instance('nas', 'folder', { root: root('hook-none'), ...MIRROR }), instance('audio', 'hook-audio-only', {}, 1)]);
      const job = await importCard(worker, 'fake-hook-none');
      expect([job.status, calls]).toEqual(['success', []]);
    });

    it('is the Folder exporter’s only for an instance with asc_mhl', async () => {
      configure(worker, [mirror(root('mhl-off'))]);
      const job = await importCard(worker, 'fake-mhl-off');
      expect([job.status, fs.existsSync(mhlFolder(await cardFolder(root('mhl-off'))))]).toEqual(['success', false]);
    });
  });

  describe('a Card mirror with asc_mhl', () => {
    describe('over three jobs of a growing card', () => {
      let nas: string;
      let folder: string;
      let jobsRun: JobRow[];
      let wholeCard: string[];

      beforeAll(async () => {
        nas = root('mhl-grow');
        configure(worker, [mirror(nas, { asc_mhl: true })]);
        const first = await importCard(worker, 'fake-mhl-grow');
        folder = await cardFolder(nas);
        wholeCard = await treeOf(folder);
        await writeFile(path.join(card('mhl-grow'), 'CONTENTS', 'NOTE.TXT'), 'a note');
        const second = await importCard(worker, 'fake-mhl-grow');
        await writeFile(path.join(card('mhl-grow'), 'CONTENTS', 'NOTE2.TXT'), 'another note');
        jobsRun = [first, second, await importCard(worker, 'fake-mhl-grow')];
      });

      it('appends one generation per job, numbered 1, 2 and 3, in the card’s own folder', async () => {
        expect([jobsRun.map((j) => j.status), (await generationNames(folder)).map((n) => n.slice(0, 5))]).toEqual([
          ['success', 'success', 'success'],
          ['0001_', '0002_', '0003_'],
        ]);
      });

      it('lists the whole card in the first generation and only the new file in each later one', async () => {
        expect([await relpathsOf(folder, 1), await relpathsOf(folder, 2), await relpathsOf(folder, 3)]).toEqual([
          wholeCard.filter((p) => !p.startsWith('CONTENTS/NOTE')),
          ['CONTENTS/NOTE.TXT'],
          ['CONTENTS/NOTE2.TXT'],
        ]);
      });

      it('validates every generation and the chain against the ASC MHL schema', async () => {
        const names = await generationNames(folder);
        const errors = await Promise.all([
          ...names.map((n) => xsdErrors(path.join(mhlFolder(folder), n), 'generation')),
          xsdErrors(path.join(mhlFolder(folder), 'ascmhl_chain.xml'), 'chain'),
        ]);
        expect(errors).toEqual([[], [], [], []]);
      });

      it('signs each generation with AIM, the worker’s version, the host name and that job’s id', async () => {
        const xml = await Promise.all(jobsRun.map((_, i) => generationXml(folder, i + 1)));
        expect(
          xml.map((x, i) => [
            x.includes(`<hostname>${hostname()}</hostname>`),
            x.includes('<tool version="1.13.0-test">AIM</tool>'),
            x.includes(`<comment>AIM job ${jobsRun[i]!.id}</comment>`),
          ]),
        ).toEqual([
          [true, true, true],
          [true, true, true],
          [true, true, true],
        ]);
      });

      it('keeps the instance root to the card’s folder: no ascmhl folder beside it', async () => {
        expect(await readdir(nas)).toEqual([path.basename(folder)]);
      });
    });

    it('leaves a file whose copy failed out of its generation and says so; the retry’s generation lists it', async () => {
      const nas = root('mhl-retry');
      configure(worker, [mirror(nas, { asc_mhl: true, verify: 'reread' })]);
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
        first = await importCard(worker, 'fake-mhl-retry');
      } finally {
        spy.mockRestore();
      }
      const folder = await cardFolder(nas);
      const afterFirst = await relpathsOf(folder, 1);
      const id = await requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, first.id);
      await worker.queue.drain();
      expect(first.status).toBe('partial');
      expect(afterFirst).toEqual((await treeOf(folder)).filter((p) => p !== 'LASTCLIP.TXT'));
      expect(logOf(worker, first.id).filter((l) => l.startsWith('warn: ASC MHL:') && l.includes('LASTCLIP.TXT'))).toHaveLength(1);
      expect(await relpathsOf(folder, 2)).toEqual(['LASTCLIP.TXT']);
      expect(worker.db.select().from(jobs).where(eq(jobs.id, id)).get()?.status).toBe('success');
    });

    it('writes no generation for a cancelled job', async () => {
      worker.plugins.register(cancelling('mhl-cancelling'));
      const nas = root('mhl-cancel');
      configure(worker, [instance('nas', 'mhl-cancelling', { root: nas, ...MIRROR, asc_mhl: true })]);
      const job = await importCard(worker, 'fake-mhl-cancel');
      expect(job.status).toBe('cancelled');
      expect(await treeOf(nas)).not.toEqual([]);
      expect((await readdir(nas, { recursive: true })).some((p) => p.includes('ascmhl'))).toBe(false);
    });
  });
});

