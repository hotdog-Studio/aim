import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import { BusyError } from '@aim/core/plugins';
import type { DeviceInfo, Materialized, SourceFile } from '@aim/core/plugins';
import { copyCard, fixtureCard } from '../../../../test/helpers/cards.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { SysError, run, setRunner } from '../sys.ts';
import type { RunOptions, RunResult, Runner } from '../sys.ts';
import { FORBIDDEN_GPHOTO2_ARGS, parseListFiles, stripStore } from './gphoto2-parse.ts';
import type { PtpFile } from './gphoto2-parse.ts';
import { PtpSession, PtpSource } from './ptp.ts';

const PORT = 'usb:001,004';
const MODEL = 'Nikon Z 6_2';
const SERIAL_ID = 'ptp-6012345';
const FALLBACK_ID = `ptp-${MODEL}-${PORT}`;
const CAMERA: DeviceInfo = { id: SERIAL_ID, sourceKind: 'ptp', port: PORT, model: MODEL };

function fixture(name: string): string {
  const url = new URL(`../../../../test/fixtures/gphoto2/${name}.txt`, import.meta.url);
  return readFileSync(url, 'utf8');
}

/** stdout of a call that worked, or the whole result of one that failed. */
type Answer = string | RunResult;

interface Call {
  args: string[];
  opts?: RunOptions;
}

const BUSY: RunResult = { stdout: '', stderr: fixture('busy'), code: 1 };
const NO_CAMERA: RunResult = { stdout: '', stderr: '\n*** Error: No camera found. ***\n\n', code: 1 };

/**
 * A recording gphoto2: `answer` decides each call's output. A failed answer rejects with SysError
 * unless the call allowed a non-zero exit, as the real runner does.
 */
function recorder(answer: (args: string[], opts?: RunOptions) => Answer | Promise<Answer>) {
  const calls: Call[] = [];
  const runner: Runner = async (cmd, args, opts) => {
    calls.push({ args, opts });
    if (cmd !== 'gphoto2') throw new Error(`unexpected command ${cmd}`);
    const a = await answer(args, opts);
    const result = typeof a === 'string' ? { stdout: a, stderr: '', code: 0 } : a;
    if (result.code !== 0 && opts?.allowNonZero !== true) {
      throw new SysError(cmd, args, result.code, result.stderr);
    }
    return result;
  };
  return { calls, runner };
}

/** A camera answering like the captured fixtures; `summary` replaces the `--summary` answer. */
function camera(summary: () => Answer = () => fixture('summary')) {
  return (args: string[]): Answer => {
    if (args[0] === '--auto-detect') return fixture('auto-detect');
    if (args.includes('--summary')) return summary();
    if (args.includes('--list-files')) return fixture('list-files');
    throw new Error(`unexpected gphoto2 ${args.join(' ')}`);
  };
}

const argsOf = (calls: Call[]): string[][] => calls.map((c) => c.args);

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

const isForbidden = (arg: string): boolean => FORBIDDEN_GPHOTO2_ARGS.some((f) => arg.startsWith(f));

