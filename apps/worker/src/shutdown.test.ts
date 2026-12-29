import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { exportResults, importedFiles, jobFiles, jobLog, jobs, notificationLog, notifications, openDb, settings, volumes } from '@aim/core/db';
import type { Db, JobRow } from '@aim/core/db';
import type { JobView } from '@aim/core/events';
import type { NotifyEvent } from '@aim/core/notifications';
import type { ExporterType, FileResult, NotifierType, Source } from '@aim/core/plugins';
import { uploadVolumeId } from '@aim/core/upload';
import { copyCard, fixtureCard } from '../../../test/helpers/cards.ts';
import { writeTinyJpeg } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import { createWorker } from './app.ts';
import { asCompleted } from './arrivals.ts';
import type { WorkerHandle } from './app.ts';
import { NotFoundError } from './errors.ts';
import { folderExporter } from './exporters/folder.ts';
import type { FinishingReport } from './finishing.ts';
import type { FolderConfigSchema } from './exporters/folder.ts';
import { runImport } from './importer.ts';
import type { ImportDeps } from './importer.ts';
import { CancelToken } from './jobs.ts';
import { INTERRUPTED, failUnfinished, hasDirtyShutdown } from './lifecycle.ts';
import { UploadSource } from './sources/upload.ts';
import { NO_TIME_LIMIT } from './timing.ts';

// A pass-through spy, so a test can look at the world at the moment the shutdown fails the running jobs.
vi.mock('./lifecycle.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lifecycle.ts')>();
  return { ...actual, failUnfinished: vi.fn(actual.failUnfinished) };
});

const DCIM = path.join('DCIM', '100MSDCF');
/** What the stuck file of the grace test has moved when the worker stops. */
const PARTIAL_BYTES = 40;

/** The folder exporter, slowed down so a test can stop the worker while a job is part way. */
const slowFolder: ExporterType<typeof FolderConfigSchema> = {
  ...folderExporter,
  typeId: 'slow-folder',
  create: (id, config) => {
    const inner = folderExporter.create(id, config);
    return {
      ...inner,
      export: async function* (files, ctx) {
        for await (const r of inner.export(files, ctx)) {
          yield r;
          await delay(150);
        }
      },
    };
  },
};

let dirs: string[] = [];
let workers: WorkerHandle[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'aim-shutdown-'));
  dirs.push(dir);
  return dir;
}

async function startRaw(configDir: string, env: NodeJS.ProcessEnv = {}, sources?: Source[]): Promise<WorkerHandle> {
  const worker = await createWorker({
    configDir,
    port: 0,
    log: () => {},
    env: { TZ: 'UTC', ...env },
    ...(sources ? { sources } : {}),
  });
  workers.push(worker);
  return worker;
}

afterEach(async () => {
  for (const w of workers) await w.stop(1000).catch(() => {});
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  workers = [];
  dirs = [];
});

/** Polls the worker's cards every 25 ms until `pred` holds; throws after 15 s. */
async function until(worker: WorkerHandle, pred: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await worker.devices.tick();
    await delay(25);
  }
}

/** Reads the database file: a stopped worker's own handle is closed. */
function readDb<T>(configDir: string, read: (db: Db) => T): T {
  const db: Db = openDb(path.join(configDir, 'aim.db'));
  try {
    return read(db);
  } finally {
    db.sqlite.close();
  }
}

const readJob = (configDir: string, jobId: number): JobRow =>
  readDb(configDir, (db) => db.select().from(jobs).where(eq(jobs.id, jobId)).get()!);

const fileStatuses = (configDir: string, jobId: number): Array<string | null> =>
  readDb(configDir, (db) => db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all().map((f) => f.status));

/** A notifier type whose every send is `send()`. */
const notifierType = (typeId: string, send: () => Promise<void>): NotifierType => ({
  pluginKind: 'notifier',
  typeId,
  displayName: typeId,
  config: z.object({}),
  create: () => ({ validate: async () => [], test: async () => ({ ok: true, message: 'ok' }), send }),
});

