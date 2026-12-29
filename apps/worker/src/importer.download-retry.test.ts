import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobLog, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { ExporterType, Materialized, MediaFile, Source, SourceFile, SourceSession } from '@aim/core/plugins';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { declared } from '../test/helpers/entries.ts';
import { planRetry, requestRetry } from './retry.ts';
import { walkDir } from './sources/walk.ts';

/**
 * A camera download that fails for a file another instance already holds: the file keeps the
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
  /** While set, a batch waits for the signal the importer hands it and then reports `Download failed: Cancelled`, as the PTP session does. */
  hold = false;
  /** The signals the importer handed to `materializeMany`, and whether the one of the running batch was seen to abort. */
  readonly signals: Array<AbortSignal | undefined> = [];
  sawAbort = false;
  /** A line the camera asks the job log to show while a download runs (a busy camera says so); none when unset. */
  note: string | undefined;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async poll() {
    return [{ id: 'cam-dl', sourceKind: 'fake' as const, sourceInstance: 'fake', label: 'dl' }];
  }

  async open(): Promise<SourceSession> {
    const { dir } = this;
    return {
      volumeId: 'cam-dl',
      hasCameraFolders: async () => true,
      list: async function* () {
        for await (const f of walkDir(dir, { skipHidden: false })) yield { ...f, size: LISTED_SIZE, mtime: 0 };
      },
      materialize: async () => {
        throw new Error('downloads go through materializeMany');
      },
      materializeMany: (files: SourceFile[], workDir: string, signal?: AbortSignal, note?: (line: string) => void) => {
        if (this.note !== undefined) note?.(this.note);
        return this.batch(files, workDir, signal);
      },
      close: async () => {},
    };
  }

  /** One download call: held until its signal aborts, or each file copied (or failed) in turn. */
  private async *batch(files: SourceFile[], workDir: string, signal?: AbortSignal): AsyncGenerator<Materialized> {
    this.signals.push(signal);
    if (this.hold) {
      // Without the job's signal nothing would ever end this batch: fail it at once, so the test fails instead of hanging.
      if (signal === undefined) {
        for (const file of files) yield { file, error: 'no cancel signal was handed to the camera' };
        return;
      }
      await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })));
      this.sawAbort = true;
      for (const file of files) yield { file, error: 'Download failed: Cancelled' };
      return;
    }
    for (const file of files) {
      if ([...this.failing].some((name) => file.relpath.endsWith(name))) {
        yield { file, error: DOWNLOAD_ERROR };
        continue;
      }
      const local = path.join(workDir, ...file.relpath.split('/'));
      await mkdir(path.dirname(local), { recursive: true });
      await cp(path.join(this.dir, ...file.relpath.split('/')), local, { preserveTimestamps: true });
      yield { file, path: local };
    }
  }
}

/** An exporter that reports every file `done`, or `failed` for an instance configured with `refuse`. */
const stub = (typeId: string): ExporterType<z.ZodObject<{ refuse: z.ZodDefault<z.ZodBoolean> }>> => ({
  pluginKind: 'exporter',
  typeId,
  displayName: typeId,
  config: z.object({ refuse: z.boolean().default(false) }),
  create: (_id, config) => ({
    validate: async () => [],
    export: async function* (files: MediaFile[]) {
      for (const file of files) {
        yield config.refuse ? { file, status: 'failed' as const, error: `${typeId} is down` } : { file, status: 'done' as const, location: `${typeId}://${file.relpath}` };
      }
    },
  }),
});

describe('a camera download that fails for a file that landed elsewhere', { timeout: 15_000 }, () => { // whole-worker imports with a real exiftool under the lane's load (0.5 s measured)
  let worker: TestWorker;
  let cards: string;
  let cam: Camera;

  /** The exporters `ids`, in order; the ones in `refusing` fail every file. */
  function configure(ids: string[], refusing: string[] = []): void {
    const exporters = ids.map((id, order) => ({ id, type: `stub-${id}`, name: id, order, enabled: true, config: { refuse: refusing.includes(id) } }));
    const doc = { version: 1, general: { auto_import: false, thumbnails: false }, exporters, notifiers: [] };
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
    cam.hold = false;
    cam.signals.length = 0;
    cam.sawAbort = false;
    cam.note = undefined;
    // A fresh card for each case: no job, no dedupe row, no per-instance record.
    for (const table of [importedFileExporters, importedFiles, exportResults, jobFiles, jobs]) worker.db.delete(table).run();
  });

  it('a retried file whose download fails records a failed result for each instance it was retried against, and its next Retry asks only them', async () => {
    configure(['a', 'b', 'c'], ['b']);
    const first = await importCard();
    expect(first.status).toBe('partial');
    expect(planRetry(worker.db, first.id).files.map((f) => [f.relpath, f.instances])).toEqual([[FILE, ['b']]]);

    configure(['a', 'b', 'c']);
    cam.failing.add('IMG_0001.JPG');
    const second = await retry(first.id);

    expect(second.status).toBe('failed');
    // The file landed at `a` and `c`: it stays retryable (no reason), and the failure is recorded for `b` alone.
    expect(rowOf(second.id)).toMatchObject({ status: 'failed', reason: null, error: DOWNLOAD_ERROR });
    expect(failuresOf(second.id)).toEqual([['b', 'failed', DOWNLOAD_ERROR]]);
    expect(planRetry(worker.db, second.id).files.map((f) => [f.relpath, f.instances, f.landed])).toEqual([[FILE, ['b'], ['a', 'c']]]);
  });

  it('a per-instance re-run file whose download fails keeps its instance set, not every enabled instance', async () => {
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

  it('the instances that hold a file (their per-instance records) count as landed for a Retry of a re-run, so a read error again stays retryable', async () => {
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

  it('shows the job a line the camera session asks the job log for while it downloads', async () => {
    configure(['a']);
    cam.note = 'The camera is busy; AIM tries again for up to 2 minutes';

    const job = await importCard();

    const lines = worker.db.select().from(jobLog).where(eq(jobLog.job_id, job.id)).all().map((r) => `${r.level}: ${r.line}`);
    expect(lines).toContain('info: The camera is busy; AIM tries again for up to 2 minutes');
  });

  it('the job’s cancel reaches the camera session: a running download ends at once, and the job and its rows end cancelled with no result', async () => {
    configure(['a']);
    cam.hold = true;
    const id = await worker.queue.enqueue('cam-dl', 'manual', {});
    await vi.waitFor(() => expect(cam.signals).toHaveLength(1));
    expect(cam.signals[0]).toBeInstanceOf(AbortSignal);
    expect(cam.sawAbort).toBe(false);

    await worker.queue.cancel(id);
    await worker.queue.drain();

    // The fake camera saw the abort: the batch did not wait to the end of its download.
    expect(cam.sawAbort).toBe(true);
    const job = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    expect(job.status).toBe('cancelled');
    expect(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all().map((r) => [r.relpath, r.status, r.reason])).toEqual([[FILE, 'cancelled', null]]);
    expect(failuresOf(id)).toEqual([]);
  }, 20_000);
});