describe('PtpSource.poll', () => {
  it('lists the camera as ptp-<serial> and asks for the summary once per port', async () => {
    const { calls, runner } = recorder(camera());
    const source = new PtpSource({ run: runner });

    expect(await source.poll()).toEqual([CAMERA]);
    expect(await source.poll()).toEqual([CAMERA]);
    expect(argsOf(calls)).toEqual([['--auto-detect'], ['--port', PORT, '--summary'], ['--auto-detect']]);
  });

  it('falls back to ptp-<model>-<port> for a camera without a serial number, also asked once', async () => {
    const { calls, runner } = recorder(camera(() => fixture('summary-no-serial')));
    const source = new PtpSource({ run: runner });

    expect(await source.poll()).toEqual([{ ...CAMERA, id: FALLBACK_ID }]);
    expect(await source.poll()).toEqual([{ ...CAMERA, id: FALLBACK_ID }]);
    expect(calls.filter((c) => c.args.includes('--summary'))).toHaveLength(1);
  });

  it('still lists a camera whose summary is busy, as busy, and asks again on the next poll', async () => {
    let summary: Answer = BUSY;
    const { calls, runner } = recorder(camera(() => summary));
    const source = new PtpSource({ run: runner });

    expect(await source.poll()).toEqual([{ ...CAMERA, id: FALLBACK_ID, busy: true }]);
    summary = fixture('summary');
    expect(await source.poll()).toEqual([CAMERA]);
    expect(calls.filter((c) => c.args.includes('--summary'))).toHaveLength(2);
  });

  it('skips a camera whose summary fails for another reason until one answers', async () => {
    let summary: Answer = NO_CAMERA;
    const { runner } = recorder(camera(() => summary));
    const source = new PtpSource({ run: runner });

    expect(await source.poll()).toEqual([]);
    summary = fixture('summary');
    expect(await source.poll()).toEqual([CAMERA]);
  });

  it('lists nothing without a camera and asks again for a camera plugged into a port that was left', async () => {
    let detected = fixture('auto-detect');
    const { calls, runner } = recorder((args) => (args[0] === '--auto-detect' ? detected : fixture('summary')));
    const source = new PtpSource({ run: runner });

    await source.poll();
    detected = fixture('auto-detect-empty');
    expect(await source.poll()).toEqual([]);
    detected = fixture('auto-detect');
    expect(await source.poll()).toEqual([CAMERA]);
    expect(calls.filter((c) => c.args.includes('--summary'))).toHaveLength(2);
  });

  it('never passes a port that looks like a forbidden flag to gphoto2', async () => {
    const detected = [`${'Model'.padEnd(31)}Port`, '-'.repeat(58), `${'Evil'.padEnd(31)}-D`].join('\n');
    const { calls, runner } = recorder((args) => (args[0] === '--auto-detect' ? detected : fixture('summary')));

    expect(await new PtpSource({ run: runner }).poll()).toEqual([]);
    expect(argsOf(calls)).toEqual([['--auto-detect']]);
  });
});

describe('PtpSource.open', () => {
  it('claims the camera with --summary and opens a session that downloads (no root)', async () => {
    const { calls, runner } = recorder(camera());
    const session = await new PtpSource({ run: runner }).open(CAMERA);

    expect(session).toBeInstanceOf(PtpSession);
    expect(session.volumeId).toBe(SERIAL_ID);
    expect(session.root).toBeUndefined();
    expect(argsOf(calls)).toEqual([['--port', PORT, '--summary']]);
  });

  it('rejects with BusyError when another program holds the camera; the next poll asks again (R149)', async () => {
    let summary: Answer = fixture('summary');
    const { calls, runner } = recorder(camera(() => summary));
    const source = new PtpSource({ run: runner });
    await source.poll();

    summary = BUSY;
    const err = await source.open(CAMERA).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BusyError);
    expect((err as Error).message).toBe('Camera busy or locked');
    // Still busy: the camera keeps the ID it was known by.
    expect(await source.poll()).toEqual([{ ...CAMERA, busy: true }]);
    summary = fixture('summary');
    expect(await source.poll()).toEqual([CAMERA]);
    expect(calls.filter((c) => c.args.includes('--summary'))).toHaveLength(4);
  });

  it('refuses to open a camera listed by its fallback ID that now reports a serial number', async () => {
    let summary: Answer = BUSY;
    const { calls, runner } = recorder(camera(() => summary));
    const source = new PtpSource({ run: runner });
    const [busy] = await source.poll();

    summary = fixture('summary');
    await expect(source.open(busy)).rejects.toThrow(`now reports itself as ${SERIAL_ID}`);
    expect(await source.poll()).toEqual([CAMERA]);
    expect(calls.filter((c) => c.args.includes('--summary'))).toHaveLength(2);
  });

  it("names gphoto2's own error when the camera cannot be opened", async () => {
    const { runner } = recorder(camera(() => NO_CAMERA));
    await expect(new PtpSource({ run: runner }).open(CAMERA)).rejects.toThrow(
      'Cannot open the camera: Error: No camera found.',
    );
  });
});

/** The fixture listing (`list-files.txt`): three files in each of two folders. */
const LISTED = parseListFiles(fixture('list-files'));