describe('stop() with a job running', () => {
  it('ends the job failed/interrupted at a file boundary and leaves no work dir', async () => {
    const configDir = await tempDir();
    const fakeDir = path.join(configDir, 'fake');
    const dir = path.join(fakeDir, 'card', DCIM);
    await mkdir(dir, { recursive: true });
    for (let i = 1; i <= 10; i++) {
      const sec = String(i).padStart(2, '0');
      await writeTinyJpeg(path.join(dir, `DSC${sec}.JPG`), { DateTimeOriginal: `2026:10:23 14:30:${sec}` });
    }
    const worker = await startRaw(configDir, { AIM_FAKE_DEVICES: fakeDir });
    worker.plugins.register(slowFolder);
    await until(worker, () => worker.devices.list().some((d) => d.id === 'fake-card' && d.state === 'waiting'));
    const doc = {
      version: 1,
      // The job is started by hand; with auto_import on, the reload would start the card.
      general: { auto_import: false },
      exporters: [
        { id: 'nas', type: 'slow-folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(configDir, 'nas') } },
      ],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    const jobId = await worker.queue.enqueue('fake-card', 'manual');
    await until(worker, () => (worker.queue.view(jobId)?.files_done ?? 0) >= 1);

    await worker.stop(5000);

    const db: Db = openDb(path.join(configDir, 'aim.db'));
    try {
      const job = db.select().from(jobs).where(eq(jobs.id, jobId)).get()!;
      expect(job).toMatchObject({ status: 'failed', message: 'interrupted' });
      expect(job.finished_at).toBeTruthy();
      const files = db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();
      const imported = files.filter((f) => f.status === 'imported');
      expect(imported.length).toBeGreaterThanOrEqual(1);
      expect(imported.length).toBeLessThan(10);
      expect(files.filter((f) => f.status === 'cancelled')).toHaveLength(10 - imported.length);
      const indexed = db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-card')).all();
      expect(indexed).toHaveLength(imported.length);
    } finally {
      db.sqlite.close();
    }
    expect(existsSync(path.join(configDir, 'work', String(jobId)))).toBe(false);
    // The job ended at a file boundary inside the grace: no copy was cut off, so nothing marks the shutdown.
    expect(hasDirtyShutdown(configDir)).toBe(false);
  }, 60_000);
});

describe('stop() with a job that outlives the grace', () => {
  it("fails the job as interrupted itself; the run's own late end leaves it so, in the row and every terminal event", async () => {
    let stuck = false;
    let release = (): void => {};
    // Its first file ends only on `release()`, and it never looks at ctx.cancelled().
    const deaf: ExporterType = {
      pluginKind: 'exporter',
      typeId: 'deaf',
      displayName: 'Deaf',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        export: async function* (files, ctx) {
          for (const file of files) {
            // Some of the stuck file's bytes have moved: the live view shows them, the rows (which hold no finished file yet) do not.
            ctx.progress(PARTIAL_BYTES);
            stuck = true;
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            yield { file, status: 'done' as const };
          }
        },
      }),
    };
    const configDir = await tempDir();
    const fakeDir = path.join(configDir, 'fake');
    await mkdir(path.join(fakeDir, 'card', DCIM), { recursive: true });
    await writeTinyJpeg(path.join(fakeDir, 'card', DCIM, 'DSC01.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    const worker = await startRaw(configDir, { AIM_FAKE_DEVICES: fakeDir });
    worker.plugins.register(deaf);
    // A notifier that answers once the released run has written its late end (its files_done), so its delivery needs the drain after
    // failRunning and the late write is sure to come before the database closes, however slow the box is.
    let lateJob = 0;
    const lateEndWritten = (): boolean => worker.db.select().from(jobs).where(eq(jobs.id, lateJob)).get()?.files_done === 1;
    worker.plugins.register(
      notifierType('slow', async () => {
        while (!lateEndWritten()) await delay(10); // NOSONAR S9382: waits for one write the run makes after the release, polling the row
      }),
    );
    await until(worker, () => worker.devices.list().some((d) => d.id === 'fake-card' && d.state === 'waiting'));
    const doc = {
      version: 1,
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'deaf', name: 'NAS', order: 0, enabled: true, config: {} }],
      notifiers: [{ id: 'phone', type: 'slow', name: 'Phone', events: ['job.problem'] }],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    const jobId = await worker.queue.enqueue('fake-card', 'manual');
    lateJob = jobId;
    await until(worker, () => stuck);
    // Progress frames are `job` events too: only the frames a job ends with count. The first
    // one is failRunning's: the row as it wrote it is kept, and the stuck file is let go, so the
    // job's own run goes on to its end while the worker closes.
    const terminal: JobView[] = [];
    let failedRow: JobRow | undefined;
    worker.bus.on((e) => {
      const live = e.type === 'job' && ['queued', 'running'].includes(e.job.status);
      if (e.type !== 'job' || e.job.id !== jobId || live) return;
      terminal.push(e.job);
      if (terminal.length === 1) {
        failedRow = worker.db.select().from(jobs).where(eq(jobs.id, jobId)).get();
        release();
      }
    });
    const dispatch = vi.spyOn(worker.notify, 'dispatch');

    // The marker must be down before the jobs are failed: a kill between the two steps cannot lose it.
    const real = await vi.importActual<typeof import('./lifecycle.ts')>('./lifecycle.ts');
    let markedBeforeFail: boolean | undefined;
    vi.mocked(failUnfinished).mockImplementationOnce((...args) => {
      markedBeforeFail = real.hasDirtyShutdown(configDir);
      return real.failUnfinished(...args);
    });

    await worker.stop(500);
    expect(markedBeforeFail).toBe(true);
    // Stopped already: a second stop would only wait for nothing.
    workers = workers.filter((w) => w !== worker);
    // The stop did not wait for the deaf run: only failRunning's frame releases it, and that frame is in already (a stop that waited would never
    // return, and the case's own bound ends it). No wall-clock figure: it would only measure the box.
    expect(terminal.map((v) => v.status)).toEqual(['failed']);
    const rowAtStop = readJob(configDir, jobId);
    // failRunning cut a job off mid-copy: the next start sweeps the partial copies it may have left.
    expect(hasDirtyShutdown(configDir)).toBe(true);
    // The run, released, has ended too: the queue holds nothing.
    await worker.queue.drain();

    // One terminal event and one job.problem, both failRunning's: the run's own end (a cancel
    // for `interrupted`) streams nothing and sends nothing.
    expect(terminal.map((v) => v.status)).toEqual(['failed']);
    const problems = dispatch.mock.calls.map(([ev]) => ev).filter((ev) => ev.name === 'job.problem');
    expect(problems.map((ev) => [ev.job?.id, ev.message])).toEqual([[jobId, 'interrupted']]);
    // The grace was spent, yet the drain gave it time to go out.
    expect(readDb(configDir, (db) => db.select().from(notificationLog).all())).toMatchObject([
      { notifier_id: 'phone', event: 'job.problem', job_id: jobId, ok: 1 },
    ]);
    expect(failedRow).toMatchObject({ status: 'failed', message: 'interrupted', files_done: 0, bytes_done: 0 });
    expect(failedRow?.finished_at).toBeTruthy();
    // The frame is the live view the queue held, not the row's recomputed counters: the stuck file's moved bytes are in it, and failRunning's row counts only what landed.
    expect(terminal[0]).toMatchObject({ files_done: 0, bytes_done: PARTIAL_BYTES });
    // Its late end rewrites the counters only: status, message, phase and finished_at stay as
    // failRunning wrote them. The stuck file, let go, landed after failRunning; the counters follow it.
    const row = readJob(configDir, jobId);
    expect(row).toMatchObject({
      status: 'failed',
      message: 'interrupted',
      phase: failedRow?.phase,
      finished_at: rowAtStop.finished_at,
      files_done: 1,
    });
    expect(row.finished_at).toBe(failedRow?.finished_at);
    expect(fileStatuses(configDir, jobId)).toEqual(['imported']);
  }, 60_000);

  it('keeps the end failRunning wrote while the thumbnails were made', async () => {
    const configDir = await tempDir();
    const fakeDir = path.join(configDir, 'fake');
    await mkdir(path.join(fakeDir, 'card', DCIM), { recursive: true });
    for (const sec of ['01', '02']) {
      await writeTinyJpeg(path.join(fakeDir, 'card', DCIM, `DSC${sec}.JPG`), { DateTimeOriginal: `2026:10:23 14:30:${sec}` });
    }
    const worker = await startRaw(configDir, { AIM_FAKE_DEVICES: fakeDir });
    await until(worker, () => worker.devices.list().some((d) => d.id === 'fake-card' && d.state === 'waiting'));
    const doc = {
      version: 1,
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(configDir, 'nas') } }],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    const { id } = worker.db
      .insert(jobs)
      .values({ volume_id: 'fake-card', trigger: 'manual', status: 'running' })
      .returning({ id: jobs.id })
      .get();
    const token = new CancelToken();
    const failedAt = new Date('2026-10-25T10:00:00.000Z');
    const events: NotifyEvent[] = [];
    const deps: ImportDeps = {
      db: worker.db,
      bus: worker.bus,
      devices: worker.devices,
      settings: worker.settings,
      plugins: worker.plugins,
      queue: worker.queue,
      configDir,
      tz: 'UTC',
      // The step outlives the grace: the shutdown cancels the job, then failRunning ends its row.
      makeThumbs: (jobId) => {
        token.cancel(INTERRUPTED);
        failUnfinished(worker.db, INTERRUPTED, failedAt, [jobId]);
        return Promise.resolve({ made: 0, had: 0, checksums: new Map() });
      },
      notify: (ev) => events.push(ev),
    };

    const status = await runImport(deps, { id, volumeId: 'fake-card', trigger: 'manual' }, token);

    expect(status).toBe('failed');
    expect(worker.db.select().from(jobs).where(eq(jobs.id, id)).get()).toMatchObject({
      status: 'failed',
      message: 'interrupted',
      finished_at: failedAt.toISOString(),
      files_done: 0,
    });
    expect(events).toEqual([]);
  }, 60_000);
});

