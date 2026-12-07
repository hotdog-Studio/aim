import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { EarlierResult, ExporterType, MediaFile, TransformerType } from '@aim/core/plugins';
import { z } from 'zod';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { requestRetry } from './retry.ts';

/**
 * `ExportContext.earlierResults` (R591): an instance reads what the instances before it in the job reported for a file, never its
 * own, with a derived file's results apart from its source's.
 */

interface Seen {
  instance: string;
  relpath: string;
  variant: string | undefined;
  earlier: readonly EarlierResult[];
}

let worker: TestWorker;
/** Each probe instance's view of every file it was given, in the order it was given them. */
const seen: Seen[] = [];

/** An exporter type that settles every file as `outcome` and records what `earlierResults` answered before it did. */
const ProbeConfig = z.object({ name: z.string() });
function probe(typeId: string, outcome: 'done' | 'skipped' | 'failed'): ExporterType<typeof ProbeConfig> {
  return {
    pluginKind: 'exporter',
    typeId,
    displayName: typeId,
    config: ProbeConfig,
    create: (id, config) => ({
      validate: async () => [],
      export: async function* (files: MediaFile[], ctx) {
        for (const file of files) {
          seen.push({ instance: id, relpath: file.relpath, variant: file.variant, earlier: ctx.earlierResults(file) });
          const base = { file, status: outcome } as const;
          yield outcome === 'failed' ? { ...base, error: `${config.name} broke` } : { ...base, location: `${config.name}://${file.variant ?? 'original'}/${path.posix.basename(file.relpath)}`, verified: true };
        }
      },
    }),
  };
}

/** A transform that derives a `proxy` file beside every original it is given. */
const proxies: TransformerType = {
  pluginKind: 'transformer',
  typeId: 'proxies',
  displayName: 'Proxies',
  config: z.object({}),
  create: (id) => ({
    transform: async function* (files, ctx) {
      for (const file of files) {
        const out = path.join(ctx.workDir, `${id}-${path.basename(file.relpath)}.proxy.jpg`);
        await mkdir(ctx.workDir, { recursive: true });
        await writeFile(out, `proxy of ${file.relpath}`);
        yield { path: out, variant: 'proxy' } as MediaFile;
      }
    },
  }),
};

