import { copyFile, cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobLog, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType, MediaFile, TransformerType } from '@aim/core/plugins';
import { z } from 'zod';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { WORK_RESERVE_BYTES } from './fsutil.ts';

/** D5, C4-04: when the transforms' outputs will not fit in the work dir, the job exports the originals with one warning. */

// What `freeBytes` says while a test sets `space.free`: the work dir's room.
const space = vi.hoisted(() => ({ free: undefined as number | undefined }));
vi.mock('./fsutil.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./fsutil.ts')>();
  return { ...real, freeBytes: (dir: string) => (space.free === undefined ? real.freeBytes(dir) : Promise.resolve(space.free)) };
});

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

const CARDS = ['space-a', 'space-b', 'space-c', 'space-d'];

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
  space.free = undefined;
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
const skipLines = (jobId: number): string[] => logOf(jobId).filter((l) => l.includes('transforms are skipped'));

describe('the work-space estimate before the transforms (D5, C4-04)', () => {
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
    expect(lines[0]).toMatch(/^warn: Not enough free space in .*work.* for the transforms' output: about .+ needed, .+ free, .+ kept in reserve; the transforms are skipped and the originals are exported$/);
    // Nothing was derived: the transform phase never began.
    expect(logOf(job.id).some((l) => l.includes('Transform "'))).toBe(false);
  });

  it('runs the transforms when the outputs fit exactly beyond the reserve', async () => {
    configure(true);
    const first = await importCard('space-b');
    // The estimate of this card: every file a copier derives is as big as its source (factor 1), so the job's bytes.
    const need = first.bytes_total ?? 0;
    expect(need).toBeGreaterThan(0);
    expect(received.some((r) => r.startsWith('copy:'))).toBe(true);

    received.length = 0;
    transformCalls = 0;
    space.free = WORK_RESERVE_BYTES + need;
    const job = await importCard('space-c');
    expect(job.status).toBe('success');
    expect(transformCalls).toBeGreaterThan(0);
    expect(received.some((r) => r.startsWith('copy:'))).toBe(true);
    expect(skipLines(job.id)).toEqual([]);
  });

  it('skips by one byte short of the estimate', async () => {
    configure(true);
    space.free = WORK_RESERVE_BYTES + 1;
    const job = await importCard('space-d');
    expect(job.status).toBe('success');
    expect(transformCalls).toBe(0);
    expect(received.some((r) => r.startsWith('copy:'))).toBe(false);
    expect(skipLines(job.id)).toHaveLength(1);
  });

  it('asks nothing of the disk when the job has no transform', async () => {
    worker.db
      .update(settings)
      .set({ value: JSON.stringify({ version: 1, general: { auto_import: false, thumbnails: false }, exporters: [{ id: 'tap', type: 'tap-space', name: 'tap', enabled: true, order: 0, config: {} }], transforms: [] }) })
      .where(eq(settings.key, 'app'))
      .run();
    worker.settings.reload();
    space.free = 0;
    const job = await importCard('space-a');
    expect(job.status).toBe('success');
    expect(skipLines(job.id)).toEqual([]);
  });
});