describe('a job the shutdown failed while its finish still reads files', () => {
  /** An exporter that copies nothing and hashes nothing, as a remote or Immich one reports no xxh128: the finish reads each file for its checksum. */
  const nohash: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'nohash',
    displayName: 'nohash',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      export: async function* (files) {
        for (const file of files) yield { file, status: 'done' as const, location: `remote://${file.relpath}` };
      },
    }),
  };

  it('keeps the end failRunning wrote, whatever its files and counters say', async () => {
    const configDir = await tempDir();
    const fakeDir = path.join(configDir, 'fake');
    await mkdir(path.join(fakeDir, 'card', DCIM), { recursive: true });
    for (const sec of ['01', '02']) {
      // A known camera body for each file (two files of one body would be compared by the duplicate check, which reads them), so the finish reads each file once more for the checksum a later import compares by.
      await writeTinyJpeg(path.join(fakeDir, 'card', DCIM, `DSC${sec}.JPG`), {
        DateTimeOriginal: `2026:10:23 14:30:${sec}`,
        Make: 'SONY',
        Model: 'ILCE-9M3',
        'XMP-aux:SerialNumber': `30123${sec}`,
      });
    }
    const worker = await startRaw(configDir, { AIM_FAKE_DEVICES: fakeDir });
    await until(worker, () => worker.devices.list().some((d) => d.id === 'fake-card' && d.state === 'waiting'));
    worker.plugins.register(nohash);
    const doc = { version: 1, general: { auto_import: false }, exporters: [{ id: 'far', type: 'nohash', name: 'Far', order: 0, enabled: true, config: {} }] };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    const { id } = worker.db.insert(jobs).values({ volume_id: 'fake-card', trigger: 'manual', status: 'running' }).returning({ id: jobs.id }).get();
    const token = new CancelToken();
    const failedAt = new Date('2026-10-25T10:00:00.000Z');
    const events: NotifyEvent[] = [];
    // The shutdown comes as the finish starts reading the first file for its checksum: the one await left between the finish's two looks at its row.
    const original = worker.queue.updateView.bind(worker.queue);
    let reading = 0;
    const spy = vi.spyOn(worker.queue, 'updateView').mockImplementation((jobId, patch) => {
      original(jobId, patch);
      const phase = worker.db.select({ phase: jobs.phase }).from(jobs).where(eq(jobs.id, jobId)).get()?.phase;
      if (jobId === id && phase === 'finishing' && patch.current_file !== undefined && reading++ === 0) {
        token.cancel(INTERRUPTED);
        failUnfinished(worker.db, INTERRUPTED, failedAt, [jobId]);
      }
    });
    const deps: ImportDeps = {
      db: worker.db,
      bus: worker.bus,
      devices: worker.devices,
      settings: worker.settings,
      plugins: worker.plugins,
      queue: worker.queue,
      configDir,
      tz: 'UTC',
      notify: (ev) => events.push(ev),
    };

    let status: string;
    try {
      status = await runImport(deps, { id, volumeId: 'fake-card', trigger: 'manual' }, token);
    } finally {
      spy.mockRestore();
    }

    expect(reading).toBeGreaterThan(0);
    expect(status).toBe('failed');
    expect(worker.db.select().from(jobs).where(eq(jobs.id, id)).get()).toMatchObject({
      status: 'failed',
      message: 'interrupted',
      finished_at: failedAt.toISOString(),
      files_done: 2,
    });
    expect(events).toEqual([]);
  }, 60_000);
});

describe('an orderly stop finishes the file in flight, however long it takes', () => {
  /** A worker with a card of one file and an exporter whose first file ends only on `release()`, having moved PARTIAL_BYTES of it. */
  async function holdingOne(reports: FinishingReport[], movesBytes = true, finishingQuietMs?: number) {
    const state = { stuck: false, release: (): void => {} };
    const held: ExporterType = {
      pluginKind: 'exporter',
      typeId: 'held',
      displayName: 'Held',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        export: async function* (files, ctx) {
          for (const file of files) {
            if (movesBytes) ctx.progress(PARTIAL_BYTES, file.relpath);
            state.stuck = true;
            await new Promise<void>((resolve) => {
              state.release = resolve;
            });
            yield { file, status: 'done' as const };
          }
        },
      }),
    };
    const configDir = await tempDir();
    const fakeDir = path.join(configDir, 'fake');
    await mkdir(path.join(fakeDir, 'card', DCIM), { recursive: true });
    await writeTinyJpeg(path.join(fakeDir, 'card', DCIM, 'DSC01.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    const worker = await createWorker({
      configDir,
      port: 0,
      log: () => {},
      env: { TZ: 'UTC', AIM_FAKE_DEVICES: fakeDir },
      reportFinishing: (report) => reports.push(report),
      finishingQuietMs,
    });
    workers.push(worker);
    worker.plugins.register(held);
    await until(worker, () => worker.devices.list().some((d) => d.id === 'fake-card' && d.state === 'waiting'));
    const doc = { version: 1, general: { auto_import: false }, exporters: [{ id: 'nas', type: 'held', name: 'NAS', order: 0, enabled: true, config: {} }] };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    const jobId = await worker.queue.enqueue('fake-card', 'manual');
    await until(worker, () => state.stuck);
    return { worker, configDir, jobId, state };
  }

  it('waits for a file that lands long after the old 30 s grace would have (here: after any bound), says it is finishing it, and ends the job interrupted with the file imported', async () => {
    const reports: FinishingReport[] = [];
    const { worker, configDir, jobId, state } = await holdingOne(reports);
    const size = (await stat(path.join(configDir, 'fake', 'card', DCIM, 'DSC01.JPG'))).size;

    const dispatch = vi.spyOn(worker.notify, 'dispatch');
    const stopping = worker.stop(NO_TIME_LIMIT);
    const early = await Promise.race([stopping.then(() => 'stopped' as const), delay(1300).then(() => 'waiting' as const)]);
    expect(early).toBe('waiting');
    // At once, and again a second later: the sign of life the supervisor's bounds count from. The second one is waited for, not read at an instant.
    await vi.waitFor(() => expect(reports.length).toBeGreaterThanOrEqual(2), { timeout: 15_000 });
    expect(reports[0]).toEqual({ file: 'DSC01.JPG', bytesDone: PARTIAL_BYTES, bytesTotal: size, files: 1 });
    expect(readJob(configDir, jobId).status).toBe('running');

    state.release();
    await stopping;
    workers = workers.filter((w) => w !== worker);

    // The last file landed while the stop waited for it, and nothing is left to do: the job reads as what its files say, and tells what the stop left out.
    expect(readJob(configDir, jobId)).toMatchObject({ status: 'success', message: null, files_done: 1 });
    expect(fileStatuses(configDir, jobId)).toEqual(['imported']);
    const sentEvents = dispatch.mock.calls.map(([ev]) => [ev.name, ev.job?.id]);
    expect(sentEvents).toContainEqual(['job.finished', jobId]);
    expect(sentEvents.filter(([name]) => name === 'job.problem')).toEqual([]);
    expect(readDb(configDir, (db) => db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((l) => l.line ?? ''))).toContainEqual(expect.stringContaining('the stop left out'));
    // Nothing was cut off: no copy to sweep.
    expect(hasDirtyShutdown(configDir)).toBe(false);
    const sent = reports.length;
    await delay(1200);
    expect(reports).toHaveLength(sent);
  }, 30_000);

  it('a step hung with no file in flight (the exporter has moved no byte of any file) sends no report: the supervisor has no sign of life to count', async () => {
    const reports: FinishingReport[] = [];
    const { worker, state } = await holdingOne(reports, false);
    const stopping = worker.stop(NO_TIME_LIMIT);
    const early = await Promise.race([stopping.then(() => 'stopped' as const), delay(2300).then(() => 'waiting' as const)]);
    expect(early).toBe('waiting');
    expect(reports).toEqual([]);
    state.release();
    await stopping;
    workers = workers.filter((w) => w !== worker);
  }, 30_000);

  it('a stop asked over the route with a job that never ends and names no file ends after the quiet time: the jobs are failed in order, the dirty mark is written, the worker closes', async () => {
    const { worker, configDir, jobId } = await holdingOne([], false, 600);
    const base = `http://127.0.0.1:${worker.port}`;
    const auth = { Authorization: `Bearer ${worker.token}`, 'Content-Type': 'application/json' };

    expect((await fetch(`${base}/shutdown`, { method: 'POST', headers: auth, body: '{}' })).status).toBe(202);
    await delay(300);
    expect(readJob(configDir, jobId).status).toBe('running');

    await vi.waitFor(() => expect(readJob(configDir, jobId)).toMatchObject({ status: 'failed', message: 'interrupted' }), { timeout: 15_000 });
    expect(hasDirtyShutdown(configDir)).toBe(true);
    await vi.waitFor(() => expect(worker.db.sqlite.open).toBe(false), { timeout: 20_000 });
    workers = workers.filter((w) => w !== worker);
  }, 30_000);

  it('a file in flight is waited for however long, the quiet time notwithstanding: the worker is still stopping long after it, and the file lands', async () => {
    const reports: FinishingReport[] = [];
    const { worker, configDir, jobId, state } = await holdingOne(reports, true, 600);
    const stopping = worker.stop(NO_TIME_LIMIT);
    const early = await Promise.race([stopping.then(() => 'stopped' as const), delay(3000).then(() => 'waiting' as const)]);
    expect(early).toBe('waiting');
    expect(readJob(configDir, jobId).status).toBe('running');

    state.release();
    await stopping;
    workers = workers.filter((w) => w !== worker);
    expect(fileStatuses(configDir, jobId)).toEqual(['imported']);
    expect(hasDirtyShutdown(configDir)).toBe(false);
  }, 30_000);

  it('Quit now (the route with { "now": true }) ends the wait: the job is interrupted, the half copy is marked for the sweep, and the worker closes', async () => {
    const { worker, configDir, jobId, state } = await holdingOne([]);
    const base = `http://127.0.0.1:${worker.port}`;
    const auth = { Authorization: `Bearer ${worker.token}`, 'Content-Type': 'application/json' };

    const orderly = await fetch(`${base}/shutdown`, { method: 'POST', headers: auth, body: '{}' });
    expect(orderly.status).toBe(202);
    await delay(300);
    expect(readJob(configDir, jobId).status).toBe('running');

    const now = await fetch(`${base}/shutdown`, { method: 'POST', headers: auth, body: JSON.stringify({ now: true }) });
    expect(now.status).toBe(202);
    // failRunning wrote the end at once, the file still held: it is let go now, and the worker closes its database.
    await vi.waitFor(() => expect(readJob(configDir, jobId)).toMatchObject({ status: 'failed', message: 'interrupted' }), { timeout: 15_000 });
    expect(hasDirtyShutdown(configDir)).toBe(true);
    state.release();
    await vi.waitFor(() => expect(worker.db.sqlite.open).toBe(false), { timeout: 20_000 });
    workers = workers.filter((w) => w !== worker);
  }, 30_000);
});

