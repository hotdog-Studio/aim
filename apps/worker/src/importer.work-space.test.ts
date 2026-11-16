import { copyFile, cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { exportResults, jobFiles, jobLog, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType, MediaFile, TransformerType } from '@aim/core/plugins';
import { z } from 'zod';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { WORK_RESERVE_BYTES } from './fsutil.ts';

/** D5, C4-04: when the transforms' outputs will not fit in the work dir, the job exports the originals with one warning. */

// What `freeBytes` says of a job's work dir (`…/work/<id>`) while a test sets `space.free`: the harness cannot hand the worker's import deps a
// `freeBytes`, so the module is mocked, for the work dirs alone (no other reader of the disk, the Folder exporter's, sees it).
const space = vi.hoisted(() => ({ free: undefined as number | undefined }));
vi.mock('./fsutil.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./fsutil.ts')>();
  const isWorkDir = (dir: string): boolean => path.basename(path.dirname(dir)) === 'work' && /^[0-9]+$/.test(path.basename(dir));
  return { ...real, freeBytes: (dir: string) => (space.free !== undefined && isWorkDir(dir) ? Promise.resolve(space.free) : real.freeBytes(dir)) };
});

/** Room for any job: no case reads the real disk's free space, which a nearly full runner could not give. */
const PLENTY = 1024 ** 4;

let worker: TestWorker;
/** What the recording exporter was handed, per job: `relpath` and `variant` of each file. */
const received: string[] = [];
let transformCalls = 0;

const recorder: ExporterType<z.ZodObject<Record<string, never>>> = {
  pluginKind: 'exporter',
  typeId: 'tap-space',
  displayName: 'tap-space',
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (files: MediaFile[]) {
      for (const f of files) {
        received.push(`${f.variant ?? 'original'}:${path.posix.basename(f.relpath)}`);
        yield { file: f, status: 'done' as const, location: `remote/${path.posix.basename(f.relpath)}` };
      }
    },
  }),
};

/** Copies each file to `<name>.copy` in the work dir as the `copy` variant; the original is replaced with `keep_original` off. */
const copier: TransformerType = {
  pluginKind: 'transformer',
  typeId: 'work-copier',
  displayName: 'Copier',
  config: z.object({}),
  create: () => ({
    transform: async function* (files, ctx) {
      await mkdir(ctx.workDir, { recursive: true });
      for (const file of files) {
        transformCalls += 1;
        const out = path.join(ctx.workDir, `${path.basename(file.path)}.copy`);
        await copyFile(file.path, out);
        yield file;
        yield { path: out, relpath: file.relpath, variant: 'copy' } as unknown as MediaFile;
      }
    },
  }),
};

const CARDS = ['space-a', 'space-b', 'space-c', 'space-d', 'space-e'];

beforeAll(async () => {
  worker = await startWorker({
    fixtureCards: ['basic'],
    prepare: async (fakeDir) => {
      await Promise.all(CARDS.map((name) => cp(path.join(fakeDir, 'basic'), path.join(fakeDir, name), { recursive: true, preserveTimestamps: true })));
    },
  });
  worker.plugins.register(recorder);
  worker.plugins.register(copier);
  await worker.waitFor((s) => CARDS.every((c) => s.devices.some((d) => d.id === `fake-${c}` && d.state === 'waiting')), 15_000);
}, 60_000);

afterAll(async () => {
  await worker?.stop();
});

beforeEach(() => {
  received.length = 0;
  transformCalls = 0;
  space.free = PLENTY;
});

function configure(keepOriginal: boolean): void {
  worker.db
    .update(settings)
    .set({
      value: JSON.stringify({
        version: 1,
        general: { auto_import: false, thumbnails: false },
        exporters: [{ id: 'tap', type: 'tap-space', name: 'tap', enabled: true, order: 0, config: {} }],
        transforms: [{ id: 'copy', type: 'work-copier', name: 'Copier', enabled: true, order: 0, keep_original: keepOriginal, config: {} }],
      }),
    })
    .where(eq(settings.key, 'app'))
    .run();
  worker.settings.reload();
}

async function importCard(card: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(`fake-${card}`, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

const logOf = (jobId: number): string[] =>
  worker.db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => `${r.level}: ${r.line}`);
const skipLines = (jobId: number): string[] => logOf(jobId).filter((l) => l.includes('Transforms skipped'));
/** The variants the job's exporters reported a result for: '' is an original. */
const variantsOf = (jobId: number): string[] => [...new Set(worker.db.select().from(exportResults).where(eq(exportResults.job_id, jobId)).all().map((r) => r.variant ?? ''))].sort();

// A real worker, a real import and the transforms' child processes: the 20 s the conventions give such a case, not vitest's 5 s a loaded machine runs out of.
describe('the work-space estimate before the transforms (D5, C4-04)', { timeout: 20_000 }, () => {
  it('skips the transforms and exports the originals, with one warning that names the estimate and the free space, when the outputs do not fit', async () => {
    configure(false);
    space.free = WORK_RESERVE_BYTES; // nothing beyond the reserve is free
    const job = await importCard('space-a');

    expect(job.status).toBe('success');
    expect(transformCalls).toBe(0);
    expect(received.length).toBeGreaterThan(0);
    // keep_original is off, and the ORIGINAL is exported: never nothing.
    expect(received.every((r) => r.startsWith('original:'))).toBe(true);
    const lines = skipLines(job.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^warn: Transforms skipped: they need about .+, 0 B free in .*work.* beyond the 1 GiB reserve; the originals are exported. Free space, then Forget history on the card and import again to make them$/);
    // Nothing was derived: only the originals have results.
    expect(variantsOf(job.id)).toEqual(['']);
  });

  it('pins the boundary: the outputs that fit exactly beyond the reserve run, one byte short skips (the estimate is at most the free space less the reserve)', async () => {
    configure(true);
    const first = await importCard('space-b');
    expect(variantsOf(first.id)).toEqual(['', 'copy']);
    // The estimate of an identical card: the copier is a type the table does not know (factor 1) over every file it is given.
    const need = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, first.id)).all().filter((r) => r.status === 'imported').reduce((sum, r) => sum + (r.size ?? 0), 0);
    expect(need).toBeGreaterThan(0);

    transformCalls = 0;
    space.free = WORK_RESERVE_BYTES + need - 1;
    const short = await importCard('space-c');
    expect(short.status).toBe('success');
    expect(transformCalls).toBe(0);
    expect(variantsOf(short.id)).toEqual(['']);
    expect(skipLines(short.id)).toHaveLength(1);

    transformCalls = 0;
    space.free = WORK_RESERVE_BYTES + need;
    const exact = await importCard('space-d');
    expect(exact.status).toBe('success');
    expect(transformCalls).toBeGreaterThan(0);
    expect(variantsOf(exact.id)).toEqual(['', 'copy']);
    expect(skipLines(exact.id)).toEqual([]);
  });

  it('asks nothing of the disk when the job has no transform', async () => {
    worker.db
      .update(settings)
      .set({ value: JSON.stringify({ version: 1, general: { auto_import: false, thumbnails: false }, exporters: [{ id: 'tap', type: 'tap-space', name: 'tap', enabled: true, order: 0, config: {} }], transforms: [] }) })
      .where(eq(settings.key, 'app'))
      .run();
    worker.settings.reload();
    space.free = 0;
    const job = await importCard('space-e');
    expect(job.status).toBe('success');
    expect(received.length).toBeGreaterThan(0);
    expect(skipLines(job.id)).toEqual([]);
  });
});
