import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType, MediaFile, Source, SourceFile, SourceSession } from '@aim/core/plugins';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import { planRetry, requestRetry } from './retry.ts';
import { walkDir } from './sources/walk.ts';

/**
 * A camera download that fails for a file another instance already holds (R232, R233, SW-B-04, SW-B-18, SW-B-19): the file keeps the
 * instances it was run for, as failed results, so its Retry asks only them, and it stays retryable where something holds it.
 */

const DCIM = 'DCIM/100MSDCF';
const LISTED_SIZE = 2048;
const FILE = `${DCIM}/IMG_0001.JPG`;
const DOWNLOAD_ERROR = "Download failed: Error (-7: 'PTP I/O Error')";

/** A camera that downloads in batches; the names in `failing` fail to download. */
class Camera implements Source {
  kind = 'fake' as const;
  readonly failing = new Set<string>();
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async poll() {
    return [{ id: 'cam-dl', sourceKind: 'fake' as const, sourceInstance: 'fake', label: 'dl' }];
  }

  async open(): Promise<SourceSession> {
    const { dir, failing } = this;
    return {
      volumeId: 'cam-dl',
      hasCameraFolders: async () => true,
      list: async function* () {
        for await (const f of walkDir(dir, { skipHidden: false })) yield { ...f, size: LISTED_SIZE, mtime: 0 };
      },
      materialize: async () => {
        throw new Error('downloads go through materializeMany');
      },
      materializeMany: async function* (files: SourceFile[], workDir: string) {
        for (const file of files) {
          if ([...failing].some((name) => file.relpath.endsWith(name))) {
            yield { file, error: DOWNLOAD_ERROR };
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

/** The `stub-b` instance refuses every file while `refuse.on` is set; every other instance reports `done`. */
const refuse = { on: false };
const stub = (typeId: string): ExporterType<z.ZodObject<Record<string, never>>> => ({
  pluginKind: 'exporter',
  typeId,
  displayName: typeId,
  config: z.object({}),
  create: () => ({
    validate: async () => [],
    export: async function* (files: MediaFile[]) {
      for (const file of files) {
        yield typeId === 'stub-b' && refuse.on
          ? { file, status: 'failed' as const, error: 'b is down' }
          : { file, status: 'done' as const, location: `${typeId}://${file.relpath}` };
      }
    },
  }),
});

describe('a camera download that fails for a file that landed elsewhere (R232, R233, SW-B-04)', () => {
  let worker: TestWorker;
  let cards: string;
  let cam: Camera;

  const instance = (id: string, order: number) => ({ id, type: `stub-${id}`, name: id, order, enabled: true, config: {} });
  function configure(ids: string[]): void {
    const doc = { version: 1, general: { auto_import: false, thumbnails: false }, exporters: ids.map(instance), notifiers: [] };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
  }
  async function run(enqueue: () => Promise<number>): Promise<JobRow> {
    const id = await enqueue();
    await worker.queue.drain();
    return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
  }
  const importCard = () => run(() => worker.queue.enqueue('cam-dl', 'manual', {}));
  const retry = (of: number) => run(() => requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, of));
  const rowOf = (jobId: number) => worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).get();
  const failuresOf = (jobId: number) =>
    worker.db
      .select()
      .from(exportResults)
      .where(eq(exportResults.job_id, jobId))
      .all()
      .map((r) => [r.exporter_id, r.status, r.error]);

  beforeAll(async () => {
    cards = await mkdtemp(path.join(tmpdir(), 'aim-dl-'));
    const dir = path.join(cards, 'cam', ...DCIM.split('/'));
    await mkdir(dir, { recursive: true });
    await writeTinyJpeg(path.join(dir, 'IMG_0001.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    cam = new Camera(path.join(cards, 'cam'));
    worker = await startWorker({ sources: [cam].map((s) => declared(s)) });
    for (const id of ['stub-a', 'stub-b', 'stub-c']) worker.plugins.register(stub(id));
    await worker.waitFor((s) => s.devices.some((d) => d.id === 'cam-dl' && d.state === 'waiting'), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await rm(cards, { recursive: true, force: true });
  });

  beforeEach(() => {
    cam.failing.clear();
    refuse.on = false;
    // A fresh card for each case: no job, no dedupe row, no per-instance record.
    for (const table of [importedFileExporters, importedFiles, exportResults, jobFiles, jobs]) worker.db.delete(table).run();
  });

  it('SW-B-04, R233: a retried file whose download fails records a failed result for each instance it was retried against, and its next Retry asks only them', async () => {
    configure(['a', 'b', 'c']);
    refuse.on = true;
    const first = await importCard();
    expect(first.status).toBe('partial');
    expect(planRetry(worker.db, first.id).files.map((f) => [f.relpath, f.instances])).toEqual([[FILE, ['b']]]);

    refuse.on = false;
    cam.failing.add('IMG_0001.JPG');
    const second = await retry(first.id);

    expect(second.status).toBe('failed');
    // The file landed at `a` and `c`: it stays retryable (no reason), and the failure is recorded for `b` alone.
    expect(rowOf(second.id)).toMatchObject({ status: 'failed', reason: null, error: DOWNLOAD_ERROR });
    expect(failuresOf(second.id)).toEqual([['b', 'failed', DOWNLOAD_ERROR]]);
    expect(planRetry(worker.db, second.id).files.map((f) => [f.relpath, f.instances, f.landed])).toEqual([[FILE, ['b'], ['a', 'c']]]);
  });

  it('R233, SW-B-19: a per-instance re-run file whose download fails keeps its instance set, not every enabled instance', async () => {
    configure(['a']);
    const first = await importCard();
    expect(first).toMatchObject({ status: 'success', files_done: 1 });

    configure(['a', 'b', 'c']);
    cam.failing.add('IMG_0001.JPG');
    const rerun = await importCard();

    expect(rerun.status).toBe('failed');
    expect(rowOf(rerun.id)).toMatchObject({ status: 'failed', reason: null, error: DOWNLOAD_ERROR });
    expect(failuresOf(rerun.id)).toEqual([
      ['b', 'failed', DOWNLOAD_ERROR],
      ['c', 'failed', DOWNLOAD_ERROR],
    ]);
    expect(planRetry(worker.db, rerun.id).files.map((f) => [f.relpath, f.instances])).toEqual([[FILE, ['b', 'c']]]);
  });

  it('R232, SW-B-18: the instances that hold a file (their per-instance records) count as landed for a Retry of a re-run, so a read error again stays retryable', async () => {
    configure(['a']);
    await importCard();
    configure(['a', 'b']);
    cam.failing.add('IMG_0001.JPG');
    const rerun = await importCard();
    // The chain of the re-run holds no result that landed; `a` holds the file by its record from the first job.
    expect(planRetry(worker.db, rerun.id).files.map((f) => [f.instances, f.landed])).toEqual([[['b'], ['a']]]);

    const again = await retry(rerun.id);

    expect(again.status).toBe('failed');
    expect(rowOf(again.id)).toMatchObject({ status: 'failed', reason: null, error: DOWNLOAD_ERROR });
    expect(failuresOf(again.id)).toEqual([['b', 'failed', DOWNLOAD_ERROR]]);
    expect(planRetry(worker.db, again.id).files.map((f) => [f.instances, f.landed])).toEqual([[['b'], ['a']]]);
  });

  it('keeps a file nothing landed at a read error: no record, no result, so no Retry', async () => {
    configure(['a']);
    cam.failing.add('IMG_0001.JPG');
    const first = await importCard();

    expect(first.status).toBe('failed');
    expect(rowOf(first.id)).toMatchObject({ status: 'failed', reason: 'read_error', error: DOWNLOAD_ERROR });
    expect(failuresOf(first.id)).toEqual([]);
  });
});