describe('an orderly stop is soft, a cancel and Quit now are hard', () => {
  /**
   * A card of two files and an exporter that sends both at once, like Immich or rclone: each file ends when its own gate opens (`gates[i]()`) or, aborted, when the
   * job's hard signal fires. `ends` counts the files the hard signal cut off; `returned` is set when the importer stopped reading the exporter before it ended.
   */
  async function sendingTwo(reports: FinishingReport[] = [], mode: 'plain' | 'held' | 'drops' = 'plain') {
    const state = { started: 0, ends: 0, returned: false, gates: [] as Array<() => void> };
    const pair: ExporterType = {
      pluginKind: 'exporter',
      typeId: 'pair',
      displayName: 'Pair',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        export: async function* (files, ctx) {
          const sending = files.map(async (file, i): Promise<FileResult> => {
            ctx.progress(PARTIAL_BYTES, file.relpath);
            const landed = new Promise<boolean>((resolve) => {
              state.gates[i] = () => resolve(true);
            });
            const cut = new Promise<boolean>((resolve) => ctx.hardSignal!.addEventListener('abort', () => resolve(false), { once: true }));
            state.started += 1;
            if (await Promise.race([landed, cut])) {
              // 'drops': the first file's gate ends it as an aborted one, as an exporter does for a file it did not send once the stop came.
              return mode === 'drops' && i === 0 ? { file, status: 'failed', error: 'Cancelled', aborted: true } : { file, status: 'done' };
            }
            state.ends += 1;
            return { file, status: 'failed', error: 'Cancelled', aborted: true };
          });
          let finished = false;
          try {
            for await (const r of asCompleted(sending)) yield r;
            finished = true;
          } finally {
            state.returned = !finished;
            // An exporter that is held after the cut, as Immich's album step is by a server that does not answer: nothing of it ever comes back.
            if (mode === 'held') await new Promise<never>(() => {});
          }
        },
      }),
    };
    const configDir = await tempDir();
    const fakeDir = path.join(configDir, 'fake');
    await mkdir(path.join(fakeDir, 'card', DCIM), { recursive: true });
    for (const name of ['DSC01.JPG', 'DSC02.JPG']) {
      await writeTinyJpeg(path.join(fakeDir, 'card', DCIM, name), { DateTimeOriginal: `2026:10:23 14:30:0${name.charAt(4)}` });
    }
    const worker = await createWorker({ configDir, port: 0, log: () => {}, env: { TZ: 'UTC', AIM_FAKE_DEVICES: fakeDir }, reportFinishing: (report) => reports.push(report) });
    workers.push(worker);
    worker.plugins.register(pair);
    await until(worker, () => worker.devices.list().some((d) => d.id === 'fake-card' && d.state === 'waiting'));
    const doc = { version: 1, general: { auto_import: false }, exporters: [{ id: 'nas', type: 'pair', name: 'NAS', order: 0, enabled: true, config: {} }] };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    const jobId = await worker.queue.enqueue('fake-card', 'manual');
    await until(worker, () => state.started === 2);
    return { worker, configDir, jobId, state };
  }

  it('a stop lets both files in flight land, whichever comes first, and records both; the importer stays with the exporter until it ends', async () => {
    const reports: FinishingReport[] = [];
    const { worker, configDir, jobId, state } = await sendingTwo(reports);
    const stopping = worker.stop(NO_TIME_LIMIT);
    await delay(200);
    // Both files are in flight, and the stop says so.
    expect(reports[0]).toMatchObject({ files: 2, bytesDone: PARTIAL_BYTES });

    state.gates[1]!();
    await delay(1300);
    // One has landed: one is left.
    expect(reports.at(-1)).toMatchObject({ files: 1 });
    expect(state.returned).toBe(false);
    expect(state.ends).toBe(0);
    expect(readJob(configDir, jobId).status).toBe('running');
    state.gates[0]!();
    await stopping;
    workers = workers.filter((w) => w !== worker);

    // Both landed, nothing is left: the job reads as what its files say.
    expect(readJob(configDir, jobId)).toMatchObject({ status: 'success', message: null, files_done: 2 });
    expect(fileStatuses(configDir, jobId)).toEqual(['imported', 'imported']);
    // In the dedupe index, so the next import of the card does not send either again.
    expect(readDb(configDir, (db) => db.select().from(importedFiles).where(eq(importedFiles.volume_id, 'fake-card')).all())).toHaveLength(2);
    expect(state.ends).toBe(0);
  }, 30_000);

  it('a file the exporter reports aborted leaves the stop\'s board at once, so the stop is not kept waiting for a file that is gone', async () => {
    const reports: FinishingReport[] = [];
    const { worker, configDir, jobId, state } = await sendingTwo(reports, 'drops');
    const stopping = worker.stop(NO_TIME_LIMIT);
    await delay(200);
    expect(reports[0]).toMatchObject({ files: 2 });

    state.gates[0]!();
    await delay(1300);
    expect(reports.at(-1)).toMatchObject({ files: 1 });
    state.gates[1]!();
    await stopping;
    workers = workers.filter((w) => w !== worker);

    expect(readJob(configDir, jobId)).toMatchObject({ status: 'failed', message: 'interrupted', files_done: 1 });
    expect(fileStatuses(configDir, jobId).filter((status) => status === 'imported')).toHaveLength(1);
  }, 30_000);

  it("a person's cancel ends both in flight at once: neither is waited for, and the job is cancelled", async () => {
    const { worker, configDir, jobId, state } = await sendingTwo();
    await worker.queue.cancel(jobId);
    await vi.waitFor(() => expect(readJob(configDir, jobId).status).toBe('cancelled'), { timeout: 15_000 });
    expect(state.ends).toBe(2);
    expect(fileStatuses(configDir, jobId)).not.toContain('imported');
  }, 30_000);

  it('Quit now after the stop began ends both in flight at once, and the job is interrupted', async () => {
    const { worker, configDir, jobId, state } = await sendingTwo();
    const base = `http://127.0.0.1:${worker.port}`;
    const auth = { Authorization: `Bearer ${worker.token}`, 'Content-Type': 'application/json' };
    expect((await fetch(`${base}/shutdown`, { method: 'POST', headers: auth, body: '{}' })).status).toBe(202);
    await delay(300);
    expect(state.ends).toBe(0);

    expect((await fetch(`${base}/shutdown`, { method: 'POST', headers: auth, body: JSON.stringify({ now: true }) })).status).toBe(202);
    await vi.waitFor(() => expect(state.ends).toBe(2), { timeout: 15_000 });
    expect(readJob(configDir, jobId)).toMatchObject({ status: 'failed', message: 'interrupted' });
    await vi.waitFor(() => expect(worker.db.sqlite.open).toBe(false), { timeout: 20_000 });
    workers = workers.filter((w) => w !== worker);
  }, 30_000);

  it('Quit now is not held by an exporter that does not come back: the job is interrupted and the worker closes while it is still held after the cut', async () => {
    const { worker, configDir, jobId, state } = await sendingTwo([], 'held');
    const base = `http://127.0.0.1:${worker.port}`;
    const auth = { Authorization: `Bearer ${worker.token}`, 'Content-Type': 'application/json' };
    expect((await fetch(`${base}/shutdown`, { method: 'POST', headers: auth, body: JSON.stringify({ now: true }) })).status).toBe(202);

    await vi.waitFor(() => expect(state.ends).toBe(2), { timeout: 15_000 });
    await vi.waitFor(() => expect(worker.db.sqlite.open).toBe(false), { timeout: 20_000 });
    workers = workers.filter((w) => w !== worker);
    expect(readJob(configDir, jobId)).toMatchObject({ status: 'failed', message: 'interrupted' });
  }, 30_000);
});