const patternOf = (work: string, folder: string): string => path.join(work, ...stripStore(folder).split('/'), '%f.%C');

/** The download call for `indices` of `folder`, in the argument order gphoto2 needs (R148). */
function getArgs(work: string, folder: string, indices: number[]): string[] {
  return [
    '--port',
    PORT,
    '--folder',
    folder,
    '--filename',
    patternOf(work, folder),
    '--force-overwrite',
    ...indices.flatMap((i) => ['--get-file', String(i)]),
  ];
}

/**
 * Answers `--get-file` as gphoto2 does: each file of `listed` the call names is written to the
 * `--filename` pattern, whose directory must exist. With `landed`, only that many files land and
 * the call then fails with `stderr`.
 */
function downloader(listed: PtpFile[], fail?: { landed: number; stderr: string }) {
  return async (args: string[]): Promise<Answer> => {
    const folder = args[args.indexOf('--folder') + 1];
    const pattern = args[args.indexOf('--filename') + 1];
    const indices = args.flatMap((a, i) => (args[i - 1] === '--get-file' ? [Number(a)] : []));
    if (!existsSync(path.dirname(pattern))) return { stdout: '', stderr: 'No such directory', code: 1 };
    const files = indices.map((index) => listed.find((f) => f.folder === folder && f.index === index));
    await Promise.all(
      files.slice(0, fail?.landed).map(async (f) => {
        if (f === undefined) return;
        const dot = f.name.lastIndexOf('.');
        const target = pattern.replace('%f', f.name.slice(0, dot)).replace('%C', f.name.slice(dot + 1));
        await writeFile(target, `bytes of ${f.relpath}`);
      }),
    );
    return fail === undefined ? '' : { stdout: '', stderr: fail.stderr, code: 1 };
  };
}

