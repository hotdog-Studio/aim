import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { exportResults, importedFileExporters, importedFiles, jobFiles, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { BusyError } from '@aim/core/plugins';
import type { DeviceInfo, ExporterType, MediaFile } from '@aim/core/plugins';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { declared } from '../../test/helpers/entries.ts';
import { planRetry, requestRetry } from '../retry.ts';
import { workDirOf } from '../work-dir.ts';
import { WinHelper } from '../win-helper.ts';
import type { HelperChild } from '../win-helper.ts';
import { cameraLocalPath } from './camera/transport.ts';
import type { CameraFile } from './camera/transport.ts';
import { within } from './camera/core.ts';
import { listerFor } from './volume-lister.ts';
import { VolumesSource } from './volumes.ts';
import { WpdSource } from './wpd.ts';
import { ManualTimers } from '../../test/helpers/manual-timers.ts';
import { WPD_CANCEL_WAIT_MS, WPD_STALL_WINDOW_MS } from './camera/wpd-transport.ts';
import type { WpdHelper } from './camera/wpd-transport.ts';

/**
 * The USB camera source over the REAL client (`WinHelper`) and the fake helper's wire protocol (Task 204's `--wpd=<file>`), on every platform:
 * the helper's reply shapes, codes and events as they arrive through the client, not as an in-process stand-in builds them. The first part
 * is the camera journey of `importer.download-retry.test.ts` through a worker; the rest are the cases of the brief, each through the source.
 * Nothing here touches a device: the script file is the camera, and the helper's request log shows what it was asked.
 */
const FAKE = path.join(import.meta.dirname, '..', '..', 'test', 'fixtures', 'fake-win-helper.mjs');
const ID = String.raw`\\?\usb#vid_04a9&pid_32b4#0000a1b2c3d4#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;
const READER_ID = String.raw`\\?\usb#vid_058f&pid_6366#5&1a2b3c#{53f56307-b6bf-11d0-94f2-00a0c91efb8b}`;
const CARD = 'ptp-000A1B2C3D4E';
const DCIM = 'DCIM/100CANON';
const FILE = `${DCIM}/IMG_0001.JPG`;
const GIB4_PLUS_ONE = 4_294_967_297;
const HELPER_ERROR = 'the device gave only 5 of 11 bytes';
const DOWNLOAD_ERROR = `Download failed: ${HELPER_ERROR}`;
/** The only commands a camera source may send the helper. */
const ALLOWED = new Set(['hello', 'wpd.list', 'wpd.files', 'wpd.copy', 'wpd.cancel']);

interface ScriptFile {
  handle: string;
  relpath: string;
  size?: number | null;
  modified?: string | null;
  content?: string;
  [flag: string]: unknown;
}

const photo = (n: number, extra: Partial<ScriptFile> = {}): ScriptFile => ({
  handle: `o${n}`,
  relpath: `${DCIM}/IMG_000${n}.JPG`,
  size: 11,
  modified: '2024-03-15T14:30:12',
  content: `bytes of ${n}`.padEnd(11, '.'),
  ...extra,
});

const camera = (files: ScriptFile[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ID,
  vendor: 'Canon Inc.',
  model: 'Canon EOS R5',
  serial: '000A1B2C3D4E',
  name: 'Canon EOS R5',
  protocol: 'PTP: 1.00',
  files,
  ...extra,
});

let dir: string;
let script: string;
let logFile: string;
let helper: WinHelper | undefined;
let children: HelperChild[];

/** Writes the camera script (the helper reads it again for every request). */
const write = (devices: unknown[], extra: Record<string, unknown> = {}): Promise<void> => writeFile(script, JSON.stringify({ devices, ...extra }));

/** The helper as the worker starts the device helper: restarted once a minute, three pipes. */
async function startHelper(...extra: string[]): Promise<WinHelper> {
  helper = await WinHelper.start({
    path: FAKE,
    spawn: () => {
      const child = spawn(process.execPath, [FAKE, `--wpd=${script}`, `--log=${logFile}`, ...extra], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as HelperChild;
      children.push(child);
      return child;
    },
    log: () => undefined,
    restart: 'once-a-minute',
  });
  return helper;
}

/** The requests the helper received, in order. */
async function requests(): Promise<Array<{ cmd: string; tag?: string; dir?: string; handles?: string[] }>> {
  const text = await readFile(logFile, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { cmd: string });
}

/** A folder for the camera script and the helper's request log, with a camera of one photo in it. */
async function setUp(): Promise<void> {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-wpd-journey-'));
  script = path.join(dir, 'wpd.json');
  logFile = path.join(dir, 'requests.log');
  children = [];
  await write([camera([photo(1)])]);
}

/** Stops the helper and anything of ours that is left, and removes the folder. */
async function tearDown(): Promise<void> {
  await helper?.stop().catch(() => undefined);
  helper = undefined;
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
  await rm(dir, { recursive: true, force: true });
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

describe('the camera journey of importer.download-retry.test.ts, over wpd', { timeout: 60_000 }, () => {
  let worker: TestWorker;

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
  const importCard = () => run(() => worker.queue.enqueue(CARD, 'manual', {}));
  const retry = (of: number) => run(() => requestRetry({ db: worker.db, devices: worker.devices, queue: worker.queue }, of));
  const rowOf = (jobId: number) => worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).get();
  const failuresOf = (jobId: number) =>
    worker.db
      .select()
      .from(exportResults)
      .where(eq(exportResults.job_id, jobId))
      .all()
      .map((r) => [r.exporter_id, r.status, r.error]);
  /** The camera fails its first file with the helper's own error event. */
  const failing = (on: boolean): Promise<void> => write([camera([photo(1, on ? { error: HELPER_ERROR } : {})])]);

  beforeAll(async () => {
    await setUp();
    const running = await startHelper();
    worker = await startWorker({ sources: [declared(new WpdSource({ helper: () => running }))] });
    for (const id of ['stub-a', 'stub-b', 'stub-c']) worker.plugins.register(stub(id));
    await worker.waitFor((s) => s.devices.some((d) => d.id === CARD && d.state === 'waiting'), 15_000);
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
    await tearDown();
  });

  beforeEach(async () => {
    await failing(false);
    await writeFile(logFile, '');
    // A fresh card for each case: no job, no dedupe row, no per-instance record.
    for (const table of [importedFileExporters, importedFiles, exportResults, jobFiles, jobs]) worker.db.delete(table).run();
  });

  it('imports the camera: one wpd.copy into the job’s own work folder, the file done, only read commands ever sent to the helper', async () => {
    configure(['a']);
    const job = await importCard();
    expect(job).toMatchObject({ status: 'success', files_done: 1 });
    const sent = await requests();
    expect(sent.map((r) => r.cmd).filter((c) => !ALLOWED.has(c))).toEqual([]);
    const copy = sent.find((r) => r.cmd === 'wpd.copy');
    expect(copy).toMatchObject({ handles: ['o1'], dir: workDirOf(worker.configDir, job.id) });
    expect(typeof copy?.tag).toBe('string');
  });

  it('SW-B-04, R233: a retried file whose download fails records a failed result for each instance it was retried against, and its next Retry asks only them', async () => {
    configure(['a', 'b', 'c'], ['b']);
    const first = await importCard();
    expect(first.status).toBe('partial');
    expect(planRetry(worker.db, first.id).files.map((f) => [f.relpath, f.instances])).toEqual([[FILE, ['b']]]);

    configure(['a', 'b', 'c']);
    await failing(true);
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
    await failing(true);
    const rerun = await importCard();

    expect(rerun.status).toBe('failed');
    expect(rowOf(rerun.id)).toMatchObject({ status: 'failed', reason: null, error: DOWNLOAD_ERROR });
    expect(failuresOf(rerun.id)).toEqual([
      ['b', 'failed', DOWNLOAD_ERROR],
      ['c', 'failed', DOWNLOAD_ERROR],
    ]);
    expect(planRetry(worker.db, rerun.id).files.map((f) => [f.relpath, f.instances])).toEqual([[FILE, ['b', 'c']]]);
  });

  it('keeps a file nothing landed at a read error: no record, no result, so no Retry; the next import of the card takes it', async () => {
    configure(['a']);
    await failing(true);
    const first = await importCard();
    expect(first.status).toBe('failed');
    expect(rowOf(first.id)).toMatchObject({ status: 'failed', reason: 'read_error', error: DOWNLOAD_ERROR });
    expect(failuresOf(first.id)).toEqual([]);

    await failing(false);
    expect(await importCard()).toMatchObject({ status: 'success', files_done: 1 });
  });

  it('R151: the job’s cancel reaches the camera: wpd.cancel is sent with the copy’s tag, the job and its rows end cancelled, and the camera is free for the next job', async () => {
    configure(['a']);
    await write([camera([photo(1, { hold: true })])]);
    const id = await worker.queue.enqueue(CARD, 'manual', {});
    await vi.waitFor(async () => expect((await requests()).some((r) => r.cmd === 'wpd.copy')).toBe(true));

    await worker.queue.cancel(id);
    await worker.queue.drain();

    const sent = await requests();
    const copy = sent.find((r) => r.cmd === 'wpd.copy');
    const cancel = sent.find((r) => r.cmd === 'wpd.cancel');
    expect(cancel).toMatchObject({ tag: copy?.tag });
    expect(sent.findIndex((r) => r.cmd === 'wpd.cancel')).toBeGreaterThan(sent.findIndex((r) => r.cmd === 'wpd.copy'));
    const job = worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
    expect(job.status).toBe('cancelled');
    expect(worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, id)).all().map((r) => [r.relpath, r.status, r.reason])).toEqual([[FILE, 'cancelled', null]]);
    expect(failuresOf(id)).toEqual([]);

    // The copy was answered before the job ended, so the next one is not refused as busy.
    await write([camera([photo(1)])]);
    expect(await importCard()).toMatchObject({ status: 'success' });
  }, 30_000);
});