describe('stop() and notifications still going out', { timeout: 20_000 }, () => {
  /** A worker with one instance of `type` taking system errors, one of which is already on its way. */
  async function sending(type: NotifierType, lines: string[]): Promise<{ worker: WorkerHandle; configDir: string }> {
    const configDir = await tempDir();
    const worker = await createWorker({ configDir, port: 0, log: (line) => lines.push(line), env: { TZ: 'UTC' }, sources: [] });
    worker.plugins.register(type);
    const doc = { version: 1, notifiers: [{ id: 'phone', type: type.typeId, name: 'Phone', events: ['system.error'] }] };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    worker.notify.dispatch({ name: 'system.error', at: new Date().toISOString(), message: 'Only 3.2 GB free on /import' });
    return { worker, configDir };
  }

  it('waits for a notification in flight, so its notification_log row is written before the database closes', async () => {
    const lines: string[] = [];
    const { worker, configDir } = await sending(notifierType('slow', () => delay(300)), lines);
    await worker.stop(5000);

    const db: Db = openDb(path.join(configDir, 'aim.db'));
    try {
      expect(db.select().from(notificationLog).all()).toMatchObject([
        { notifier_id: 'phone', event: 'system.error', ok: 1, notification_id: 1 },
      ]);
      // The kept entry was written with the log row, before the database closed.
      expect(db.select().from(notifications).all()).toMatchObject([
        { id: 1, event: 'system.error', level: 'error', title: 'System error', read_at: null },
      ]);
    } finally {
      db.sqlite.close();
    }
    expect(lines.filter((line) => line.includes('dropped'))).toEqual([]);
  });

  describe('a notifier that never answers', () => {
    let lines: string[];
    let worker: WorkerHandle;

    // The set-up is a hook, so the test's own bound covers the stop alone.
    beforeEach(async () => {
      lines = [];
      ({ worker } = await sending(notifierType('hang', () => new Promise<void>(() => {})), lines));
      workers.push(worker); // stopped after the test if it failed before its own stop
    });

    // The stop is bounded by its 1 s of grace, not by the queue's 10 s attempt timeout, which this test's 8 s bound would reach first.
    it('gives a notifier that never answers only the grace left, then logs the notification dropped', async () => {
      const started = Date.now();
      await worker.stop(1000);
      // A stop cannot end early because the machine is busy: it waited for the grace.
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(lines).toContain('1 notification dropped at shutdown');
    }, 8_000);
  });

  it('leaves a dropped delivery sending on its entry, and the next start-up settles it as interrupted', async () => {
    const { worker, configDir } = await sending(notifierType('hang', () => new Promise<void>(() => {})), []);
    await worker.stop(500);
    readDb(configDir, (db) => {
      expect(db.select().from(notifications).all()).toHaveLength(1);
      expect(db.select().from(notificationLog).all()).toMatchObject([{ notifier_id: 'phone', ok: null, error: null, notification_id: 1 }]);
    });

    const lines: string[] = [];
    const again = await createWorker({ configDir, port: 0, log: (line) => lines.push(line), env: { TZ: 'UTC' }, sources: [] });
    workers.push(again);
    expect(again.db.select().from(notificationLog).all()).toMatchObject([
      { notifier_id: 'phone', ok: 0, error: 'Interrupted by a restart', notification_id: 1 },
    ]);
    expect(lines).toContain('1 unfinished notification deliveries marked failed');
    expect(lines.filter((line) => line.includes('pruned'))).toEqual([]);
  });

  it('prunes entries past 90 days at start-up, with their log rows, and says how many', async () => {
    const configDir = await tempDir();
    const first = await startRaw(configDir, {}, []);
    const entry = { event: 'job.finished', level: 'info', title: 'Card A imported', body: '' };
    const old = new Date(Date.now() - 91 * 86_400_000).toISOString();
    first.db.insert(notifications).values([{ ...entry, ts: old }, { ...entry, ts: new Date().toISOString() }]).run();
    first.db.insert(notificationLog).values([{ notifier_id: 'phone', ok: 1, notification_id: 1 }, { notifier_id: 'phone', ok: 1, notification_id: 2 }]).run();
    await first.stop(1000);

    const lines: string[] = [];
    const again = await createWorker({ configDir, port: 0, log: (line) => lines.push(line), env: { TZ: 'UTC' }, sources: [] });
    workers.push(again);
    expect(again.db.select().from(notifications).all().map((r) => r.id)).toEqual([2]);
    expect(again.db.select().from(notificationLog).all().map((r) => r.notification_id)).toEqual([2]);
    expect(lines).toContain('1 notifications older than 90 days or past the newest 1000 pruned');
  });
});