describe('PtpSession', () => {
  let work: string;

  beforeEach(async () => {
    work = await mkdtemp(path.join(tmpdir(), 'aim-ptp-work-'));
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  const session = (runner: Runner, batchSize?: number): PtpSession =>
    new PtpSession({ volumeId: SERIAL_ID, port: PORT, run: runner, batchSize });

  it("lists the camera's files with size = KB × 1024 and mtime 0, and finds DCIM", async () => {
    const { calls, runner } = recorder(camera());
    const s = session(runner);

    const files = await collect(s.list());
    expect(files.map((f) => [f.relpath, f.size, f.mtime])).toEqual(LISTED.map((f) => [f.relpath, f.size, 0]));
    expect(await s.hasDcim()).toBe(true);
    expect(argsOf(calls)).toEqual([
      ['--port', PORT, '--list-files'],
      ['--port', PORT, '--list-files'],
    ]);
  });

  it('finds no DCIM on a camera whose files sit elsewhere', async () => {
    const listing = "There is 1 file in folder '/store_00010001/MISC'.\n#1     NOTES.TXT                  rd     1 KB\n";
    const { runner } = recorder(() => listing);
    expect(await session(runner).hasDcim()).toBe(false);
  });

  it('downloads consecutive files of a folder in calls of at most batchSize, in argument order (R147, R148)', async () => {
    const { calls, runner } = recorder(downloader(LISTED));
    const results = await collect(session(runner, 2).materializeMany(LISTED, work));

    expect(argsOf(calls)).toEqual([
      getArgs(work, '/store_00010001/DCIM/100NIKON', [1, 2]),
      getArgs(work, '/store_00010001/DCIM/100NIKON', [3]),
      getArgs(work, '/store_00010001/DCIM/101NIKON', [1, 2]),
      getArgs(work, '/store_00010001/DCIM/101NIKON', [3]),
    ]);
    expect(results).toEqual(LISTED.map((file) => ({ file, path: path.join(work, ...file.relpath.split('/')) })));
    expect(await readFile(path.join(work, 'DCIM', '101NIKON', 'DSC_0102.JPG'), 'utf8')).toBe(
      'bytes of DCIM/101NIKON/DSC_0102.JPG',
    );
  });

  it('downloads at most 20 files per call by default', async () => {
    const many: PtpFile[] = Array.from({ length: 25 }, (_, i) => ({
      relpath: `DCIM/100NIKON/DSC_${1000 + i}.JPG`,
      size: 1024,
      mtime: 0,
      folder: '/store_00010001/DCIM/100NIKON',
      index: i + 1,
      name: `DSC_${1000 + i}.JPG`,
    }));
    const { calls, runner } = recorder(downloader(many));
    const results = await collect(session(runner).materializeMany(many, work));

    expect(calls.map((c) => c.args.filter((a) => a === '--get-file').length)).toEqual([20, 5]);
    expect(results.every((r) => 'path' in r)).toBe(true);
  });

  it('runs every gphoto2 call with LC_ALL=C, and a download in the work dir with at least ten minutes (R151, R157)', async () => {
    const { calls, runner } = recorder(async (args) => (args.includes('--get-file') ? downloader(LISTED)(args) : camera()(args)));
    const source = new PtpSource({ run: runner });
    await source.poll();
    const s = await source.open(CAMERA);
    await collect(s.list());
    await collect(s.materializeMany(LISTED.slice(0, 1), work));

    expect(calls.map((c) => c.opts?.env?.LC_ALL)).toEqual(['C', 'C', 'C', 'C', 'C']);
    const download = calls.find((c) => c.args.includes('--get-file'));
    expect(download?.opts?.cwd).toBe(work);
    expect(download?.opts?.timeoutMs).toBeGreaterThanOrEqual(10 * 60_000);
  });

  it('returns the files of a failed call that landed, and an error for the others (R147)', async () => {
    const stderr = "\n*** Error ***\nPTP I/O Error\n*** Error (-7: 'PTP I/O Error') ***\n\nFor debugging messages, please use the --debug option.\n";
    const { runner } = recorder(downloader(LISTED, { landed: 1, stderr }));
    const results = await collect(session(runner).materializeMany(LISTED.slice(0, 3), work));

    expect(results).toEqual([
      { file: LISTED[0], path: path.join(work, 'DCIM', '100NIKON', 'DSC_0001.JPG') },
      { file: LISTED[1], error: "Download failed: Error (-7: 'PTP I/O Error')" },
      { file: LISTED[2], error: "Download failed: Error (-7: 'PTP I/O Error')" },
    ]);
  });

  it('reports a file the call did not write, even when gphoto2 exits 0', async () => {
    const { runner } = recorder(() => '');
    const results = await collect(session(runner).materializeMany(LISTED.slice(0, 1), work));
    expect(results).toEqual([{ file: LISTED[0], error: 'gphoto2 did not download this file' }]);
  });

  it('starts no further call once the consumer stops, as a cancel does (R151)', async () => {
    const { calls, runner } = recorder(downloader(LISTED));
    for await (const r of session(runner, 1).materializeMany(LISTED, work)) {
      expect(r).toMatchObject({ file: LISTED[0] });
      break;
    }
    expect(calls).toHaveLength(1);
  });

  it('finds a scanned file by its relpath in the last listing; an unlisted one is an error', async () => {
    const { calls, runner } = recorder(async (args) => (args.includes('--get-file') ? downloader(LISTED)(args) : camera()(args)));
    const s = session(runner);
    await collect(s.list());
    const scanned: SourceFile = { relpath: 'DCIM/101NIKON/DSC_0102.JPG', size: 4100 * 1024, mtime: 0 };
    const unlisted: SourceFile = { relpath: 'DCIM/101NIKON/GONE.JPG', size: 1024, mtime: 0 };

    const results: Materialized[] = await collect(s.materializeMany([scanned, unlisted], work));
    expect(results).toEqual([
      { file: unlisted, error: "Not in the camera's file list" },
      { file: scanned, path: path.join(work, 'DCIM', '101NIKON', 'DSC_0102.JPG') },
    ]);
    expect(calls.at(-1)?.args).toEqual(getArgs(work, '/store_00010001/DCIM/101NIKON', [2]));
  });

  it('materialize returns the one local path, or throws its error', async () => {
    const { runner } = recorder(downloader(LISTED));
    expect(await session(runner).materialize(LISTED[3], work)).toBe(path.join(work, 'DCIM', '101NIKON', 'DSC_0101.MOV'));

    const { runner: failing } = recorder(() => NO_CAMERA);
    await expect(session(failing).materialize(LISTED[0], work)).rejects.toThrow('Download failed: Error: No camera found.');
  });

  it('checks the arguments before gphoto2 runs: a port that looks like a forbidden flag never reaches it', async () => {
    const { calls, runner } = recorder(camera());
    const s = new PtpSession({ volumeId: SERIAL_ID, port: '-D', run: runner });

    await expect(collect(s.list())).rejects.toThrow('forbidden gphoto2 argument');
    expect(await collect(s.materializeMany(LISTED.slice(0, 1), work))).toEqual([
      { file: LISTED[0], error: 'Download failed: forbidden gphoto2 argument' },
    ]);
    await expect(new PtpSource({ run: runner }).open({ ...CAMERA, port: '--delete-all-files' })).rejects.toThrow(
      'forbidden gphoto2 argument',
    );
    expect(calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// The fake gphoto2 on PATH (POSIX only: it is a shell script).

const BIN = fileURLToPath(new URL('../../../../test/fixtures/bin', import.meta.url));

/** Sets environment variables (undefined removes one) and returns the function that restores them. */
function setEnv(vars: Record<string, string | undefined>): () => void {
  const apply = (values: Record<string, string | undefined>): void => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  apply(vars);
  return () => apply(saved);
}

/**
 * Records every command, then runs it for real. `run` picks its runner synchronously, so clearing
 * the seam around this one call sends it to execFile while the recorder stays in place for the next.
 */
function recordRealRuns(calls: string[][], onCall: (args: string[]) => void = () => {}): Runner {
  const recorder: Runner = (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    onCall(args);
    setRunner(null);
    try {
      return run(cmd, args, opts);
    } finally {
      setRunner(recorder);
    }
  };
  return recorder;
}

/** A folder exporter at `root`; auto-import off, so jobs here are started by hand. */
function configure(worker: TestWorker, root: string): void {
  const doc = {
    version: 1,
    general: { auto_import: false },
    exporters: [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root } }],
    notifiers: [],
  };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

async function importCard(worker: TestWorker, volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

/** Every file under `root` by its name. */
async function filesByName(root: string): Promise<Map<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return new Map(entries.filter((e) => e.isFile()).map((e) => [e.name, path.join(e.parentPath, e.name)]));
}

describe.skipIf(process.platform === 'win32')('the fake gphoto2 on PATH (POSIX)', () => {
  const OCT_23 = new Date('2026-10-23T10:00:00Z');
  let tmp: string;
  let restoreEnv: () => void;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), 'aim-ptp-'));
    const folder = path.join(tmp, 'camera', 'store_00010001', 'DCIM', '100NIKON');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'DSC_0001.JPG'), Buffer.alloc(3000, 1));
    await writeFile(path.join(folder, 'DSC_0002.JPG'), Buffer.alloc(1024, 2));
    await utimes(path.join(folder, 'DSC_0001.JPG'), OCT_23, OCT_23);
    restoreEnv = setEnv({
      PATH: `${BIN}${path.delimiter}${process.env.PATH ?? ''}`,
      GPHOTO2_FIXTURE_DIR: path.join(tmp, 'camera'),
      GPHOTO2_BUSY: undefined,
    });
  });

  afterAll(async () => {
    setRunner(null);
    restoreEnv();
    await rm(tmp, { recursive: true, force: true });
  });

  it('finds the camera as ptp-6012345, model Nikon Z 6_2', async () => {
    expect(await new PtpSource({ run }).poll()).toEqual([CAMERA]);
  });

  it("lists the camera's files with size = KB × 1024 and mtime 0", async () => {
    const session = await new PtpSource({ run }).open(CAMERA);
    const files = await collect(session.list());
    expect(files.map((f) => [f.relpath, f.size, f.mtime])).toEqual([
      ['DCIM/100NIKON/DSC_0001.JPG', 3 * 1024, 0],
      ['DCIM/100NIKON/DSC_0002.JPG', 1024, 0],
    ]);
  });

  it("downloads the camera file's bytes and time into the work dir", async () => {
    const session = await new PtpSource({ run }).open(CAMERA);
    const [first] = await collect(session.list());
    const work = path.join(tmp, 'work');

    const local = await session.materialize(first, work);
    expect(local).toBe(path.join(work, 'DCIM', '100NIKON', 'DSC_0001.JPG'));
    expect(await readFile(local)).toEqual(Buffer.alloc(3000, 1));
    expect((await stat(local)).mtimeMs).toBe(OCT_23.getTime());
  });

  it('refuses a forbidden flag or a cluster of short options with exit 99, so a leak is loud', async () => {
    for (const arg of ['--delete-all-files', '--wait-event-and-download', '-qD']) {
      const res = await run('gphoto2', ['--port', PORT, arg], { allowNonZero: true });
      expect([res.code, res.stderr.trim()]).toEqual([99, `*** fake gphoto2: refused ${arg} ***`]);
    }
  });

  it('rejects open() with BusyError while another program holds the camera', async () => {
    const restore = setEnv({ GPHOTO2_BUSY: '1' });
    try {
      await expect(new PtpSource({ run }).open(CAMERA)).rejects.toBeInstanceOf(BusyError);
    } finally {
      restore();
    }
  });

  it('imports through the worker with AIM_PTP=1: downloading, success, then every file skipped', async () => {
    const cameraDir = path.join(tmp, 'basic-camera');
    await copyCard(fixtureCard('basic'), path.join(cameraDir, 'store_00010001'));
    const restore = setEnv({ GPHOTO2_FIXTURE_DIR: cameraDir });
    const calls: string[][] = [];
    const phases: Array<string | null | undefined> = [];
    let worker: TestWorker | undefined;
    setRunner(
      recordRealRuns(calls, (args) => {
        if (!args.includes('--get-file')) return;
        phases.push(worker?.db.select({ phase: jobs.phase }).from(jobs).where(eq(jobs.status, 'running')).get()?.phase);
      }),
    );
    try {
      worker = await startWorker({ env: { AIM_PTP: '1' } });
      await worker.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'), 15_000);
      const nas = path.join(worker.configDir, 'nas');
      configure(worker, nas);

      const first = await importCard(worker, SERIAL_ID);
      expect(first).toMatchObject({ status: 'success', files_done: 5, files_failed: 0 });
      expect(phases.length).toBeGreaterThan(0);
      expect(phases.every((p) => p === 'downloading')).toBe(true);
      const copies = await filesByName(nas);
      const card = path.join(fixtureCard('basic'), 'DCIM', '100MSDCF');
      for (const name of ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', 'MOV00004.MP4']) {
        expect(await readFile(copies.get(name) ?? '')).toEqual(await readFile(path.join(card, name)));
      }

      const second = await importCard(worker, SERIAL_ID);
      expect(second).toMatchObject({ status: 'success', files_total: 0, files_skipped: 5 });
      expect(calls.flat().filter(isForbidden)).toEqual([]);
    } finally {
      await worker?.stop();
      setRunner(null);
      restore();
    }
  }, 60_000);

  it('shows a busy camera as error / Camera busy or locked, then admits it once it is free (R149)', async () => {
    const restore = setEnv({ GPHOTO2_BUSY: '1' });
    const worker = await startWorker({ env: { AIM_PTP: '1' } });
    try {
      const held = await worker.waitFor((s) => s.devices.some((d) => d.state === 'error'), 15_000);
      expect(held.devices).toEqual([
        expect.objectContaining({ id: FALLBACK_ID, state: 'error', message: 'Camera busy or locked', busy: true }),
      ]);

      delete process.env.GPHOTO2_BUSY;
      await worker.devices.pollNow();
      const freed = await worker.waitFor(
        (s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'),
        15_000,
      );
      expect(freed.devices).toEqual([expect.objectContaining({ id: SERIAL_ID, state: 'waiting' })]);
    } finally {
      await worker.stop();
      restore();
    }
  }, 60_000);
});