// ---- the cases of the brief, through the source -------------------------------------------------------------------------------

describe('the cases of the brief', () => {
  // The journey above has its own folder and helper, set up and torn down around its worker; each case below has its own.
  beforeEach(setUp);
  afterEach(tearDown);

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

const sourceOf = (over: Partial<ConstructorParameters<typeof WpdSource>[0]> = {}): WpdSource =>
  new WpdSource({ helper: () => helper, log: () => undefined, ...over });

/** The camera's session and its listed files (the core has judged their names). */
async function open(source: WpdSource): Promise<{ session: Awaited<ReturnType<WpdSource['open']>>; files: CameraFile[] }> {
  const [device] = await source.poll();
  const session = await source.open(device as DeviceInfo);
  return { session, files: (await collect(session.list())) as CameraFile[] };
}

describe('a camera through the source and the real client', { timeout: 30_000 }, () => {
  it('lists the camera as the helper says, with the device clock read as if UTC and the sizes exact', async () => {
    await write([camera([photo(1, { size: GIB4_PLUS_ONE, modified: '2024-03-15T14:30:12' }), photo(2, { size: null, modified: null }), photo(3, { size: 0 })])]);
    await startHelper();
    const { files } = await open(sourceOf());
    expect(files.map((f) => [f.name, f.size, f.mtime])).toEqual([
      ['IMG_0001.JPG', 4_294_967_297, Date.UTC(2024, 2, 15, 14, 30, 12)],
      ['IMG_0002.JPG', 0xffffffff, 0],
      ['IMG_0003.JPG', 0, Date.UTC(2024, 2, 15, 14, 30, 12)],
    ]);
  });

  it('review focus 5: a clip of 4 GiB and one byte survives the JSON round trip, in the listing and in the copy’s event', async () => {
    await write([camera([photo(1, { size: GIB4_PLUS_ONE })])]);
    await startHelper();
    const seen: string[] = [];
    // The fake writes a small file whatever the size it reports (no 4 GiB on disk); the disk is asked what it holds, and says 4 GiB + 1.
    const source = sourceOf({
      stat: (file) => {
        seen.push(file);
        return Promise.resolve({ isFile: () => true, size: GIB4_PLUS_ONE });
      },
    });
    const { session, files } = await open(source);
    expect(files[0]?.size).toBe(GIB4_PLUS_ONE);
    const work = path.join(dir, 'work');
    await mkdir(work);
    const [result] = await collect(session.materializeMany(files, work));
    // The event carried 4294967297 exactly: a size read as a float or cut to 32 bits would not equal what the disk says.
    expect(result).toEqual({ file: files[0], path: cameraLocalPath(work, files[0]!) });
    expect(seen).toEqual([cameraLocalPath(work, files[0]!)]);
  });

  it('copies a file of unknown size and takes the copied size as the truth', async () => {
    await write([camera([photo(1, { size: null, content: 'twelve bytes' })])]);
    await startHelper();
    const { session, files } = await open(sourceOf());
    expect(files[0]?.size).toBe(0xffffffff);
    const work = path.join(dir, 'work');
    await mkdir(work);
    const [result] = await collect(session.materializeMany(files, work));
    expect(result).toMatchObject({ path: cameraLocalPath(work, files[0]!) });
    expect(await readFile(cameraLocalPath(work, files[0]!), 'utf8')).toBe('twelve bytes');
  });

  it('is ok with failed files: the file the helper could not copy is that file’s failure, the others land', async () => {
    await write([camera([photo(1, { denied: true }), photo(2), photo(3, { stale: true })])]);
    await startHelper();
    const { session, files } = await open(sourceOf());
    const work = path.join(dir, 'work');
    await mkdir(work);
    const results = await collect(session.materializeMany(files, work));
    expect(results.map((r) => ('path' in r ? 'landed' : r.error))).toEqual([
      'Download failed: the camera would not give this file: it may be protected, or in use by another program',
      'landed',
      expect.stringContaining('the camera could not read this file'),
    ]);
    // Plain words on the page: nothing of Windows's text, and no claim that a camera that is still there was disconnected.
    expect(results.map((r) => ('path' in r ? '' : r.error)).join()).not.toMatch(/0x8007|no longer connected|disconnected/);
  });

  it('refuses a file the core refuses before the helper is asked, and shows a file the helper refuses as that file’s failure', async () => {
    // The core’s Windows rule refuses `a:b.jpg`; the helper’s own rule refuses a device-reserved name the core also would: both are failures, one never sent.
    await write([camera([photo(1, { relpath: `${DCIM}/a:b.jpg` }), photo(2)])]);
    await startHelper();
    const { session, files } = await open(sourceOf());
    const work = path.join(dir, 'work');
    await mkdir(work);
    const results = await collect(session.materializeMany(files, work));
    expect(results.map((r) => ('path' in r ? 'landed' : r.error)).toSorted()).toEqual(['landed', 'unsafe path']);
    const copy = (await requests()).find((r) => r.cmd === 'wpd.copy');
    expect(copy?.handles).toEqual(['o2']);
  });

  it('maps relpath to the core’s folder and name and to the path the helper writes: <work>/<relpath>, for a nested folder and a top-level file', async () => {
    await write([camera([photo(1, { relpath: 'DCIM/100CANON/SUB/IMG_0001.JPG' }), photo(2, { relpath: 'IMG_TOP.JPG' })])]);
    await startHelper();
    const { session, files } = await open(sourceOf());
    expect(files.map((f) => [f.folder, f.name])).toEqual([
      ['/store1/DCIM/100CANON/SUB', 'IMG_0001.JPG'],
      ['/store1', 'IMG_TOP.JPG'],
    ]);
    const work = path.join(dir, 'work');
    await mkdir(work);
    const results = await collect(session.materializeMany(files, work));
    expect(results.map((r) => ('path' in r ? path.relative(work, r.path).split(path.sep).join('/') : r.error))).toEqual(['store1/DCIM/100CANON/SUB/IMG_0001.JPG', 'store1/IMG_TOP.JPG']);
    expect(await readFile(path.join(work, 'store1', 'DCIM', '100CANON', 'SUB', 'IMG_0001.JPG'), 'utf8')).toBe('bytes of 1.');
  });

  describe('where a copy lands when the helper spells the work folder another way', () => {
    /** Runs a copy of two files through `workDir` while the helper reports the folder as the file system spells it. */
    async function copiedThrough(workDir: string): Promise<{ results: string[]; inside: boolean[] }> {
      await write([camera([photo(1), photo(2)])], { canonicalDir: true });
      await startHelper();
      const { session, files } = await open(sourceOf());
      const results = await collect(session.materializeMany(files, workDir));
      return { results: results.map((r) => ('path' in r ? r.path : r.error)), inside: results.map((r) => 'path' in r && within(workDir, r.path)) };
    }

    it('a work folder reached through a link: the result is under the folder as the core spelled it, and the core’s own check passes', async () => {
      const real = path.join(dir, 'real');
      const alias = path.join(dir, 'alias');
      await mkdir(real);
      await symlink(real, alias, 'junction');
      expect(await realpath(alias)).not.toBe(alias);
      const { results, inside } = await copiedThrough(alias);
      expect(inside).toEqual([true, true]);
      expect(results[0]).toBe(path.join(alias, 'store1', 'DCIM', '100CANON', 'IMG_0001.JPG'));
      expect(await readFile(path.join(real, 'store1', 'DCIM', '100CANON', 'IMG_0002.JPG'), 'utf8')).toBe('bytes of 2.');
    });

    it('a work folder spelled with long names: the same', async () => {
      const work = path.join(dir, 'a work folder with a long name');
      await mkdir(work);
      const { results, inside } = await copiedThrough(work);
      expect(inside).toEqual([true, true]);
      expect(results[1]).toBe(path.join(work, 'store1', 'DCIM', '100CANON', 'IMG_0002.JPG'));
    });

    it('a work folder spelled in 8.3 form (Windows only, where the volume gives short names: skipped with that reason where it does not, as %TEMP% is 8.3 on a PC whose user name is long): the same', async (ctx) => {
      const long = path.join(dir, 'a work folder with a long name');
      await mkdir(long);
      const short = process.platform === 'win32' ? await shortNameOf(long) : long;
      // A vacuous pass is a skip: off Windows, or on a volume that made no short name for this folder, the folder has only one spelling.
      if (process.platform !== 'win32' || short.toLowerCase() === long.toLowerCase()) ctx.skip();
      const { results, inside } = await copiedThrough(short);
      expect(inside).toEqual([true, true]);
      expect(results[0]).toBe(path.join(short, 'store1', 'DCIM', '100CANON', 'IMG_0001.JPG'));
    });
  });

  it('a device unplugged mid-copy: the file before it is valid, the file at it and the ones after it fail, and the unplug is the camera’s, not the helper’s', async () => {
    await write([camera([photo(1), photo(2, { unplug: true }), photo(3)])]);
    await startHelper();
    const { session, files } = await open(sourceOf());
    const work = path.join(dir, 'work');
    await mkdir(work);
    const results = await collect(session.materializeMany(files, work));
    expect(results.map((r) => ('path' in r ? 'landed' : r.error))).toEqual(['landed', 'Download failed: The camera was disconnected', 'Download failed: The camera was disconnected']);
  });

  it('a busy device is BusyError at the listing, and listed busy; once it is free it is listed again after the back-off', async () => {
    await write([camera([photo(1)], { busy: true })]);
    await startHelper();
    let now = 0;
    const source = sourceOf({ now: () => now });
    const [device] = await source.poll();
    const session = await source.open(device as DeviceInfo);
    await expect(collect(session.list())).rejects.toBeInstanceOf(BusyError);
    expect((await source.poll())[0]).toMatchObject({ busy: true });
    await write([camera([photo(1)])]);
    now = 31_000;
    expect((await source.poll())[0]).not.toHaveProperty('busy');
  });

  it('a copy that never answers, not even its cancel: the stall is noticed, the cancel wait ends the batch, the device helper is restarted, and the next copy works (nothing is listed gone)', async () => {
    // The camera hangs in the copy; the cancel never reaches the helper (a wedged one reads nothing), so only a restart frees it.
    await write([camera([photo(1, { hold: true })])]);
    const real = await startHelper();
    const timers = new ManualTimers();
    const proxy: WpdHelper = {
      has: (cmd) => real.has(cmd),
      request: (cmd, args, opts) => (cmd === 'wpd.cancel' ? Promise.resolve({ cancelled: true } as never) : real.request(cmd, args, opts)),
      restart: () => real.restart(),
    };
    const source = sourceOf({ helper: () => proxy, timers });
    const { session, files } = await open(source);
    const work = path.join(dir, 'work');
    await mkdir(work);
    const running = collect(session.materializeMany(files, work));
    await vi.waitFor(async () => expect((await requests()).filter((r) => r.cmd === 'wpd.copy')).toHaveLength(1));
    await timers.whenArmed(WPD_STALL_WINDOW_MS);
    timers.fire(WPD_STALL_WINDOW_MS);
    await timers.whenArmed(WPD_CANCEL_WAIT_MS);
    expect(children).toHaveLength(1);
    timers.fire(WPD_CANCEL_WAIT_MS);
    const results = await running;
    expect(results.map((r) => ('path' in r ? 'landed' : r.error))).toEqual(['Download failed: The camera did not answer in time']);
    // The wedged helper was ended and a new one started; the camera that was listed is still listed.
    expect(children).toHaveLength(2);
    expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null).toBe(true);
    expect((await source.poll()).map((d) => d.id)).toEqual(['ptp-000A1B2C3D4E']);
    // The next copy (the fixed camera, a fresh work folder) is not refused as busy.
    await write([camera([photo(1)])]);
    const next = path.join(dir, 'work2');
    await mkdir(next);
    const retried = await collect(session.materializeMany(files, next));
    expect(retried.map((r) => ('path' in r ? 'landed' : r.error))).toEqual(['landed']);
  });

  it('a helper that dies mid-copy and comes back: the batch fails as a helper failure, and the retry of the rest goes through', async () => {
    await write([camera([photo(1), photo(2, { hold: true })])]);
    await startHelper();
    const source = sourceOf();
    const { session, files } = await open(source);
    const work = path.join(dir, 'work');
    await mkdir(work);
    const running = collect(session.materializeMany(files, work));
    await vi.waitFor(async () => expect((await requests()).filter((r) => r.cmd === 'wpd.copy')).toHaveLength(1));
    // The first file is done (its event is out) when the helper is killed with the second held.
    await vi.waitFor(async () => expect(await readFile(path.join(work, 'store1', 'DCIM', '100CANON', 'IMG_0001.JPG'), 'utf8')).toBe('bytes of 1.'));
    children[0]!.kill();
    const results = await running;
    expect(results.map((r) => ('path' in r ? 'landed' : r.error.split(' (')[0]))).toEqual(['landed', 'Download failed: The Windows helper stopped']);

    // The helper is restarted by the client; the camera is listed again and the rest is copied.
    await write([camera([photo(1), photo(2)])]);
    await vi.waitFor(() => expect(helper?.has('wpd.copy')).toBe(true), { timeout: 10_000 });
    const [again] = await source.poll();
    const next = await source.open(again as DeviceInfo);
    const second = (await collect(next.list())) as CameraFile[];
    const retryWork = path.join(dir, 'work2');
    await mkdir(retryWork);
    const retried = await collect(next.materializeMany(second.slice(1), retryWork));
    expect(retried.map((r) => ('path' in r ? 'landed' : r.error))).toEqual(['landed']);
  });

  it('the helper’s request log holds no command but the four of a read-only camera and hello', async () => {
    await write([camera([photo(1), photo(2)])]);
    await startHelper();
    const { session, files } = await open(sourceOf());
    const work = path.join(dir, 'work');
    await mkdir(work);
    await collect(session.materializeMany(files, work));
    await session.close();
    expect(new Set((await requests()).map((r) => r.cmd))).toEqual(new Set(['hello', 'wpd.list', 'wpd.files', 'wpd.copy']));
  });
});

// ---- a card reader is never a camera ------------------------------------------------------------------------------------------

describe('a card reader volume is never listed as a camera, and a camera never as a volume', { timeout: 30_000 }, () => {
  it('drives both sources over one fake helper: wpd lists the camera only, volumes lists the card only', async () => {
    const volumesScript = path.join(dir, 'volumes.json');
    const card = { driveType: 'removable', bus: 'usb', fstype: 'exFAT', label: 'EOS_DIGITAL', serial: '1A2B3C4D', size: 64_000_000_000, hasMedia: true };
    await writeFile(volumesScript, JSON.stringify({ E: { info: card } }));
    // The same reader is also a portable device with the mass-storage protocol: Windows lists both, the helper keeps the second out.
    await write([camera([photo(1)]), { id: READER_ID, vendor: 'Generic', model: 'Mass storage', serial: null, name: 'EOS_DIGITAL', protocol: 'MSC: 1.00', files: [photo(2)] }]);
    const running = await startHelper(`--volumes=${volumesScript}`);
    expect(running.has('volume.info')).toBe(true);

    const wpd = sourceOf();
    const lister = listerFor('win32', { helper: () => running, log: () => undefined, stat: () => Promise.resolve({ dev: Number.parseInt('1A2B3C4D', 16) }) });
    const volumes = new VolumesSource({ lister: lister!, instance: 'volumes', ownRoots: () => [], systemDrive: 'C:', log: () => undefined, platform: 'win32' });

    const cameras = await wpd.poll();
    const cards = await volumes.poll();
    expect(cameras.map((d) => [d.id, d.sourceKind])).toEqual([['ptp-000A1B2C3D4E', 'wpd']]);
    expect(cameras.some((d) => d.model === 'Mass storage')).toBe(false);
    expect(cards.map((d) => [d.sourceKind, d.devPath])).toEqual([['volumes', 'E:\\']]);
    expect(cards.some((d) => d.id.startsWith('ptp-'))).toBe(false);
  });
});
});

/** The 8.3 short spelling of an existing folder, by the system's own file-system object (a read; nothing is changed). The folder goes in the environment, so no quoting is needed. */
async function shortNameOf(folder: string): Promise<string> {
  const windows = process.env.SystemRoot ?? String.raw`C:\Windows`;
  const powershell = path.win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:AIM_SHORT_OF).ShortPath';
  const { stdout } = await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, env: { ...process.env, AIM_SHORT_OF: folder } });
  return stdout.trim();
}