describe('start-up recovery', { timeout: 20_000 }, () => {
  it('fails running and queued jobs, clears work dirs and prunes old log lines', async () => {
    const configDir = await tempDir();
    const first = await startRaw(configDir, {}, []);
    const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
    first.db.insert(volumes).values({ id: 'v1' }).run();
    const add = (status: string, finished_at: string | null) =>
      first.db.insert(jobs).values({ volume_id: 'v1', status, finished_at, started_at: old }).returning({ id: jobs.id }).get().id;
    const running = add('running', null);
    const queued = add('queued', null);
    const ancient = add('success', old);
    first.db.insert(jobLog).values({ job_id: ancient, ts: old, level: 'info', line: 'old' }).run();
    // The running job had finished two files (wrote them as they completed) when the process died.
    const file = (relpath: string, status: string, size: number, taken_at: string | null, reason: string | null = null) =>
      first.db.insert(jobFiles).values({ job_id: running, relpath, status, size, taken_at, reason }).returning({ id: jobFiles.id }).get().id;
    for (const id of [file('DCIM/A.JPG', 'imported', 100, '2026-10-23T14:30:01'), file('DCIM/B.JPG', 'imported', 200, '2026-10-23T14:30:05')]) {
      first.db.insert(exportResults).values({ job_id: running, file_rowid: id, exporter_id: 'nas', status: 'done', verified: 1 }).run();
    }
    file('DCIM/C.MP4', 'pending', 300, '2026-10-23T10:00:00');
    file('DCIM/D.JPG', 'pending', 50, null);
    file('DCIM/E.LRV', 'ignored', 5, null, 'file_type');
    file('DCIM/F.JPG', 'skipped', 70, null, 'already_imported');
    await mkdir(path.join(configDir, 'work', String(running)), { recursive: true });
    await writeFile(path.join(configDir, 'work', String(running), 'half.tmp'), 'x');
    const doc = { version: 1, notifiers: [{ id: 'phone', type: 'recorder', name: 'Phone', events: ['job.problem'] }] };
    first.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    await first.stop(1000);

    const second = await startRaw(configDir, {}, []);
    // One job.problem per job it failed. It is sent during start-up, before a test could register
    // the recorder type with the new worker, so each delivery fails at once; its log row is the trace.
    await second.notify.drain();
    const sent = second.db.select().from(notificationLog).orderBy(notificationLog.job_id).all();
    expect(sent.map((n) => [n.event, n.job_id])).toEqual([
      ['job.problem', running],
      ['job.problem', queued],
    ]);
    // To the notifier the settings name, each failing at once as the comment above says ...
    expect(sent).toMatchObject([
      { notifier_id: 'phone', ok: 0, error: expect.any(String) },
      { notifier_id: 'phone', ok: 0, error: expect.any(String) },
    ]);
    // ... and each with its entry in the inbox, whose counters are the ones recomputed from the rows (the duration depends on the clock, so it is left out).
    expect(second.db.select().from(notifications).orderBy(notifications.id).all()).toMatchObject([
      { event: 'job.problem', level: 'error', job_id: running, volume_id: 'v1', body: expect.stringMatching(/^Interrupted\. 2 files \(300 B\) in /) },
      { event: 'job.problem', level: 'error', job_id: queued, volume_id: 'v1', body: expect.stringMatching(/^Interrupted\. 0 files \(0 B\) in /) },
    ]);
    for (const id of [running, queued]) {
      expect(second.db.select().from(jobs).where(eq(jobs.id, id)).get()).toMatchObject({
        status: 'failed',
        message: 'interrupted',
      });
      expect(second.db.select().from(jobs).where(eq(jobs.id, id)).get()!.finished_at).toBeTruthy();
    }
    expect(second.db.select().from(jobs).where(eq(jobs.id, ancient)).get()).toBeDefined();
    expect(second.db.select().from(jobLog).where(eq(jobLog.job_id, ancient)).all()).toEqual([]);
    expect(existsSync(path.join(configDir, 'work', String(running)))).toBe(false);

    // The files it never got to are cancelled and the counters come from the rows.
    const statuses = Object.fromEntries(
      second.db.select().from(jobFiles).where(eq(jobFiles.job_id, running)).all().map((f) => [f.relpath, f.status]),
    );
    expect(statuses).toEqual({
      'DCIM/A.JPG': 'imported',
      'DCIM/B.JPG': 'imported',
      'DCIM/C.MP4': 'cancelled',
      'DCIM/D.JPG': 'cancelled',
      'DCIM/E.LRV': 'ignored',
      'DCIM/F.JPG': 'skipped',
    });
    expect(second.db.select().from(jobs).where(eq(jobs.id, running)).get()).toMatchObject({
      files_done: 2,
      files_skipped: 1,
      files_failed: 0,
      files_ignored: 1,
      files_partial: 0,
      bytes_done: 300,
      photos: 4,
      videos: 1,
      date_min: '2026-10-23T10:00:00',
      date_max: '2026-10-23T14:30:05',
    });
    expect(second.db.select().from(jobs).where(eq(jobs.id, queued)).get()).toMatchObject({ files_done: 0, date_min: null });
  });

  it('fails an upload stopped while receiving as interrupted; its work dir and its upload are gone', async () => {
    const configDir = await tempDir();
    const first = await startRaw(configDir, {}, []);
    const exporters = [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root: path.join(configDir, 'nas') } }];
    const doc = { version: 1, general: { auto_import: false }, exporters };
    first.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    first.settings.reload();
    const browser = 'f'.repeat(32);
    const volumeId = uploadVolumeId(browser);
    const files = [{ n: 0, relpath: 'IMG_0001.JPG', size: 10, mtime: 0, xxh128: '2'.repeat(32) }];
    first.uploads.register(volumeId, { card: { id: browser, name: 'Pixel · Chrome' }, files }, [0]);
    const info = { id: volumeId, sourceKind: 'upload' as const, sourceInstance: 'upload', label: 'Pixel · Chrome', model: 'Upload', fstype: 'upload' };
    first.devices.attach(info, new UploadSource(first.uploads), 'Upload');
    const jobId = await first.queue.enqueue(volumeId, 'manual');
    first.devices.jobStarted(volumeId, jobId);
    first.uploads.bind(volumeId, jobId);
    await vi.waitFor(() => expect(first.uploads.offsets(jobId).phase).toBe('receiving'), { timeout: 10_000, interval: 20 });
    await first.uploads.appendChunk(jobId, 0, { start: 0, end: 3, total: 10 }, Readable.from([Buffer.from('half')]));
    const workDir = path.join(configDir, 'work', String(jobId));
    expect(existsSync(path.join(workDir, '0.part'))).toBe(true);

    // The shutdown's cancel ends the wait for the browser; the grace is not spent on it. A minute of grace is far past the describe's bound,
    // so a cancel that did not end the wait fails the test there.
    await first.stop(60_000);

    const second = await startRaw(configDir, {}, []);
    expect(second.db.select().from(jobs).where(eq(jobs.id, jobId)).get()).toMatchObject({ status: 'failed', message: 'interrupted' });
    expect(existsSync(workDir)).toBe(false);
    // The upload lived in the first process: the browser's next chunk finds nothing (a 404).
    const rest = { start: 4, end: 9, total: 10 };
    await expect(second.uploads.appendChunk(jobId, 0, rest, Readable.from([Buffer.from('rest!!')]))).rejects.toBeInstanceOf(NotFoundError);
    expect(() => second.uploads.offsets(jobId)).toThrow(NotFoundError);
  });
});