function configure(exporters: Array<{ id: string; type: string; order: number }>, transforms: Array<{ id: string; type: string }> = []): void {
  const doc = {
    version: 1,
    general: { auto_import: false, thumbnails: false },
    exporters: exporters.map((e) => ({ enabled: true, name: e.id, config: { name: e.id }, ...e })),
    transforms: transforms.map((t) => ({ enabled: true, name: t.id, config: {}, order: 0, ...t })),
  };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

async function importCard(volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

const viewOf = (instance: string, relpath: string, variant?: string): Seen | undefined =>
  seen.find((s) => s.instance === instance && s.relpath.endsWith(relpath) && s.variant === variant);

beforeAll(async () => {
  worker = await startWorker({ fixtureCards: ['basic'] });
  worker.plugins.register(probe('probe-done', 'done'));
  worker.plugins.register(probe('probe-skipped', 'skipped'));
  worker.plugins.register(probe('probe-failed', 'failed'));
  worker.plugins.register(proxies);
  await worker.waitFor((s) => s.devices.some((d) => d.id === 'fake-basic' && d.state === 'waiting'), 15_000);
}, 60_000);

afterAll(async () => {
  await worker?.stop();
});

describe('earlierResults in a job with three instances', () => {
  let job: JobRow;

  beforeAll(async () => {
    seen.length = 0;
    configure([
      { id: 'first', type: 'probe-done', order: 0 },
      { id: 'second', type: 'probe-failed', order: 1 },
      { id: 'third', type: 'probe-skipped', order: 2 },
    ]);
    job = await importCard('fake-basic');
  });

  it('runs the job through all three instances', () => {
    expect(job.status).toBe('partial');
    expect(seen.filter((s) => s.instance === 'first')).toHaveLength(5);
  });

  it('is empty for the first instance', () => {
    const first = seen.filter((s) => s.instance === 'first');
    expect(first.map((s) => s.earlier)).toEqual(Array(5).fill([]));
  });

  it('shows the second instance the first one\'s done result and its location', () => {
    expect(viewOf('second', 'DSC00001.JPG')?.earlier).toEqual([
      { exporter_id: 'first', status: 'done', location: 'first://original/DSC00001.JPG', verified: true },
    ]);
  });

  it('shows the third instance both, in the order they ran, the failure with its error and without a location', () => {
    expect(viewOf('third', 'DSC00001.JPG')?.earlier).toEqual([
      { exporter_id: 'first', status: 'done', location: 'first://original/DSC00001.JPG', verified: true },
      { exporter_id: 'second', status: 'failed', error: 'second broke' },
    ]);
  });

  it('never includes the instance\'s own results', () => {
    for (const s of seen) expect(s.earlier.map((e) => e.exporter_id)).not.toContain(s.instance);
  });
});

describe('earlierResults for a derived file', () => {
  it('keeps the derived file\'s results apart from its source\'s, the variant stripped from the location', async () => {
    seen.length = 0;
    configure(
      [
        { id: 'first', type: 'probe-done', order: 0 },
        { id: 'second', type: 'probe-skipped', order: 1 },
      ],
      [{ id: 'proxies', type: 'proxies' }],
    );
    // Forget what the first job imported, so every file runs for both instances again.
    worker.db.delete(importedFileExporters).run();
    worker.db.delete(importedFiles).run();

    await importCard('fake-basic');

    const original = viewOf('second', 'DSC00001.JPG');
    const proxy = viewOf('second', 'DSC00001.JPG', 'proxy');
    expect(original?.earlier).toEqual([{ exporter_id: 'first', status: 'done', location: 'first://original/DSC00001.JPG', verified: true }]);
    expect(proxy?.earlier).toEqual([{ exporter_id: 'first', status: 'done', location: 'first://proxy/DSC00001.JPG', verified: true }]);
  });
});

describe('earlierResults in a Retry (final review I-1)', { timeout: 15_000 }, () => { // a whole-worker import with a real exiftool under the lane's load (0.7 s measured)
  it("shows the retried instance the chain's results for the original and for the derived file, each apart", async () => {
    configure(
      [
        { id: 'first', type: 'probe-done', order: 0 },
        { id: 'second', type: 'probe-failed', order: 1 },
      ],
      [{ id: 'proxies', type: 'proxies' }],
    );
    worker.db.delete(importedFileExporters).run();
    worker.db.delete(importedFiles).run();
    const original = await importCard('fake-basic');
    expect(original.status).toBe('partial');

    // The second instance works now (same id, a type that skips); only it is retried, and the transform derives the proxy again.
    configure(
      [
        { id: 'first', type: 'probe-done', order: 0 },
        { id: 'second', type: 'probe-skipped', order: 1 },
      ],
      [{ id: 'proxies', type: 'proxies' }],
    );
    seen.length = 0;
    await requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, original.id);
    await worker.queue.drain();

    expect(viewOf('second', 'DSC00001.JPG')?.earlier).toEqual([{ exporter_id: 'first', status: 'done', location: 'first://original/DSC00001.JPG', verified: true }]);
    expect(viewOf('second', 'DSC00001.JPG', 'proxy')?.earlier).toEqual([{ exporter_id: 'first', status: 'done', location: 'first://proxy/DSC00001.JPG', verified: true }]);
    expect(seen.filter((s) => s.instance === 'first')).toEqual([]);
  });
});

describe('earlierResults in a Retry that derives a different set of variants (R636 b, migration 0014)', { timeout: 15_000 }, () => { // whole-worker imports with a real exiftool under the lane's load (0.5 s measured)
  const FIRST_ORIGINAL = { exporter_id: 'first', status: 'done', location: 'first://original/DSC00001.JPG', verified: true };

  /** An import with the proxies transform in which `second` fails every file, original and proxy alike. */
  async function proxiedImport(): Promise<JobRow> {
    configure(
      [
        { id: 'first', type: 'probe-done', order: 0 },
        { id: 'second', type: 'probe-failed', order: 1 },
      ],
      [{ id: 'proxies', type: 'proxies' }],
    );
    worker.db.delete(importedFileExporters).run();
    worker.db.delete(importedFiles).run();
    const job = await importCard('fake-basic');
    expect(job.status).toBe('partial');
    return job;
  }

  async function retryWith(original: JobRow, transforms: Array<{ id: string; type: string }>): Promise<void> {
    configure(
      [
        { id: 'first', type: 'probe-done', order: 0 },
        { id: 'second', type: 'probe-skipped', order: 1 },
      ],
      transforms,
    );
    seen.length = 0;
    await requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, original.id);
    await worker.queue.drain();
  }

  it("stores the variant of a derived file's result in its own column, an empty one for an original (R733)", async () => {
    const original = await proxiedImport();
    const rows = worker.db.select().from(exportResults).where(eq(exportResults.job_id, original.id)).all();
    const first = rows.filter((r) => r.exporter_id === 'first');
    expect(first.filter((r) => r.variant === '' && r.location?.startsWith('proxy:') === false)).toHaveLength(5);
    expect(first.filter((r) => r.variant === 'proxy' && r.location?.startsWith('proxy:') === true)).toHaveLength(5);
    // A failed derived result carries its variant too (R143), so it never reads as the original's.
    expect(rows.filter((r) => r.exporter_id === 'second' && r.variant === 'proxy')).toHaveLength(5);
  });

  it("drops the results of a variant the Retry no longer derives from the original's, whatever their location reads like", async () => {
    const original = await proxiedImport();
    await retryWith(original, []);
    expect(viewOf('second', 'DSC00001.JPG')?.earlier).toEqual([FIRST_ORIGINAL]);
    expect(viewOf('second', 'DSC00001.JPG', 'proxy')).toBeUndefined();
  });

  it("still tells a result stored before migration 0014 (no variant) from the original's by its prefix, for a variant the Retry derives", async () => {
    const original = await proxiedImport();
    worker.db.update(exportResults).set({ variant: null }).where(eq(exportResults.job_id, original.id)).run();
    await retryWith(original, [{ id: 'proxies', type: 'proxies' }]);
    expect(viewOf('second', 'DSC00001.JPG')?.earlier).toEqual([FIRST_ORIGINAL]);
    expect(viewOf('second', 'DSC00001.JPG', 'proxy')?.earlier).toEqual([{ ...FIRST_ORIGINAL, location: 'first://proxy/DSC00001.JPG' }]);
  });

  it('classifies one chain that mixes null (pre-0014), empty and named variants, each by its own rule (R733)', async () => {
    const original = await proxiedImport();
    // One file's rows read as written before 0014 (null); the other files' keep the '' and 'proxy' the importer wrote.
    const legacy = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, original.id)).all().find((f) => f.relpath?.endsWith('DSC00001.JPG') === true);
    expect(legacy).toBeDefined();
    worker.db.update(exportResults).set({ variant: null }).where(and(eq(exportResults.job_id, original.id), eq(exportResults.file_rowid, legacy!.id))).run();
    await retryWith(original, [{ id: 'proxies', type: 'proxies' }]);
    for (const relpath of ['DSC00001.JPG', 'DSC00002.JPG']) {
      expect(viewOf('second', relpath)?.earlier).toEqual([{ ...FIRST_ORIGINAL, location: `first://original/${relpath}` }]);
      expect(viewOf('second', relpath, 'proxy')?.earlier).toEqual([{ ...FIRST_ORIGINAL, location: `first://proxy/${relpath}` }]);
    }
  });
});
