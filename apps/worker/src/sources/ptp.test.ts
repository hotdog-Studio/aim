import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { importedFiles, jobs, settings } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { DeviceView } from '@aim/core/events';
import { BusyError } from '@aim/core/plugins';
import type { DeviceInfo, Materialized, SourceFile } from '@aim/core/plugins';
import { z } from 'zod';
import { copyCard, fixtureCard } from '../../../../test/helpers/cards.ts';
import { writeTinyJpeg } from '../../../../test/helpers/media.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { scanVolume } from '../scan.ts';
import { SysError, run, setRunner } from '../sys.ts';
import type { RunOptions, RunResult, Runner } from '../sys.ts';
import { FORBIDDEN_GPHOTO2_ARGS, parseListFiles } from './gphoto2-parse.ts';
import type { PtpFile } from './gphoto2-parse.ts';
import { PtpSession, PtpSource } from './ptp.ts';

const PORT = 'usb:001,004';
const MODEL = 'Nikon Z 6_2';
const SERIAL_ID = 'ptp-6012345';
const FALLBACK_ID = `ptp-${MODEL}-${PORT}`;
const CAMERA: DeviceInfo = { id: SERIAL_ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: PORT, model: MODEL };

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

describe('PtpSource.poll without gphoto2', () => {
  it('lists nothing and runs nothing while gphoto2 is not installed, and says so once', async () => {
    const { calls, runner } = recorder(camera());
    const lines: string[] = [];
    let installed = false;
    const source = new PtpSource({ run: runner, available: async () => installed, log: (line) => lines.push(line) });

    // Starts as available, so an absent gphoto2 is said at the first poll that finds it so.
    expect(await source.poll()).toEqual([]);
    expect(await source.poll()).toEqual([]);
    expect(calls).toEqual([]);
    expect(lines).toEqual(['ptp: gphoto2 is not installed, cameras are not polled']);

    installed = true;
    expect(await source.poll()).toEqual([CAMERA]);
    expect(lines).toEqual(['ptp: gphoto2 is not installed, cameras are not polled', 'ptp: gphoto2 found, polling cameras']);
  });

  it('polls as before when it is not told whether gphoto2 is installed', async () => {
    const { runner } = recorder(camera());
    expect(await new PtpSource({ run: runner }).poll()).toEqual([CAMERA]);
  });

  it('carries the instance it was made for on its cards, and says what it declares', async () => {
    const { runner } = recorder(camera());
    const source = new PtpSource({ run: runner, instance: 'garage' });
    expect(await source.poll()).toEqual([{ ...CAMERA, sourceInstance: 'garage' }]);
    expect(source.capabilities).toEqual({ mounts: false, camera: true, cameraFolders: true, removable: true });
  });
});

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
    // No time passes: a busy answer is not a failed probe, so no retry gap applies (R149).
    const source = new PtpSource({ run: runner, now: () => 0 });

    expect(await source.poll()).toEqual([{ ...CAMERA, id: FALLBACK_ID, busy: true }]);
    summary = fixture('summary');
    expect(await source.poll()).toEqual([CAMERA]);
    expect(calls.filter((c) => c.args.includes('--summary'))).toHaveLength(2);
  });

  it('skips a camera whose summary fails for another reason, asking it again only every 30 s', async () => {
    let clock = 0;
    let summary: Answer = NO_CAMERA;
    const { calls, runner } = recorder(camera(() => summary));
    const source = new PtpSource({ run: runner, now: () => clock });
    const summaries = (): number => calls.filter((c) => c.args.includes('--summary')).length;

    expect(await source.poll()).toEqual([]);
    summary = fixture('summary');
    clock += 29_999;
    // Each try can take the whole probe timeout, which every card reader's detection waits for.
    expect(await source.poll()).toEqual([]);
    expect(summaries()).toBe(1);
    clock += 1;
    expect(await source.poll()).toEqual([CAMERA]);
    expect(summaries()).toBe(2);
  });

  it('asks a camera whose summary failed at once when it comes back on a port it left', async () => {
    let detected = fixture('auto-detect');
    const { calls, runner } = recorder((args) => {
      if (args[0] === '--auto-detect') return detected;
      return calls.filter((c) => c.args.includes('--summary')).length === 1 ? NO_CAMERA : fixture('summary');
    });
    const source = new PtpSource({ run: runner, now: () => 0 });

    expect(await source.poll()).toEqual([]);
    detected = fixture('auto-detect-empty');
    await source.poll();
    detected = fixture('auto-detect');
    expect(await source.poll()).toEqual([CAMERA]);
    expect(calls.filter((c) => c.args.includes('--summary'))).toHaveLength(2);
  });

  it('asks at once when another model shows up on the port of a camera whose summary failed', async () => {
    let detected = fixture('auto-detect');
    const { calls, runner } = recorder((args) => {
      if (args[0] === '--auto-detect') return detected;
      return calls.filter((c) => c.args.includes('--summary')).length === 1 ? NO_CAMERA : fixture('summary-no-serial');
    });
    const source = new PtpSource({ run: runner, now: () => 0 });

    expect(await source.poll()).toEqual([]);
    detected = detected.replace(MODEL, 'Canon EOS R5');
    expect(await source.poll()).toEqual([{ ...CAMERA, model: 'Canon EOS R5', id: `ptp-Canon EOS R5-${PORT}` }]);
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

  it('leaves out ports other than usb: and ptpip:, such as a card mounted under /media/aim', async () => {
    const detected = [
      fixture('auto-detect').trimEnd(),
      `${'Mass Storage Camera'.padEnd(31)}disk:/media/aim/x`,
      `${'Canon EOS R5'.padEnd(31)}ptpip:192.168.1.20`,
    ].join('\n');
    const { calls, runner } = recorder((args) => (args[0] === '--auto-detect' ? detected : fixture('summary-no-serial')));

    const devices = await new PtpSource({ run: runner }).poll();
    expect(devices.map((d) => d.port)).toEqual([PORT, 'ptpip:192.168.1.20']);
    expect(calls.flatMap((c) => c.args).filter((a) => a.startsWith('disk:'))).toEqual([]);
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

  /** A camera whose `--summary` answers and whose listing answers `listing()`, on the test's clock. */
  function listingCamera(listing: () => Answer) {
    const clock = { now: 0 };
    let detected = fixture('auto-detect');
    const { calls, runner } = recorder((args) => {
      if (args[0] === '--auto-detect') return detected;
      return args.includes('--list-files') ? listing() : camera()(args);
    });
    const source = new PtpSource({ run: runner, now: () => clock.now });
    return {
      clock,
      source,
      summaries: (): number => calls.filter((c) => c.args.includes('--summary')).length,
      /** The camera leaves its port (`false`) or is back on it. */
      plug: (plugged: boolean): void => {
        detected = fixture(plugged ? 'auto-detect' : 'auto-detect-empty');
      },
      /** Opens the camera and has its DCIM check's listing come back busy. */
      listBusy: async (): Promise<void> => {
        await expect((await source.open(CAMERA)).hasCameraFolders()).rejects.toBeInstanceOf(BusyError);
      },
    };
  }

  it('a busy listing marks the port stale and backs off: 30 s, 60 s, 120 s, then 300 s each time (R149)', async () => {
    const { clock, source, summaries, listBusy } = listingCamera(() => BUSY);
    await source.poll();

    for (const wait of [30_000, 60_000, 120_000, 300_000, 300_000]) {
      await listBusy();
      const listedAt = clock.now;
      const asked = summaries();
      // Listed busy under the ID it was known by, and not asked until the wait is over.
      clock.now = listedAt + 3_000;
      expect(await source.poll()).toEqual([{ ...CAMERA, busy: true }]);
      clock.now = listedAt + wait - 1;
      expect(await source.poll()).toEqual([{ ...CAMERA, busy: true }]);
      expect(summaries()).toBe(asked);
      clock.now = listedAt + wait;
      expect(await source.poll()).toEqual([CAMERA]);
      expect(summaries()).toBe(asked + 1);
    }
  });

  it('never holds a camera that answers within the back-off; a listing that works starts the back-off over at 30 s (R149)', async () => {
    let listing: Answer = BUSY;
    const { clock, source, summaries, listBusy } = listingCamera(() => listing);
    await source.poll();
    await listBusy();
    clock.now = 30_000;
    await source.poll();
    await listBusy();

    // An open within the second wait (60 s) finds the camera free, and its listing works.
    clock.now = 40_000;
    listing = fixture('list-files');
    expect(await (await source.open(CAMERA)).hasCameraFolders()).toBe(true);
    expect(await source.poll()).toEqual([CAMERA]);

    // The next busy listing waits 30 s again, not 120 s.
    listing = BUSY;
    await listBusy();
    const asked = summaries();
    clock.now = 69_999;
    expect(await source.poll()).toEqual([{ ...CAMERA, busy: true }]);
    clock.now = 70_000;
    expect(await source.poll()).toEqual([CAMERA]);
    expect(summaries()).toBe(asked + 1);
  });

  it('asks a camera whose listing was busy at once when it is plugged in again (R149)', async () => {
    const { source, summaries, plug, listBusy } = listingCamera(() => BUSY);
    await source.poll();
    await listBusy();

    plug(false);
    expect(await source.poll()).toEqual([]);
    plug(true);
    const asked = summaries();
    expect(await source.poll()).toEqual([CAMERA]);
    expect(summaries()).toBe(asked + 1);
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

/** The camera folder under the work dir, store included (R163). */
const localDir = (work: string, folder: string): string => path.join(work, ...folder.split('/').filter((s) => s !== ''));
const patternOf = (work: string, folder: string): string => path.join(localDir(work, folder), '%f.%C');
const localOf = (work: string, f: PtpFile): string => path.join(localDir(work, f.folder), f.name);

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
        await writeFile(target, `bytes of ${f.folder}/${f.name}`);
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
    expect(await s.hasCameraFolders()).toBe(true);
    expect(argsOf(calls)).toEqual([
      ['--port', PORT, '--list-files'],
      ['--port', PORT, '--list-files'],
    ]);
  });

  it("lets the scan right after the DCIM check take that check's listing, once and within a minute", async () => {
    let clock = 0;
    const { calls, runner } = recorder(camera());
    const s = new PtpSession({ volumeId: SERIAL_ID, port: PORT, run: runner, now: () => clock });

    expect(await s.hasCameraFolders()).toBe(true);
    clock += 30_000;
    expect((await collect(s.list())).map((f) => f.relpath)).toEqual(LISTED.map((f) => f.relpath));
    expect(calls).toHaveLength(1);
    // A second scan lists afresh, and so does one that comes too late.
    await collect(s.list());
    await s.hasCameraFolders();
    clock += 60_001;
    await collect(s.list());
    expect(argsOf(calls)).toEqual(Array.from({ length: 4 }, () => ['--port', PORT, '--list-files']));
  });

  it('rejects with BusyError when another program holds the camera as it lists; another failure names gphoto2\'s error', async () => {
    const { runner } = recorder(() => BUSY);
    await expect(collect(session(runner).list())).rejects.toBeInstanceOf(BusyError);
    await expect(session(runner).hasCameraFolders()).rejects.toBeInstanceOf(BusyError);

    const { runner: failing } = recorder(() => NO_CAMERA);
    await expect(collect(session(failing).list())).rejects.toThrow('Cannot list the camera: Error: No camera found.');
  });

  it('lists a file whose folder or name could leave its folder as unsafe; the scan records it a read error (R164)', async () => {
    const line = (n: number, name: string): string => `#${String(n).padEnd(5)} ${name.padEnd(27)}rd     1 KB`;
    const listing = [
      "There is 1 file in folder '/store_00010001/DCIM/../../..'.",
      line(1, 'ESCAPE.JPG'),
      "There are 4 files in folder '/store_00010001/DCIM/100NIKON'.",
      line(2, '..'),
      line(3, 'A\\B.JPG'),
      line(4, 'BEL\u0007.JPG'),
      line(5, 'DSC_0001.JPG'),
    ].join('\n');
    const s = session(recorder(() => listing).runner);

    const files = await collect(s.list());
    expect(files.map((f) => [f.relpath, f.readError])).toEqual([
      ['DCIM/../../../ESCAPE.JPG', 'unsafe path'],
      ['DCIM/100NIKON/..', 'unsafe path'],
      ['DCIM/100NIKON/A\\B.JPG', 'unsafe path'],
      ['DCIM/100NIKON/BEL\u0007.JPG', 'unsafe path'],
      ['DCIM/100NIKON/DSC_0001.JPG', undefined],
    ]);
    const scanned = await scanVolume(s, { requireDcim: true, extensions: new Set(['jpg']), sidecars: true, imported: new Map(), instances: ['nas'] });
    expect(scanned.map((f) => [f.relpath, f.classification])).toEqual([
      ['DCIM/../../../ESCAPE.JPG', { status: 'failed', reason: 'read_error', error: 'unsafe path' }],
      ['DCIM/100NIKON/..', { status: 'failed', reason: 'read_error', error: 'unsafe path' }],
      ['DCIM/100NIKON/A\\B.JPG', { status: 'failed', reason: 'read_error', error: 'unsafe path' }],
      ['DCIM/100NIKON/BEL\u0007.JPG', { status: 'failed', reason: 'read_error', error: 'unsafe path' }],
      ['DCIM/100NIKON/DSC_0001.JPG', { status: 'pending' }],
    ]);
  });

  it('refuses to download a crafted file whose target would leave the work dir (R164)', async () => {
    const { calls, runner } = recorder(downloader(LISTED));
    const outside: PtpFile = { ...LISTED[0], relpath: 'DCIM/x.JPG', folder: '/store_00010001/../../outside', name: 'x.JPG' };
    const parent: PtpFile = { ...LISTED[1], name: '..' };

    const results = await collect(session(runner).materializeMany([outside, parent, LISTED[0]], work));
    expect(results).toEqual([
      { file: outside, error: 'unsafe path' },
      { file: parent, error: 'unsafe path' },
      { file: LISTED[0], path: localOf(work, LISTED[0]) },
    ]);
    await expect(session(runner).materialize(outside, work)).rejects.toThrow('unsafe path');
    expect(argsOf(calls)).toEqual([getArgs(work, '/store_00010001/DCIM/100NIKON', [1])]);
    // Not even its folder is made: the old code created `<work>/../outside`.
    expect(existsSync(path.join(work, '..', 'outside'))).toBe(false);
  });

  const oneFileIn = (folder: string, name = 'C0001.MP4'): string =>
    `There is 1 file in folder '${folder}'.\n#1     ${name.padEnd(27)}rd     1 KB\n`;

  it.each([
    ['/store_00010001/PRIVATE/M4ROOT/CLIP', true],
    ['/store_00010001/PRIVATE/AVCHD/BDMV/STREAM', true],
    ['/store_00010001/PRIVATE/OTHER', false],
    ['/store_00010001/MISC', false],
  ])('asks for camera folders of a camera whose only media is in %s: %s', async (folder, expected) => {
    const { runner } = recorder(() => oneFileIn(folder));
    expect(await session(runner).hasCameraFolders()).toBe(expected);
  });

  it('scans the media under /store_00010001/PRIVATE/M4ROOT/CLIP by its relpath without the store', async () => {
    const listing = oneFileIn('/store_00010001/PRIVATE/M4ROOT/CLIP');
    const scanned = await scanVolume(session(recorder(() => listing).runner), { requireDcim: true, extensions: new Set(['mp4']), sidecars: true, imported: new Map(), instances: ['nas'] });
    expect(scanned.map((f) => f.relpath)).toEqual(['PRIVATE/M4ROOT/CLIP/C0001.MP4']);
  });


  it("downloads each folder's files in calls of at most batchSize, in argument order (R147, R148)", async () => {
    const { calls, runner } = recorder(downloader(LISTED));
    const results = await collect(session(runner, 2).materializeMany(LISTED, work));

    expect(argsOf(calls)).toEqual([
      getArgs(work, '/store_00010001/DCIM/100NIKON', [1, 2]),
      getArgs(work, '/store_00010001/DCIM/100NIKON', [3]),
      getArgs(work, '/store_00010001/DCIM/101NIKON', [1, 2]),
      getArgs(work, '/store_00010001/DCIM/101NIKON', [3]),
    ]);
    expect(results).toEqual(LISTED.map((file) => ({ file, path: localOf(work, file) })));
    expect(results[4]).toEqual({ file: LISTED[4], path: path.join(work, 'store_00010001', 'DCIM', '101NIKON', 'DSC_0102.JPG') });
    expect(await readFile(localOf(work, LISTED[4]), 'utf8')).toBe('bytes of /store_00010001/DCIM/101NIKON/DSC_0102.JPG');
  });

  it("keeps two stores' files with one relpath apart, and batches each folder however they interleave (R163)", async () => {
    const twin = (store: string, index: number): PtpFile => ({
      relpath: `DCIM/100NIKON/DSC_000${index}.JPG`,
      size: 1024,
      mtime: 0,
      folder: `/${store}/DCIM/100NIKON`,
      index,
      name: `DSC_000${index}.JPG`,
    });
    // In the scan's relpath order the two slots alternate.
    const files = [twin('store_00010001', 1), twin('store_00020001', 1), twin('store_00010001', 2), twin('store_00020001', 2)];
    const { calls, runner } = recorder(downloader(files));
    const results = await collect(session(runner).materializeMany(files, work));

    expect(argsOf(calls)).toEqual([
      getArgs(work, '/store_00010001/DCIM/100NIKON', [1, 2]),
      getArgs(work, '/store_00020001/DCIM/100NIKON', [1, 2]),
    ]);
    expect(results).toEqual([files[0], files[2], files[1], files[3]].map((file) => ({ file, path: localOf(work, file) })));
    expect(await readFile(localOf(work, files[0]), 'utf8')).toBe('bytes of /store_00010001/DCIM/100NIKON/DSC_0001.JPG');
    expect(await readFile(localOf(work, files[1]), 'utf8')).toBe('bytes of /store_00020001/DCIM/100NIKON/DSC_0001.JPG');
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

  /** `sizes.length` files of one folder, each of its size in bytes. */
  const sized = (sizes: number[], ext: string): PtpFile[] =>
    sizes.map((size, i) => ({
      relpath: `DCIM/100NIKON/DSC_${1000 + i}.${ext}`,
      size,
      mtime: 0,
      folder: '/store_00010001/DCIM/100NIKON',
      index: i + 1,
      name: `DSC_${1000 + i}.${ext}`,
    }));
  const filesPerCall = (calls: Call[]): number[] => calls.map((c) => c.args.filter((a) => a === '--get-file').length);
  const MiB = 1024 * 1024;

  it('cuts a call at 256 MiB of listed bytes as well as at batchSize files; a bigger file goes alone', async () => {
    const clips = sized([100, 100, 100, 100, 300, 100].map((n) => n * MiB), 'MOV');
    const { calls, runner } = recorder(downloader(clips));
    const results = await collect(session(runner, 20).materializeMany(clips, work));

    expect(filesPerCall(calls)).toEqual([2, 2, 1, 1]);
    expect(results.every((r) => 'path' in r)).toBe(true);
  });

  it('still takes 20 JPEGs of 12 MB per call; 25 MB RAWs go 10 per call under the byte cap', async () => {
    const jpegs = sized(Array.from({ length: 25 }, () => 12_000_000), 'JPG');
    const raws = sized(Array.from({ length: 20 }, () => 25_000_000), 'NEF');
    const small = recorder(downloader(jpegs));
    const big = recorder(downloader(raws));
    await collect(session(small.runner).materializeMany(jpegs, work));
    await collect(session(big.runner).materializeMany(raws, work));

    expect(filesPerCall(small.calls)).toEqual([20, 5]);
    expect(filesPerCall(big.calls)).toEqual([10, 10]);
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

  it('gives a lone file too big for ten minutes at 2 MiB/s that long: 1300 MiB 650 s, 1200 MiB 600 s (R151)', async () => {
    const timeoutFor = async (bytes: number): Promise<number | undefined> => {
      const clip = sized([bytes], 'MOV');
      const { calls, runner } = recorder(downloader(clip));
      await collect(session(runner).materializeMany(clip, work));
      return calls.find((c) => c.args.includes('--get-file'))?.opts?.timeoutMs;
    };

    expect(await timeoutFor(1300 * MiB)).toBe(650_000);
    expect(await timeoutFor(1200 * MiB)).toBe(600_000);
  });

  it('returns the files of a failed call that landed, and an error for the others (R147)', async () => {
    const stderr = "\n*** Error ***\nPTP I/O Error\n*** Error (-7: 'PTP I/O Error') ***\n\nFor debugging messages, please use the --debug option.\n";
    const { runner } = recorder(downloader(LISTED, { landed: 1, stderr }));
    const results = await collect(session(runner).materializeMany(LISTED.slice(0, 3), work));

    expect(results).toEqual([
      { file: LISTED[0], path: localOf(work, LISTED[0]) },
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
      { file: scanned, path: localOf(work, LISTED[4]) },
    ]);
    expect(calls.at(-1)?.args).toEqual(getArgs(work, '/store_00010001/DCIM/101NIKON', [2]));
  });

  it('materialize returns the one local path, or throws its error', async () => {
    const { runner } = recorder(downloader(LISTED));
    expect(await session(runner).materialize(LISTED[3], work)).toBe(localOf(work, LISTED[3]));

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
    expect(local).toBe(path.join(work, 'store_00010001', 'DCIM', '100NIKON', 'DSC_0001.JPG'));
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

  it('imports both slots of a camera whose stores hold one relpath, each with its own bytes (R163)', async () => {
    const cameraDir = path.join(tmp, 'dual-camera');
    const slot = (store: string): string => path.join(cameraDir, store, 'DCIM', '100NIKON', 'DSC_0001.JPG');
    await mkdir(path.dirname(slot('store_00010001')), { recursive: true });
    await mkdir(path.dirname(slot('store_00020001')), { recursive: true });
    await writeTinyJpeg(slot('store_00010001'), { DateTimeOriginal: '2026:10:23 10:00:00', Model: 'Slot one' });
    await writeTinyJpeg(slot('store_00020001'), { DateTimeOriginal: '2026:10:23 10:00:00', Model: 'Slot two, other bytes' });
    const restore = setEnv({ GPHOTO2_FIXTURE_DIR: cameraDir });
    const worker = await startWorker({ env: { AIM_PTP: '1' } });
    try {
      await worker.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'), 15_000);
      const nas = path.join(worker.configDir, 'nas');
      configure(worker, nas);

      const job = await importCard(worker, SERIAL_ID);
      expect(job).toMatchObject({ status: 'success', files_done: 2 });
      const copies = await filesByName(nas);
      expect(new Set(copies.keys())).toEqual(new Set(['DSC_0001.JPG', 'DSC_0001_1.JPG']));
      const landed = await Promise.all([...copies.values()].map((p) => readFile(p, 'base64')));
      const originals = await Promise.all(['store_00010001', 'store_00020001'].map((s) => readFile(slot(s), 'base64')));
      expect(originals[0]).not.toBe(originals[1]);
      expect(new Set(landed)).toEqual(new Set(originals));
    } finally {
      await worker.stop();
      restore();
    }
  }, 60_000);

  it('imports both slots of a backup-mode pair with identical bytes, and indexes their one key once (R158)', async () => {
    const cameraDir = path.join(tmp, 'mirrored-camera');
    const slot = (store: string): string => path.join(cameraDir, store, 'DCIM', '100NIKON', 'DSC_0001.JPG');
    await mkdir(path.dirname(slot('store_00010001')), { recursive: true });
    await mkdir(path.dirname(slot('store_00020001')), { recursive: true });
    await writeTinyJpeg(slot('store_00010001'), { DateTimeOriginal: '2026:10:23 10:00:00' });
    await copyFile(slot('store_00010001'), slot('store_00020001'));
    const restore = setEnv({ GPHOTO2_FIXTURE_DIR: cameraDir });
    const worker = await startWorker({ env: { AIM_PTP: '1' } });
    try {
      await worker.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'), 15_000);
      const nas = path.join(worker.configDir, 'nas');
      configure(worker, nas);

      // Not deduped inside the job: both slots export, the second under `_1`.
      const job = await importCard(worker, SERIAL_ID);
      expect(job).toMatchObject({ status: 'success', files_done: 2 });
      const copies = await filesByName(nas);
      expect(new Set(copies.keys())).toEqual(new Set(['DSC_0001.JPG', 'DSC_0001_1.JPG']));
      const original = await readFile(slot('store_00010001'), 'base64');
      const landed = await Promise.all([...copies.values()].map((p) => readFile(p, 'base64')));
      expect(landed).toEqual([original, original]);
      // The store is not in the key (relpath, KB × 1024, mtime 0): the pair leaves one index row…
      const indexed = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, SERIAL_ID)).all();
      expect(indexed.map((r) => r.relpath)).toEqual(['DCIM/100NIKON/DSC_0001.JPG']);
      // …which skips both on the next import.
      const again = await importCard(worker, SERIAL_ID);
      expect(again).toMatchObject({ status: 'success', files_total: 0, files_skipped: 2 });
    } finally {
      await worker.stop();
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

  it('holds a camera whose listing is busy through the back-off, and asks it at once when re-plugged (R149)', async () => {
    const restore = setEnv({ GPHOTO2_BUSY_LIST: '1', GPHOTO2_PORT: undefined });
    const worker = await startWorker({ env: { AIM_PTP: '1' } });
    try {
      // Its summary answers, so it is known by its serial number; its DCIM check's listing is busy.
      await worker.waitFor((s) => s.devices.some((d) => d.state === 'error'), 15_000);
      delete process.env.GPHOTO2_BUSY_LIST;
      await worker.devices.pollNow();
      // Free now, but not asked again until the back-off has passed: still held, and no re-admission.
      expect((await worker.state()).devices).toEqual([
        expect.objectContaining({ id: SERIAL_ID, state: 'error', message: 'Camera busy or locked', busy: true }),
      ]);

      // A re-plug comes back under a new USB device number: asked afresh, and admitted.
      process.env.GPHOTO2_PORT = 'usb:001,005';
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

/**
 * The worker's importer with a camera answering in-process, on any platform. `busy` makes every
 * claim (`--summary`) and listing answer as a camera another program holds, `listBusy` only the
 * listing; `onDownload` runs as each `--get-file` call begins, which `downloads` records.
 */
describe('the importer and a PTP camera (R149, R151)', () => {
  let worker: TestWorker | undefined;

  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
    setRunner(null);
  });

  function inProcessCamera() {
    const cam = { busy: false, listBusy: false, downloads: [] as string[][], onDownload: (): void => {} };
    const download = downloader(LISTED);
    const { runner } = recorder(async (args) => {
      if (args.includes('--get-file')) {
        cam.downloads.push(args);
        cam.onDownload();
        return download(args);
      }
      if (cam.busy && (args.includes('--summary') || args.includes('--list-files'))) return BUSY;
      if (cam.listBusy && args.includes('--list-files')) return BUSY;
      return camera()(args);
    });
    setRunner(runner);
    return cam;
  }

  /** A worker with the camera waiting and a folder exporter; jobs are started by hand. */
  async function startWithCamera(): Promise<TestWorker> {
    const started = await startWorker({ env: { AIM_PTP: '1' } });
    worker = started;
    await started.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'), 15_000);
    configure(started, path.join(started.configDir, 'nas'));
    return started;
  }

  const folderOf = (args: string[]): string | undefined => args[args.indexOf('--folder') + 1];

  it('asks for no further batch once the job is cancelled: the second folder is never downloaded (R151)', async () => {
    const cam = inProcessCamera();
    const w = await startWithCamera();
    // The user cancels while the first batch (100NIKON's three files) is on its way.
    cam.onDownload = () => {
      for (const job of w.queue.running()) void w.queue.cancel(job.id);
    };

    const job = await importCard(w, SERIAL_ID);

    expect(job).toMatchObject({ status: 'cancelled', files_done: 0 });
    expect(cam.downloads.map(folderOf)).toEqual(['/store_00010001/DCIM/100NIKON']);
  }, 60_000);

  it('fails the job of a camera another program claimed, and imports again once a poll finds it free (R149)', async () => {
    const cam = inProcessCamera();
    const w = await startWithCamera();
    const first = await importCard(w, SERIAL_ID);
    expect(first).toMatchObject({ status: 'success', files_done: LISTED.length });
    // The job let the camera go; another program (gvfs) takes it before the next import.
    cam.busy = true;

    const claimed = await importCard(w, SERIAL_ID);

    expect(claimed).toMatchObject({ status: 'failed', message: 'Camera busy or locked' });
    expect((await w.state()).devices).toEqual([
      expect.objectContaining({ id: SERIAL_ID, state: 'error', message: 'Camera busy or locked' }),
    ]);
    cam.busy = false;
    await w.devices.pollNow();
    await w.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'), 15_000);
    const again = await importCard(w, SERIAL_ID);
    expect(again).toMatchObject({ status: 'success', files_total: 0, files_skipped: LISTED.length });
  }, 60_000);

  it('holds a camera whose listing stays busy: over three polls one error frame, and no further card.detected or job (R149)', async () => {
    const cam = inProcessCamera();
    // Seen busy first, so it is held unopened while the notifier is set up.
    cam.busy = true;
    const w = await startWorker({ env: { AIM_PTP: '1' } });
    worker = w;
    await w.waitFor((s) => s.devices.some((d) => d.state === 'error'), 15_000);
    const sent: string[] = [];
    w.plugins.register({
      pluginKind: 'notifier',
      typeId: 'recorder',
      displayName: 'Recorder',
      config: z.object({}),
      create: () => ({
        validate: async () => [],
        test: async () => ({ ok: true, message: 'ok' }),
        send: async (msg) => {
          sent.push(msg.event.name);
        },
      }),
    });
    // Auto-import without the DCIM check: every admission sends card.detected and starts a job.
    // The 30 s interval outlasts the test, so only its own polls run.
    w.writeSettings({
      version: 1,
      general: { auto_import: true, require_dcim: false, poll_interval_s: 30 },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root: path.join(w.configDir, 'nas') } }],
      notifiers: [{ id: 'phone', type: 'recorder', name: 'Phone', events: ['card.detected', 'job.problem'] }],
    });

    // Its summary answers now, but its listing stays busy: the auto-import's scan fails.
    cam.busy = false;
    cam.listBusy = true;
    await w.devices.pollNow();
    expect(await w.finishedJob(SERIAL_ID)).toMatchObject({ status: 'failed', message: 'Camera busy or locked' });
    await w.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'error'), 15_000);

    const frames: DeviceView[] = [];
    const off = w.bus.on((e) => {
      if (e.type === 'device') frames.push(e.device);
    });
    await w.devices.pollNow();
    await w.devices.pollNow();
    await w.devices.pollNow();
    off();
    await w.notify.drain();

    expect(frames).toEqual([
      expect.objectContaining({ id: SERIAL_ID, state: 'error', message: 'Camera busy or locked', busy: true }),
    ]);
    expect(sent.filter((name) => name === 'card.detected')).toHaveLength(1);
    expect(sent.filter((name) => name === 'job.problem')).toHaveLength(1);
  }, 60_000);
});