describe('a drop folder across a restart', () => {
  /** How far the drop walker's clock runs ahead of the real one, so a test reaches a settle at once. */
  let skew = 0;

  async function startDrop(configDir: string, dropDir: string): Promise<WorkerHandle> {
    const worker = await createWorker({
      configDir,
      port: 0,
      log: () => {},
      env: { TZ: 'UTC', AIM_DROP_DIR: dropDir },
      sources: [],
      dropNow: () => Date.now() + skew,
    });
    workers.push(worker);
    return worker;
  }

  /** A walk that began after this call, then a poll of the cards, and the jobs and notifications that started. */
  async function walk(worker: WorkerHandle): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
    await worker.queue.drain();
    await worker.notify.drain();
  }

  const jobsOf = (worker: WorkerHandle): JobRow[] => worker.db.select().from(jobs).orderBy(jobs.id).all();
  /** Each card.detected leaves a row: the notifier's type is unknown, so its delivery fails at once. */
  const detectedSent = (worker: WorkerHandle): number =>
    worker.db.select().from(notificationLog).where(eq(notificationLog.event, 'card.detected')).all().length;

  /** Settings for a 5 s settle, one exporter instance of `type` and a notifier of card.detected. */
  function configure(worker: WorkerHandle, configDir: string, type: string): void {
    const doc = {
      version: 1,
      general: { drop_settle_s: 5 },
      exporters: [{ id: 'nas', type, name: 'NAS', enabled: true, order: 0, config: { root: path.join(configDir, 'nas') } }],
      notifiers: [{ id: 'phone', type: 'recorder', name: 'Phone', events: ['card.detected'] }],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
  }

  /** A worker that imported `<drop>/phone` once and stopped; the config and drop dirs. */
  async function importedOnce(): Promise<{ configDir: string; dropDir: string }> {
    const configDir = await tempDir();
    const dropDir = await tempDir();
    await copyCard(fixtureCard('nodcim'), path.join(dropDir, 'phone'));
    const first = await startDrop(configDir, dropDir);
    configure(first, configDir, 'folder');
    await walk(first);
    skew += 5000;
    await walk(first);
    expect(jobsOf(first)).toMatchObject([{ volume_id: 'drop-phone', status: 'success', files_done: 1 }]);
    expect(detectedSent(first)).toBe(1);
    await first.stop(1000);
    return { configDir, dropDir };
  }

  it('shows an unchanged folder imported after a restart: no job, no card.detected', { timeout: 20_000 }, async () => {
    const { configDir, dropDir } = await importedOnce();

    const second = await startDrop(configDir, dropDir);
    await walk(second);
    await walk(second);
    const device = second.devices.get('drop-phone');
    expect([device?.state, device?.message]).toEqual(['done', undefined]);
    expect(jobsOf(second)).toHaveLength(1);
    expect(detectedSent(second)).toBe(1);
  });

  it('settles and imports a folder that changed while the worker was stopped', { timeout: 20_000 }, async () => {
    const { configDir, dropDir } = await importedOnce();
    await writeTinyJpeg(path.join(dropDir, 'phone', 'IMG_0002.JPG'), { DateTimeOriginal: '2026:10:23 14:30:02' });

    const second = await startDrop(configDir, dropDir);
    await walk(second);
    expect(second.devices.get('drop-phone')).toMatchObject({ state: 'detected', message: 'Settling…' });
    skew += 5000;
    await walk(second);
    expect(jobsOf(second).at(-1)).toMatchObject({ status: 'success', files_done: 1, files_skipped: 1 });
    expect(detectedSent(second)).toBe(2);
  });

  /** An exporter that exports nothing until its job is cancelled. */
  const heldUntilCancelled: ExporterType = {
    pluginKind: 'exporter',
    typeId: 'held',
    displayName: 'Held',
    config: z.object({}),
    create: () => ({
      validate: async () => [],
      export: async function* (_files, ctx) {
        while (!ctx.cancelled()) await delay(20);
        yield* []; // cancelled: it reports no file, so each one ends `cancelled`
      },
    }),
  };

  it('shows a folder whose job a user cancelled as Cancelled after a restart: no job, no card.detected', { timeout: 20_000 }, async () => {
    const configDir = await tempDir();
    const dropDir = await tempDir();
    await copyCard(fixtureCard('nodcim'), path.join(dropDir, 'phone'));
    const first = await startDrop(configDir, dropDir);
    first.plugins.register(heldUntilCancelled);
    configure(first, configDir, 'held');
    await walk(first);
    skew += 5000;
    await first.drop!.walkNow();
    await first.devices.pollNow();
    await until(first, () => first.queue.running().length === 1);
    await first.queue.cancel(first.queue.running()[0]!.id);
    await first.queue.drain();
    await first.notify.drain();
    expect(jobsOf(first)).toMatchObject([{ volume_id: 'drop-phone', status: 'cancelled' }]);
    await first.stop(1000);

    const second = await startDrop(configDir, dropDir);
    await walk(second);
    await walk(second);
    const device = second.devices.get('drop-phone');
    expect([device?.state, device?.message]).toEqual(['done', 'Cancelled']);
    expect(jobsOf(second)).toHaveLength(1);
    expect(detectedSent(second)).toBe(1);
  });
});

describe('a drop folder\'s originals under an orderly stop: the after-import step stays off, and the next start\'s job takes the files', () => {
  let skew = 0;

  async function startDrop(configDir: string, dropDir: string): Promise<WorkerHandle> {
    const worker = await createWorker({
      configDir,
      port: 0,
      log: () => {},
      env: { TZ: 'UTC', AIM_DROP_DIR: dropDir },
      sources: [],
      dropNow: () => Date.now() + skew,
    });
    workers.push(worker);
    return worker;
  }

  async function walk(worker: WorkerHandle): Promise<void> {
    await worker.drop!.walkNow();
    await worker.drop!.walkNow();
    await worker.devices.pollNow();
  }

  function configure(worker: WorkerHandle, configDir: string, type: string): void {
    const doc = {
      version: 1,
      general: { drop_settle_s: 5 },
      exporters: [{ id: 'nas', type, name: 'NAS', enabled: true, order: 0, config: { root: path.join(configDir, 'nas') } }],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
  }

  const deleteRule = JSON.stringify({ after_import: 'delete' });

  it('jobFinished with stopped runs no step and stores no state of the folder; the same call without it runs the step', { timeout: 20_000 }, async () => {
    const configDir = await tempDir();
    const dropDir = await tempDir();
    await copyCard(fixtureCard('nodcim'), path.join(dropDir, 'phone'));
    const worker = await startDrop(configDir, dropDir);
    configure(worker, configDir, 'folder');
    await walk(worker);
    worker.db.update(volumes).set({ rules: deleteRule }).where(eq(volumes.id, 'drop-phone')).run();
    const asked = vi.spyOn(worker.settings, 'droppedDestinations').mockReturnValue([]);
    const device = worker.devices.get('drop-phone')!;

    const stateOf = () => worker.db.select().from(volumes).where(eq(volumes.id, 'drop-phone')).get()?.source_state;
    const before = stateOf();
    device.jobId = 9001;
    await worker.devices.jobFinished('drop-phone', 'success', undefined, { stopped: true });
    expect(asked).not.toHaveBeenCalled();
    expect(stateOf()).toBe(before);

    device.jobId = 9002;
    await worker.devices.jobFinished('drop-phone', 'success', undefined, {});
    expect(asked).toHaveBeenCalled();
  });

  /** An exporter that sends the one file of the card, names it and moves PARTIAL_BYTES of it, and ends it only on `release()`. */
  function holding(state: { stuck: boolean; release: () => void }): ExporterType {
    return {
      pluginKind: 'exporter',
      typeId: 'held-drop',
      displayName: 'Held',
      config: z.object({}).passthrough(),
      create: () => ({
        validate: async () => [],
        export: async function* (files, ctx) {
          for (const file of files) {
            ctx.progress(PARTIAL_BYTES, file.relpath);
            state.stuck = true;
            await new Promise<void>((resolve) => {
              state.release = resolve;
            });
            yield { file, status: 'done' as const };
          }
        },
      }),
    };
  }

  it('a stop while the last file lands ends the job success, deletes no original, and the next start runs a job for the folder', { timeout: 40_000 }, async () => {
    const configDir = await tempDir();
    const dropDir = await tempDir();
    await copyCard(fixtureCard('nodcim'), path.join(dropDir, 'phone'));
    const clip = path.join(dropDir, 'phone', 'REC001.MP4');
    const first = await startDrop(configDir, dropDir);
    const state = { stuck: false, release: (): void => {} };
    first.plugins.register(holding(state));
    configure(first, configDir, 'held-drop');
    await walk(first);
    first.db.update(volumes).set({ rules: deleteRule }).where(eq(volumes.id, 'drop-phone')).run();
    skew += 5000;
    await first.drop!.walkNow();
    await first.devices.pollNow();
    await until(first, () => state.stuck);

    const stopping = first.stop(NO_TIME_LIMIT);
    await delay(300);
    state.release();
    await stopping;
    workers = workers.filter((w) => w !== first);

    const ended = readDb(configDir, (db) => db.select().from(jobs).orderBy(jobs.id).all());
    expect(ended).toMatchObject([{ volume_id: 'drop-phone', status: 'success', files_done: 1 }]);
    // The delete rule is on, the job succeeded, and the original is still where it was.
    expect(existsSync(clip)).toBe(true);

    const second = await startDrop(configDir, dropDir);
    configure(second, configDir, 'folder');
    await walk(second);
    skew += 5000;
    await walk(second);
    await second.queue.drain();
    expect(second.db.select().from(jobs).orderBy(jobs.id).all()).toHaveLength(2);
  });
});

describe('stop() and the event stream', { timeout: 20_000 }, () => {
  it('closes /events before it resolves', async () => {
    const worker = await startWorker();
    // The device manager listens for a card's last job to end: the stream is the one more.
    const before = worker.bus.listenerCount();
    const res = await worker.get('/events');
    const reader = res.body!.getReader();
    await reader.read();
    expect(worker.bus.listenerCount()).toBe(before + 1);

    await worker.stop();

    expect(worker.bus.listenerCount()).toBe(0);
    // A stream the stop left open would hang here until the describe's bound.
    const next = await reader.read();
    expect(next.done).toBe(true);
  });

  it('refuses new jobs once stopping', async () => {
    const worker = await startWorker();
    worker.stopAccepting();
    await expect(worker.queue.enqueue('fake-x', 'manual')).rejects.toThrow('Worker is stopping');
    await worker.stop();
  });
});

describe('what an orderly stop makes of a job that has nothing left to do, and of one that has', () => {
  /** A worker over a card of two photos, a folder exporter, and a stop (soft, as the shutdown makes it) the moment the job enters `phase`. */
  async function stoppedAt(phase: string) {
    const configDir = await tempDir();
    const fakeDir = path.join(configDir, 'fake');
    await mkdir(path.join(fakeDir, 'card', DCIM), { recursive: true });
    for (const sec of ['01', '02']) {
      await writeTinyJpeg(path.join(fakeDir, 'card', DCIM, `DSC${sec}.JPG`), { DateTimeOriginal: `2026:10:23 14:30:${sec}` });
    }
    const worker = await startRaw(configDir, { AIM_FAKE_DEVICES: fakeDir });
    await until(worker, () => worker.devices.list().some((d) => d.id === 'fake-card' && d.state === 'waiting'));
    const doc = {
      version: 1,
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(configDir, 'nas') } }],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    const update = worker.queue.updateView.bind(worker.queue);
    let stopped = false;
    vi.spyOn(worker.queue, 'updateView').mockImplementation((id, patch) => {
      if (patch.phase === phase && !stopped) {
        stopped = true;
        void worker.queue.cancel(id, INTERRUPTED, { soft: true });
      }
      return update(id, patch);
    });
    const dispatch = vi.spyOn(worker.notify, 'dispatch');
    const jobId = await worker.queue.enqueue('fake-card', 'manual');
    await worker.queue.drain();
    expect(stopped).toBe(true);
    const names = dispatch.mock.calls.map(([ev]) => ev.name);
    return { configDir, jobId, names, worker };
  }

  it.each(['scanning', 'reading_dates', 'copying'])('a stop as the %s phase begins is neither a success nor an empty job: the job is kept, failed, "interrupted", with no file imported', async (phase) => {
    const { configDir, jobId, names } = await stoppedAt(phase);
    expect(readDb(configDir, (db) => db.select().from(jobs).where(eq(jobs.id, jobId)).get())).toMatchObject({ status: 'failed', message: 'interrupted', files_done: 0 });
    expect(fileStatuses(configDir, jobId)).not.toContain('imported');
    expect(names).not.toContain('job.finished');
    expect(names).toContain('job.problem');
  }, 30_000);

  it('a stop as the finish begins, every file landed: the job reads as what its files say, success, and sends job.finished', async () => {
    const { configDir, jobId, names } = await stoppedAt('finishing');
    expect(readJob(configDir, jobId)).toMatchObject({ status: 'success', message: null, files_done: 2 });
    expect(names).toContain('job.finished');
    expect(names).not.toContain('job.problem');
  }, 30_000);

  /** An exporter that lands every file, then the stop comes (as it would during the last file), before its end-of-job hook. */
  let current: WorkerHandle | undefined;
  function landsThenStopped(typeId: string, stops: boolean, afterJob?: () => Promise<void>): ExporterType {
    return {
      pluginKind: 'exporter',
      typeId,
      displayName: typeId,
      config: z.object({}).passthrough(),
      create: () => ({
        validate: async () => [],
        export: async function* (files, ctx) {
          for (const file of files) yield { file, status: 'done' as const };
          // The stop comes now: every file landed.
          if (stops) void current!.queue.cancel(ctx.jobId, INTERRUPTED, { soft: true });
        },
        ...(afterJob === undefined ? {} : { afterJob }),
      }),
    };
  }

  async function withExporters(types: ExporterType[]) {
    const configDir = await tempDir();
    const fakeDir = path.join(configDir, 'fake');
    await mkdir(path.join(fakeDir, 'card', DCIM), { recursive: true });
    await writeTinyJpeg(path.join(fakeDir, 'card', DCIM, 'DSC01.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    const worker = await startRaw(configDir, { AIM_FAKE_DEVICES: fakeDir });
    for (const type of types) worker.plugins.register(type);
    await until(worker, () => worker.devices.list().some((d) => d.id === 'fake-card' && d.state === 'waiting'));
    const doc = {
      version: 1,
      general: { auto_import: false },
      exporters: types.map((type, order) => ({ id: type.typeId, type: type.typeId, name: type.typeId, order, enabled: true, config: {} })),
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    current = worker;
    const jobId = await worker.queue.enqueue('fake-card', 'manual');
    await worker.queue.drain();
    return { configDir, jobId };
  }

  it('a step the job still owed, left out by the stop (an exporter\'s end-of-job hook), keeps it failed "interrupted" though its file landed', async () => {
    let afterJobRan = false;
    const type = landsThenStopped('hooked', true, async () => {
      afterJobRan = true;
    });
    const { configDir, jobId } = await withExporters([type]);
    expect(afterJobRan).toBe(false);
    expect(readJob(configDir, jobId)).toMatchObject({ status: 'failed', message: 'interrupted' });
  }, 30_000);

  it('an exporter that did not run because of the stop leaves the job failed "interrupted"', async () => {
    const { configDir, jobId } = await withExporters([landsThenStopped('first', true), landsThenStopped('second', false)]);
    expect(readJob(configDir, jobId)).toMatchObject({ status: 'failed', message: 'interrupted' });
  }, 30_000);

  it('a person\'s cancel that follows the stop makes it hard: the job is not a success even when its files all landed', async () => {
    const { configDir, jobId } = await stoppedAtHard();
    expect(readJob(configDir, jobId)).toMatchObject({ status: 'failed', message: 'interrupted' });
  }, 30_000);

  async function stoppedAtHard() {
    const configDir = await tempDir();
    const fakeDir = path.join(configDir, 'fake');
    await mkdir(path.join(fakeDir, 'card', DCIM), { recursive: true });
    await writeTinyJpeg(path.join(fakeDir, 'card', DCIM, 'DSC01.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
    const worker = await startRaw(configDir, { AIM_FAKE_DEVICES: fakeDir });
    await until(worker, () => worker.devices.list().some((d) => d.id === 'fake-card' && d.state === 'waiting'));
    const doc = {
      version: 1,
      general: { auto_import: false },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, enabled: true, config: { root: path.join(configDir, 'nas') } }],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
    const update = worker.queue.updateView.bind(worker.queue);
    vi.spyOn(worker.queue, 'updateView').mockImplementation((id, patch) => {
      if (patch.phase === 'finishing') {
        void worker.queue.cancel(id, INTERRUPTED, { soft: true });
        void worker.queue.cancel(id);
      }
      return update(id, patch);
    });
    const jobId = await worker.queue.enqueue('fake-card', 'manual');
    await worker.queue.drain();
    return { configDir, jobId };
  }
});
