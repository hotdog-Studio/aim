import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { importedFiles, jobFiles, jobs, migrateDb, notifications, openDb, settings, volumes } from '@aim/core/db';
import type { JobRow } from '@aim/core/db';
import type { DeviceView } from '@aim/core/events';
import { BusyError } from '@aim/core/plugins';
import type { DeviceInfo, Materialized, SourceFile } from '@aim/core/plugins';
import { defaultSettings, parseSettings } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { z } from 'zod';
import { copyCard, fixtureCard } from '../../../../test/helpers/cards.ts';
import { writeTinyJpeg } from '../../../../test/helpers/media.ts';
import { startWorker } from '../../test/harness.ts';
import type { TestWorker } from '../../test/harness.ts';
import { NOTHING_NEW_MESSAGE } from '../importer/empty.ts';
import { scanVolume } from '../scan.ts';
import { SysError, run, setRunner } from '../sys.ts';
import type { RunOptions, RunResult, Runner } from '../sys.ts';
import { FORBIDDEN_GPHOTO2_ARGS, parseAutoDetect, parseListFiles } from './gphoto2-parse.ts';
import type { PtpFile } from './gphoto2-parse.ts';
import { builtinRegistry } from '../plugins/load.ts';
import { builtinSourceTypes } from './index.ts';
import { SourceSet } from './instances.ts';
import { Gphoto2Transport } from './camera/gphoto2-transport.ts';
import type { CameraFile } from './camera/transport.ts';
import { PtpSession, PtpSource, parseNetworkCameras } from './ptp.ts';

const PORT = 'usb:001,004';
const MODEL = 'Nikon Z 6_2';
const SERIAL_ID = 'ptp-6012345';
const FALLBACK_ID = `ptp-${MODEL}-${PORT}`;
/** A USB camera is named by what `--summary` (or, before it answered, `--auto-detect`) says it is. */
const CAMERA: DeviceInfo = { id: SERIAL_ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: PORT, model: MODEL, label: MODEL };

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

  describe("a camera's card carries the camera's name", () => {
    const SONY_SUMMARY = 'Camera summary:\nManufacturer: Sony Corporation\nModel: ZV-E10\n  Serial Number: 3285283006605419\n';
    const SONY_DETECT = `${'Model'.padEnd(31)}Port\n${'-'.repeat(58)}\n${'Sony Alpha-A6300 (Control)'.padEnd(31)}${PORT}\n`;
    const detecting =
      (summary: () => Answer) =>
      (args: string[]): Answer => {
        if (args[0] === '--auto-detect') return SONY_DETECT;
        return args.includes('--summary') ? summary() : '';
      };

    it('labels the camera with the make and model its summary reports, the id staying ptp-<serial>', async () => {
      const { runner } = recorder(detecting(() => SONY_SUMMARY));
      const source = new PtpSource({ run: runner });
      const expected = { id: 'ptp-3285283006605419', sourceKind: 'ptp', sourceInstance: 'ptp', port: PORT, model: 'Sony Alpha-A6300 (Control)', label: 'Sony ZV-E10' };

      expect(await source.poll()).toEqual([expected]);
      // The cached answer keeps the name on every later poll (the row is refreshed at each plug).
      expect(await source.poll()).toEqual([expected]);
    });

    it('labels a camera from the Nikon fixture "Nikon Z 6_2" and one without a serial number likewise', async () => {
      const { runner } = recorder(camera(() => fixture('summary-no-serial')));
      expect(await new PtpSource({ run: runner }).poll()).toEqual([{ ...CAMERA, id: FALLBACK_ID, label: 'Nikon Z 6_2' }]);
    });

    it('falls back to the --auto-detect model when the summary names neither make nor model', async () => {
      const { runner } = recorder(detecting(() => 'Camera summary:\n  Serial Number: 77\n'));
      expect(await new PtpSource({ run: runner }).poll()).toEqual([
        { id: 'ptp-77', sourceKind: 'ptp', sourceInstance: 'ptp', port: PORT, model: 'Sony Alpha-A6300 (Control)', label: 'Sony Alpha-A6300 (Control)' },
      ]);
    });

    it('gives a network camera whose summary names no make or model no label: its id shows as today', async () => {
      const { runner } = recorder(networkCamera(() => 'Camera summary:\n  Serial Number: 77\n'));
      const [device] = await new PtpSource({ run: runner, networkCameras: [ADDRESS] }).poll();
      expect(device).toEqual({ id: 'ptp-77', sourceKind: 'ptp', sourceInstance: 'ptp', port: NET_PORT, model: 'Network camera' });
      expect('label' in device).toBe(false);
    });

    it('names a busy USB camera by its --auto-detect model', async () => {
      const { runner } = recorder(camera(() => BUSY));
      expect(await new PtpSource({ run: runner, now: () => 0 }).poll()).toEqual([{ ...CAMERA, id: FALLBACK_ID, busy: true, label: MODEL }]);
    });

    it('names an answering network camera by what its summary says, not by its address', async () => {
      const { runner } = recorder(networkCamera(() => SONY_SUMMARY));
      const source = new PtpSource({ run: runner, networkCameras: [ADDRESS] });
      expect(await source.poll()).toEqual([
        { id: 'ptp-3285283006605419', sourceKind: 'ptp', sourceInstance: 'ptp', port: NET_PORT, model: 'Sony ZV-E10', label: 'Sony ZV-E10' },
      ]);
    });
  });

  it('still lists a camera whose summary is busy, as busy, and asks again on the next poll', async () => {
    let summary: Answer = BUSY;
    const { calls, runner } = recorder(camera(() => summary));
    // No time passes: a busy answer is not a failed probe, so no retry gap applies.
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

const ADDRESS = '192.168.1.5';
const NET_PORT = `ptpip:${ADDRESS}`;
/** A network camera that has never answered is known by its address alone. */
const NET_UNKNOWN_ID = `ptp-${NET_PORT}`;
const NET_CAMERA: DeviceInfo = { ...CAMERA, port: NET_PORT };
const NET_UNREACHABLE: DeviceInfo = {
  id: NET_UNKNOWN_ID,
  sourceKind: 'ptp',
  sourceInstance: 'ptp',
  port: NET_PORT,
  label: ADDRESS,
  unreachable: true,
};
/** What gphoto2 prints when nothing answers on the address (libgphoto2's "no such device" text). */
const NOT_ANSWERING: RunResult = { stdout: '', stderr: '\n*** Error: Could not find the requested device ***\n\n', code: 1 };
const NOT_ANSWERING_LOG = 'Error: Could not find the requested device';

/**
 * gphoto2 with a network camera only: `--auto-detect` lists nothing (it never finds a PTP/IP camera),
 * and `--summary` on any port answers `summary()`.
 */
function networkCamera(summary: () => Answer = () => fixture('summary')) {
  return (args: string[]): Answer => {
    if (args[0] === '--auto-detect') return fixture('auto-detect-empty');
    if (args.includes('--summary')) return summary();
    if (args.includes('--list-files')) return fixture('list-files');
    throw new Error(`unexpected gphoto2 ${args.join(' ')}`);
  };
}

/** A source's log, when a test does not read it. */
const quiet = (): void => {};

const summariesOf = (calls: Call[]): string[][] => calls.filter((c) => c.args.includes('--summary')).map((c) => c.args);

describe('PtpSource network cameras', () => {
  it('probes a configured address with --summary on its ptpip: port and offers the camera under its serial', async () => {
    const { runner } = recorder(networkCamera());
    expect(await new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS] }).poll()).toEqual([NET_CAMERA]);
  });

  it('asks for the summary once per address, as for a USB port', async () => {
    const { calls, runner } = recorder(networkCamera());
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS] });

    await source.poll();
    await source.poll();
    expect(argsOf(calls)).toEqual([['--auto-detect'], ['--port', NET_PORT, '--summary'], ['--auto-detect']]);
  });

  it('names the camera by the model its summary gives: the maker\'s first word, then the model', async () => {
    const { runner } = recorder(networkCamera(() => fixture('summary-no-serial')));
    const [device] = await new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS] }).poll();
    expect(device).toEqual({ ...NET_CAMERA, id: `ptp-${MODEL}-${NET_PORT}` });
  });

  it('polls nothing on the network when no address is configured', async () => {
    const { calls, runner } = recorder(networkCamera());
    await new PtpSource({ run: runner }).poll();
    expect(argsOf(calls)).toEqual([['--auto-detect']]);
  });

  it('probes every configured address, each once, and a repeated address once', async () => {
    const { calls, runner } = recorder(networkCamera());
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS, '192.168.1.6:15740', ADDRESS] });

    await source.poll();
    expect(summariesOf(calls)).toEqual([
      ['--port', NET_PORT, '--summary'],
      ['--port', 'ptpip:192.168.1.6:15740', '--summary'],
    ]);
  });

  it('lists a camera found by --auto-detect on a configured address once', async () => {
    const detected = [fixture('auto-detect').trimEnd(), `${'Canon EOS R5'.padEnd(31)}${NET_PORT}`].join('\n');
    const { runner } = recorder((args) => (args[0] === '--auto-detect' ? detected : fixture('summary')));

    const devices = await new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS] }).poll();
    expect(devices.map((d) => d.port)).toEqual([PORT, NET_PORT]);
  });

  it('gives a network probe a shorter timeout than a USB one, so a camera that sleeps stalls no poll for long', async () => {
    const { calls, runner } = recorder(networkCamera());
    await new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS] }).poll();
    expect(calls.find((c) => c.args.includes('--summary'))?.opts?.timeoutMs).toBe(10_000);
  });

  it('lists an address that does not answer as unreachable, under its address, and the poll does not fail', async () => {
    const { runner } = recorder(networkCamera(() => NOT_ANSWERING));
    expect(await new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS] }).poll()).toEqual([NET_UNREACHABLE]);
  });

  it('backs an unreachable address off as a busy camera: 30 s, 60 s, 120 s, then 300 s between probes', async () => {
    const clock = { now: 0 };
    const probedAt: number[] = [];
    const { runner } = recorder(
      networkCamera(() => {
        probedAt.push(clock.now);
        return NOT_ANSWERING;
      }),
    );
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => clock.now });

    for (const at of [0, 29_999, 30_000, 89_999, 90_000, 209_999, 210_000, 509_999, 510_000, 809_999, 810_000]) {
      clock.now = at;
      await source.poll();
    }
    expect(probedAt).toEqual([0, 30_000, 90_000, 210_000, 510_000, 810_000]);
  });

  it('keeps listing an unreachable address while it backs off, without asking it', async () => {
    const clock = { now: 0 };
    const { calls, runner } = recorder(networkCamera(() => NOT_ANSWERING));
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => clock.now });
    await source.poll();

    clock.now = 29_999;
    expect(await source.poll()).toEqual([NET_UNREACHABLE]);
    expect(summariesOf(calls)).toHaveLength(1);
  });

  it('offers the camera when it answers after the wait, and starts the back-off over for a later failure', async () => {
    const clock = { now: 0 };
    let summary: Answer = NOT_ANSWERING;
    const { calls, runner } = recorder(networkCamera(() => summary));
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => clock.now });
    await source.poll();
    clock.now = 30_000;
    await source.poll();

    clock.now = 90_000;
    summary = fixture('summary');
    expect(await source.poll()).toEqual([NET_CAMERA]);
    expect(summariesOf(calls)).toHaveLength(3);
  });

  it('logs one line when a streak of failures begins and one when the camera answers again, never one per poll', async () => {
    const clock = { now: 0 };
    let summary: Answer = NOT_ANSWERING;
    const lines: string[] = [];
    const { runner } = recorder(networkCamera(() => summary));
    const source = new PtpSource({ run: runner, networkCameras: [ADDRESS], now: () => clock.now, log: (line) => lines.push(line) });

    for (const at of [0, 3_000, 30_000, 33_000]) {
      clock.now = at;
      await source.poll();
    }
    summary = fixture('summary');
    clock.now = 90_000;
    await source.poll();
    await source.poll();

    expect(lines).toEqual([
      `ptp: network camera ${ADDRESS} is not reachable: ${NOT_ANSWERING_LOG}`,
      `ptp: network camera ${ADDRESS} answers again`,
    ]);
  });

  it('lists a network camera another program holds as busy, not as unreachable', async () => {
    const { runner } = recorder(networkCamera(() => BUSY));
    const [device] = await new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => 0 }).poll();
    expect(device).toEqual({ id: NET_UNKNOWN_ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: NET_PORT, label: ADDRESS, busy: true });
  });

  it('opens a session on its ptpip: port that lists and downloads there', async () => {
    const { calls, runner } = recorder(networkCamera());
    const session = await new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS] }).open(NET_CAMERA);
    const listed = await collect(session.list());
    expect(listed).toHaveLength(LISTED.length);
    expect(calls.map((c) => c.args.slice(0, 2))).toEqual([
      ['--port', NET_PORT],
      ['--port', NET_PORT],
    ]);
  });

  it('answers "Camera not reachable" when a known network camera no longer answers an open, and keeps listing it by its serial', async () => {
    let summary: Answer = fixture('summary');
    const { runner } = recorder(networkCamera(() => summary));
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => 0 });
    await source.poll();

    summary = NOT_ANSWERING;
    await expect(source.open(NET_CAMERA)).rejects.toThrow('Camera not reachable');
    expect(await source.poll()).toEqual([{ ...NET_CAMERA, label: ADDRESS, unreachable: true }]);
  });

  it('asks a network camera whose open failed again once the wait has passed, and offers it when it answers', async () => {
    const clock = { now: 0 };
    let summary: Answer = fixture('summary');
    const { calls, runner } = recorder(networkCamera(() => summary));
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => clock.now });
    await source.poll();
    summary = NOT_ANSWERING;
    await source.open(NET_CAMERA).catch(() => undefined);

    summary = fixture('summary');
    clock.now = 30_000;
    expect(await source.poll()).toEqual([NET_CAMERA]);
    expect(summariesOf(calls)).toHaveLength(3);
  });

  it('keeps naming gphoto2\'s error for a USB camera that cannot be opened', async () => {
    const { runner } = recorder(camera(() => NO_CAMERA));
    await expect(new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS] }).open(CAMERA)).rejects.toThrow(
      'Cannot open the camera: Error: No camera found.',
    );
  });

  it('passes a ptpip: port through the argument guard', async () => {
    const { calls, runner } = recorder(networkCamera());
    await new PtpSource({ run: runner, log: quiet, networkCameras: ['[fe80::1]:15740'] }).poll();
    expect(summariesOf(calls)).toEqual([['--port', 'ptpip:[fe80::1]:15740', '--summary']]);
  });
});

describe('PtpSource idle network cameras are re-probed slowly', () => {
  /** A network camera on the test's clock; `summary` is what its next `--summary` answers. */
  function idleCamera(answer: Answer = fixture('summary')) {
    const clock = { now: 0 };
    const state = { summary: answer };
    const { calls, runner } = recorder(networkCamera(() => state.summary));
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => clock.now });
    return { clock, state, source, summaries: (): number => summariesOf(calls).length };
  }

  it('asks an idle network camera nothing before 300 s have passed since it answered', async () => {
    const { clock, source, summaries } = idleCamera();
    await source.poll();
    clock.now = 299_999;
    await source.poll();
    expect(summaries()).toBe(1);
  });

  it('asks it once at 300 s', async () => {
    const { clock, source, summaries } = idleCamera();
    await source.poll();
    clock.now = 300_000;
    await source.poll();
    expect(summaries()).toBe(2);
  });

  it('changes nothing when the re-probe answers with the same id, and counts the 300 s from that answer', async () => {
    const { clock, source, summaries } = idleCamera();
    await source.poll();
    clock.now = 300_000;
    expect(await source.poll()).toEqual([NET_CAMERA]);
    clock.now = 599_999;
    await source.poll();
    expect(summaries()).toBe(2);
  });

  it('asks again at 600 s after the first re-probe', async () => {
    const { clock, source, summaries } = idleCamera();
    await source.poll();
    clock.now = 300_000;
    await source.poll();
    clock.now = 600_000;
    await source.poll();
    expect(summaries()).toBe(3);
  });

  it('keeps a camera free that answers the re-probe busy', async () => {
    const { clock, state, source } = idleCamera();
    await source.poll();
    clock.now = 300_000;
    state.summary = BUSY;
    expect(await source.poll()).toEqual([NET_CAMERA]);
  });

  it('lists a camera that is silent at its re-probe as unreachable, by its serial', async () => {
    const { clock, state, source } = idleCamera();
    await source.poll();
    clock.now = 300_000;
    state.summary = NOT_ANSWERING;
    expect(await source.poll()).toEqual([{ ...NET_CAMERA, label: ADDRESS, unreachable: true }]);
  });

  it('backs off from the ladder after a silent re-probe: no probe at 329.999 s, one at 330 s', async () => {
    const { clock, state, source, summaries } = idleCamera();
    await source.poll();
    clock.now = 300_000;
    state.summary = NOT_ANSWERING;
    await source.poll();
    clock.now = 329_999;
    await source.poll();
    expect(summaries()).toBe(2);
  });

  it('asks again at 330 s, and offers the camera when it answers', async () => {
    const { clock, state, source, summaries } = idleCamera();
    await source.poll();
    clock.now = 300_000;
    state.summary = NOT_ANSWERING;
    await source.poll();
    clock.now = 330_000;
    state.summary = fixture('summary');
    expect(await source.poll()).toEqual([NET_CAMERA]);
    expect(summaries()).toBe(3);
  });

  it('logs the silence of a re-probe once, and the answer after it', async () => {
    const lines: string[] = [];
    const clock = { now: 0 };
    let summary: Answer = fixture('summary');
    const { runner } = recorder(networkCamera(() => summary));
    const source = new PtpSource({ run: runner, log: (line) => lines.push(line), networkCameras: [ADDRESS], now: () => clock.now });
    await source.poll();
    clock.now = 300_000;
    summary = NOT_ANSWERING;
    await source.poll();
    clock.now = 330_000;
    summary = fixture('summary');
    await source.poll();
    expect(lines).toEqual([
      `ptp: network camera ${ADDRESS} is not reachable: ${NOT_ANSWERING_LOG}`,
      `ptp: network camera ${ADDRESS} answers again`,
    ]);
  });

  it('asks nothing of a camera with a session open, as while a job runs', async () => {
    const { clock, source, summaries } = idleCamera();
    await source.poll();
    await source.open(NET_CAMERA);
    clock.now = 900_000;
    await source.poll();
    expect(summaries()).toBe(2);
  });

  it('asks the camera again once its session is closed and the 300 s have passed since it answered', async () => {
    const { clock, source, summaries } = idleCamera();
    await source.poll();
    const session = await source.open(NET_CAMERA);
    clock.now = 900_000;
    await session.close();
    await source.poll();
    expect(summaries()).toBe(3);
  });

  it('never re-probes a USB camera on a clock', async () => {
    const clock = { now: 0 };
    const { calls, runner } = recorder(camera());
    const source = new PtpSource({ run: runner, now: () => clock.now });
    await source.poll();
    clock.now = 3_600_000;
    await source.poll();
    expect(summariesOf(calls)).toHaveLength(1);
  });

  it('logs the first failure again when an auto-detected ptpip: camera left and came back silent', async () => {
    const lines: string[] = [];
    let detected = [fixture('auto-detect').trimEnd(), `${'Canon EOS R5'.padEnd(31)}ptpip:192.168.1.20`].join('\n');
    const { runner } = recorder((args) => (args[0] === '--auto-detect' ? detected : NOT_ANSWERING));
    const source = new PtpSource({ run: runner, log: (line) => lines.push(line), now: () => 0 });
    await source.poll();
    detected = fixture('auto-detect');
    await source.poll();
    detected = [fixture('auto-detect').trimEnd(), `${'Canon EOS R5'.padEnd(31)}ptpip:192.168.1.20`].join('\n');
    await source.poll();
    expect(lines.filter((line) => line.includes('is not reachable'))).toHaveLength(2);
  });
});

describe('PtpSource re-probe interval and idle sessions', () => {
  function idleCamera(reprobeMs?: number) {
    const clock = { now: 0 };
    const state = { summary: fixture('summary') as Answer };
    const { calls, runner } = recorder(networkCamera(() => state.summary));
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => clock.now, reprobeMs });
    return { clock, state, source, summaries: (): number => summariesOf(calls).length };
  }

  it('asks an idle network camera again after the interval it was given, not after 300 s', async () => {
    const { clock, source, summaries } = idleCamera(60_000);
    await source.poll();
    clock.now = 59_999;
    await source.poll();
    expect(summaries()).toBe(1);
    clock.now = 60_000;
    await source.poll();
    expect(summaries()).toBe(2);
  });

  it('asks a camera whose only session is held by an idle waiting card, and lists it unreachable when it is silent', async () => {
    const { clock, state, source, summaries } = idleCamera();
    await source.poll();
    await source.open(NET_CAMERA);
    source.sessionIdle(NET_CAMERA, true);
    clock.now = 300_000;
    state.summary = NOT_ANSWERING;
    expect(await source.poll()).toEqual([{ ...NET_CAMERA, label: ADDRESS, unreachable: true }]);
    expect(summaries()).toBe(3);
  });

  it('leaves a camera whose session a job holds alone, once the card is no longer idle', async () => {
    const { clock, source, summaries } = idleCamera();
    await source.poll();
    await source.open(NET_CAMERA);
    source.sessionIdle(NET_CAMERA, true);
    source.sessionIdle(NET_CAMERA, false);
    clock.now = 900_000;
    await source.poll();
    expect(summaries()).toBe(2);
  });

  it('forgets the idle mark when the session closes, so a later session is a held one again', async () => {
    const { clock, source, summaries } = idleCamera();
    await source.poll();
    const first = await source.open(NET_CAMERA);
    source.sessionIdle(NET_CAMERA, true);
    await first.close();
    await source.open(NET_CAMERA);
    clock.now = 900_000;
    await source.poll();
    expect(summaries()).toBe(3);
  });

  it('ignores the idle mark of a USB camera', async () => {
    const clock = { now: 0 };
    const { calls, runner } = recorder(camera());
    const source = new PtpSource({ run: runner, now: () => clock.now });
    await source.poll();
    await source.open(CAMERA);
    source.sessionIdle(CAMERA, true);
    clock.now = 3_600_000;
    await source.poll();
    expect(summariesOf(calls)).toHaveLength(2);
  });
});

describe('PtpSource busy summaries and overlapping claims', () => {
  it('holds a network camera whose summary answers busy on the busy ladder: no ask at 29.999 s, one at 30 s', async () => {
    const clock = { now: 0 };
    const { calls, runner } = recorder(networkCamera(() => BUSY));
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => clock.now });
    await source.poll();
    clock.now = 3_000;
    const [held] = await source.poll();
    expect(held).toEqual({ id: NET_UNKNOWN_ID, sourceKind: 'ptp', sourceInstance: 'ptp', port: NET_PORT, label: ADDRESS, busy: true });
    clock.now = 29_999;
    await source.poll();
    expect(summariesOf(calls)).toHaveLength(1);
    clock.now = 30_000;
    await source.poll();
    expect(summariesOf(calls)).toHaveLength(2);
  });

  it('climbs the ladder while the summary stays busy: 30 s, then 60 s', async () => {
    const clock = { now: 0 };
    const probedAt: number[] = [];
    const { runner } = recorder(
      networkCamera(() => {
        probedAt.push(clock.now);
        return BUSY;
      }),
    );
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => clock.now });
    for (const at of [0, 30_000, 89_999, 90_000]) {
      clock.now = at;
      await source.poll();
    }
    expect(probedAt).toEqual([0, 30_000, 90_000]);
  });

  it('still asks a USB camera that was busy when first seen on every poll', async () => {
    const clock = { now: 0 };
    const { calls, runner } = recorder(camera(() => BUSY));
    const source = new PtpSource({ run: runner, now: () => clock.now });
    await source.poll();
    clock.now = 3_000;
    await source.poll();
    expect(summariesOf(calls)).toHaveLength(2);
  });

  it('offers the camera when it answers free after the wait', async () => {
    const clock = { now: 0 };
    let summary: Answer = BUSY;
    const { runner } = recorder(networkCamera(() => summary));
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => clock.now });
    await source.poll();
    summary = fixture('summary');
    clock.now = 30_000;
    expect(await source.poll()).toEqual([NET_CAMERA]);
  });

  it("runs one --summary at a time on a port: an open that meets a poll's probe waits for it", async () => {
    let inFlight = 0;
    let most = 0;
    const { runner } = recorder(async (args) => {
      if (args[0] === '--auto-detect') return fixture('auto-detect-empty');
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return fixture('summary');
    });
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => 0 });
    await Promise.all([source.poll(), source.open(NET_CAMERA), source.open(NET_CAMERA)]);
    expect(most).toBe(1);
  });

  it('keeps going after a --summary that failed: the next one on the port still runs', async () => {
    let summary: Answer = NOT_ANSWERING;
    const { runner } = recorder(networkCamera(() => summary));
    const source = new PtpSource({ run: runner, log: quiet, networkCameras: [ADDRESS], now: () => 0 });
    await source.open(NET_CAMERA).catch(() => undefined);
    summary = fixture('summary');
    const session = await source.open(NET_CAMERA);
    expect(session.volumeId).toBe(NET_CAMERA.id);
  });
});

describe('the camera source type\'s network_cameras', () => {
  const type = builtinSourceTypes().find((t) => t.typeId === 'ptp')!;
  const accepts = (value: string): boolean => type.config.safeParse({ network_cameras: value }).success;

  it('defaults to no network camera and a 300 s re-probe, so a stored {} stays valid', () => {
    expect(type.config.parse({})).toEqual({ network_cameras: [], reprobe_s: 300 });
  });

  it('keeps a stored comma- or line-separated string parsing, as the list of its addresses', () => {
    expect((type.config.parse({ network_cameras: '192.168.1.5, EOS.local\n\n 192.168.1.5' }) as { network_cameras: string[] }).network_cameras).toEqual(['192.168.1.5', 'EOS.local']);
  });

  it("takes the addresses as a list of strings, the Settings form's one-per-line control", () => {
    expect((type.config.parse({ network_cameras: ['192.168.1.5', ' eos.local '] }) as { network_cameras: string[] }).network_cameras).toEqual(['192.168.1.5', 'eos.local']);
  });

  it('refuses a list with a wrong entry, and names it', () => {
    const result = type.config.safeParse({ network_cameras: ['192.168.1.5', 'nope!'] });
    expect(result.error?.issues[0]?.message).toBe('"nope!" is not an address: use host or host:port, one per line or separated by commas');
  });

  it('is drawn by the Settings form as a list of strings, not as text', () => {
    const schema = z.toJSONSchema(type.config, { io: 'input' }) as { properties: Record<string, { type?: string; items?: { type?: string } }> };
    expect([schema.properties.network_cameras?.type, schema.properties.network_cameras?.items?.type]).toEqual(['array', 'string']);
  });

  it.each([
    ['nothing', ''],
    ['an IPv4 address', '192.168.1.5'],
    ['an address and a port', '192.168.1.5:15740'],
    ['a host name', 'eos-r5.local'],
    ['a bracketed IPv6 address with a port', '[fe80::1]:15740'],
    ['several separated by commas and spaces', '192.168.1.5, 192.168.1.6'],
    ['several on separate lines, with a blank one and a trailing comma', '192.168.1.5\n\n eos.local ,'],
  ])('accepts %s', (_what, value) => {
    expect(accepts(value)).toBe(true);
  });

  it.each([
    ['two addresses with only a space between', '192.168.1.5 192.168.1.6'],
    ['a URL', 'http://192.168.1.5'],
    ['the gphoto2 port itself', 'ptpip:192.168.1.5'],
    ['a flag', '-D'],
    ['a port above 65535', '192.168.1.5:70000'],
    ['port 0', '192.168.1.5:0'],
    ['a bare IPv6 address', 'fe80::1'],
    ['a host with a slash', '192.168.1.5/x'],
  ])('refuses %s', (_what, value) => {
    expect(accepts(value)).toBe(false);
  });

  it('says which entry is wrong', () => {
    const result = type.config.safeParse({ network_cameras: '192.168.1.5, nope!' });
    expect(result.error?.issues[0]?.message).toBe('"nope!" is not an address: use host or host:port, one per line or separated by commas');
  });

  it('describes the field in the JSON schema the Settings form is drawn from', () => {
    const schema = z.toJSONSchema(type.config, { io: 'input' }) as { properties: Record<string, { title?: string; description?: string }> };
    expect(schema.properties.network_cameras?.title).toBe('Network cameras');
  });

  it('parses the stored text into addresses: trimmed, blanks dropped, a repeat (any case) kept once', () => {
    expect(parseNetworkCameras('192.168.1.5, EOS.local\n\n 192.168.1.5 ,eos.LOCAL')).toEqual(['192.168.1.5', 'EOS.local']);
  });

  it('hands a created source the parsed addresses', async () => {
    const { calls, runner } = recorder(networkCamera());
    const config = type.config.parse({ network_cameras: `${ADDRESS}\n192.168.1.6` });
    const source = type.create('ptp', config, { run: runner, log: () => {} });

    await source.poll();
    expect(summariesOf(calls).map((a) => a[1])).toEqual([NET_PORT, 'ptpip:192.168.1.6']);
  });

  it('polls the addresses a saved instance names, and a changed list at the next poll: a removed address is gone', async () => {
    const { calls, runner } = recorder(networkCamera());
    const saved = (network_cameras: string): AppSettings =>
      parseSettings({ ...defaultSettings(), sources: [{ id: 'ptp', type: 'ptp', name: 'Camera', config: { network_cameras } }] });
    let doc = saved(ADDRESS);
    const set = new SourceSet({ registry: builtinRegistry(), settings: () => doc, env: {}, run: runner, log: quiet, report: quiet });
    await set.entries()[0].source.poll();

    doc = saved('192.168.1.6');
    const devices = await set.entries()[0].source.poll();
    expect([summariesOf(calls).map((a) => a[1]), devices.map((d) => d.port)]).toEqual([[NET_PORT, 'ptpip:192.168.1.6'], ['ptpip:192.168.1.6']]);
  });

  function settingsWith(...addresses: string[]): AppSettings {
    return parseSettings({
      ...defaultSettings(),
      sources: addresses.map((network_cameras, i) => ({ id: `cam${i}`, type: 'ptp', name: `Camera ${i}`, config: { network_cameras } })),
    });
  }

  it('refuses at save time an address another camera instance also polls', () => {
    const problems = type.validate?.({ network_cameras: [ADDRESS, '192.168.1.6'], reprobe_s: 300 }, settingsWith(ADDRESS, `${ADDRESS}`));
    expect(problems).toEqual([{ path: 'network_cameras', message: `${ADDRESS} is also configured on another camera instance` }]);
  });

  it('finds no problem in addresses that are each configured once', () => {
    expect(type.validate?.({ network_cameras: [ADDRESS], reprobe_s: 300 }, settingsWith(ADDRESS, '192.168.1.6'))).toEqual([]);
  });

  it("reads another instance's stored list as well as a stored string when it looks for a shared address", () => {
    const doc = parseSettings({
      ...defaultSettings(),
      sources: [
        { id: 'a', type: 'ptp', name: 'A', config: { network_cameras: [ADDRESS] } },
        { id: 'b', type: 'ptp', name: 'B', config: { network_cameras: `${ADDRESS}
192.168.1.9` } },
      ],
    });
    const problems = type.validate?.({ network_cameras: [ADDRESS], reprobe_s: 300 }, doc);
    expect(problems).toEqual([{ path: 'network_cameras', message: `${ADDRESS} is also configured on another camera instance` }]);
  });

  it.each([
    ['below 60', 59, false],
    ['60', 60, true],
    ['3600', 3600, true],
    ['above 3600', 3601, false],
    ['not a whole number', 90.5, false],
  ])('takes a re-probe interval of %s s: %s', (_what, value, ok) => {
    expect(type.config.safeParse({ reprobe_s: value }).success).toBe(ok);
  });

  it('describes the re-probe field in the JSON schema the Settings form is drawn from', () => {
    const schema = z.toJSONSchema(type.config, { io: 'input' }) as { properties: Record<string, { title?: string; default?: number }> };
    expect([schema.properties.reprobe_s?.title, schema.properties.reprobe_s?.default]).toEqual(['Re-probe idle network cameras after (s)', 300]);
  });

  it('hands a created source the interval, so an idle camera is asked again after reprobe_s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(0);
      const { calls, runner } = recorder(networkCamera());
      const source = type.create('ptp', type.config.parse({ network_cameras: [ADDRESS], reprobe_s: 600 }), { run: runner, log: quiet });
      await source.poll();
      vi.setSystemTime(599_999);
      await source.poll();
      expect(summariesOf(calls)).toHaveLength(1);
      vi.setSystemTime(600_000);
      await source.poll();
      expect(summariesOf(calls)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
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

  it('rejects with BusyError when another program holds the camera; the next poll asks again', async () => {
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

  it('a busy listing marks the port stale and backs off: 30 s, 60 s, 120 s, then 300 s each time', async () => {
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

  it('starts the busy ladder over once the last busy listing is older than twice its top rung', async () => {
    const { clock, source, summaries, listBusy } = listingCamera(() => BUSY);
    await source.poll();
    // Four busy listings in a row climb to the 300 s rung.
    for (const wait of [30_000, 60_000, 120_000]) {
      await listBusy();
      clock.now += wait;
      await source.poll();
    }
    await listBusy();
    // Just inside twice the top rung (600 s): the streak still counts, so the next busy listing waits 300 s.
    clock.now += 600_000;
    await source.poll();
    await listBusy();
    let listedAt = clock.now;
    clock.now = listedAt + 299_999;
    expect(await source.poll()).toEqual([{ ...CAMERA, busy: true }]);
    clock.now = listedAt + 300_000;
    await source.poll();
    // One ms past twice the top rung since that listing: the camera has been quiet, so the ladder starts at 30 s again.
    clock.now = listedAt + 600_001;
    await listBusy();
    listedAt = clock.now;
    const asked = summaries();
    clock.now = listedAt + 29_999;
    expect(await source.poll()).toEqual([{ ...CAMERA, busy: true }]);
    expect(summaries()).toBe(asked);
    clock.now = listedAt + 30_000;
    expect(await source.poll()).toEqual([CAMERA]);
    expect(summaries()).toBe(asked + 1);
  });

  it('never holds a camera that answers within the back-off; a listing that works starts the back-off over at 30 s', async () => {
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

  it('asks a camera whose listing was busy at once when it is plugged in again', async () => {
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

/** The camera folder under the work dir, store included. */
const localDir = (work: string, folder: string): string => path.join(work, ...folder.split('/').filter((s) => s !== ''));
const patternOf = (work: string, folder: string): string => path.join(localDir(work, folder), '%f.%C');
const localOf = (work: string, f: PtpFile): string => path.join(localDir(work, f.folder), f.name);

/** The download call for `indices` of `folder`, in the argument order gphoto2 needs. */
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

  it('lists a file whose folder or name could leave its folder as unsafe; the scan records it a read error', async () => {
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

  it('refuses to download a crafted file whose target would leave the work dir', async () => {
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
    ['/store_00010001/2025-11-09', false],
  ])('finds a known camera root for a camera whose only media is in %s: %s', async (folder, expected) => {
    const { runner } = recorder(() => oneFileIn(folder));
    expect(await session(runner).cameraRootsPresent()).toBe(expected);
  });

  /** Sony's MTP view of its card: date folders under the store, no DCIM (the ZV-E10, 2026-11-09). */
  const SONY_MTP = [
    "There are 2 files in folder '/store_00010001/2025-11-09'.",
    '#1     DSC03093.ARW               rd     24576 KB',
    '#2     DSC03094.JPG               rd     8192 KB',
    "There is 1 file in folder '/store_00010001/2025-11-10'.",
    '#1     C0001.MP4                  rd     2048 KB',
  ].join('\n');
  /** A phone's: its camera folder, and folders whose pictures are not the camera's. */
  const PHONE = [
    "There is 1 file in folder '/store_00010001/DCIM/Camera'.",
    '#1     IMG_0001.JPG               rd     2048 KB',
    "There are 2 files in folder '/store_00010001/Download'.",
    '#1     saved.jpg                  rd     100 KB',
    '#2     meme.png                   rd     100 KB',
    "There is 1 file in folder '/store_00010001/Pictures/Screenshots'.",
    '#1     Screenshot_1.png           rd     100 KB',
  ].join('\n');
  const SCAN = { extensions: new Set(['jpg', 'png', 'arw', 'mp4']), sidecars: true, imported: new Map(), instances: ['nas'] };

  it('answers hasCameraFolders true for every camera (it is never "No camera folders"), whatever its listing holds', async () => {
    expect(await session(recorder(() => SONY_MTP).runner).hasCameraFolders()).toBe(true);
    expect(await session(recorder(() => PHONE).runner).hasCameraFolders()).toBe(true);
    expect(await session(recorder(() => oneFileIn('/store_00010001/MISC')).runner).hasCameraFolders()).toBe(true);
    expect(await session(recorder(() => '').runner).hasCameraFolders()).toBe(true);
  });

  it("reads a camera whose store holds no known camera root whole: the date folders' files are all taken (Sony over MTP)", async () => {
    const s = session(recorder(() => SONY_MTP).runner);
    expect(await s.cameraRootsPresent()).toBe(false);
    // The importer runs the scan with the rule off for it.
    const scanned = await scanVolume(s, { ...SCAN, requireDcim: false, wholeTree: true });
    expect(scanned.map((f) => [f.relpath, f.classification.status])).toEqual([
      ['2025-11-09/DSC03093.ARW', 'pending'],
      ['2025-11-09/DSC03094.JPG', 'pending'],
      ['2025-11-10/C0001.MP4', 'pending'],
    ]);
  });

  it('keeps the rule for a phone whose store holds DCIM: DCIM only, never Download or Screenshots', async () => {
    const s = session(recorder(() => PHONE).runner);
    expect(await s.cameraRootsPresent()).toBe(true);
    const scanned = await scanVolume(s, { ...SCAN, requireDcim: true });
    expect(scanned.map((f) => [f.relpath, f.classification.status])).toEqual([['DCIM/Camera/IMG_0001.JPG', 'pending']]);
  });

  /** A phone whose camera folder exists but is empty (gphoto2 still prints its header); its pictures are in Download and Pictures. */
  const PHONE_EMPTY_DCIM = [
    "There is no file in folder '/'.",
    "There is no file in folder '/store_00010001'.",
    "There is no file in folder '/store_00010001/DCIM'.",
    "There are 2 files in folder '/store_00010001/Download'.",
    '#1     saved.jpg                  rd     100 KB',
    '#2     meme.png                   rd     100 KB',
  ].join('\n');

  it('decides the camera roots from the folders the listing names: an empty DCIM still marks the device and the rule applies', async () => {
    const s = session(recorder(() => PHONE_EMPTY_DCIM).runner);
    expect(await s.cameraRootsPresent()).toBe(true);
    const scanned = await scanVolume(s, { ...SCAN, requireDcim: true });
    expect(scanned.filter((f) => f.classification.status === 'pending')).toEqual([]);
  });

  it.each([
    ["There is no file in folder '/store_00010001/DCIM/100MSDCF'.", true],
    ["There is no file in folder '/store_00010001/PRIVATE/M4ROOT'.", true],
    ["There is no file in folder '/store_00010001/PRIVATE'.", false],
    ["There is no file in folder '/store_00010001/2025-11-09'.", false],
    ["There is no file in folder '/store_00010001'.", false],
  ])('names a root by an empty folder header %s: %s', async (header, expected) => {
    expect(await session(recorder(() => header).runner).cameraRootsPresent()).toBe(expected);
  });

  it("answers the importer's roots question from the gate's listing within a minute, and takes a new one after it", async () => {
    let clock = 0;
    const { calls, runner } = recorder(() => SONY_MTP);
    const s = new PtpSession({ volumeId: SERIAL_ID, port: PORT, run: runner, now: () => clock });

    expect(await s.hasCameraFolders()).toBe(true);
    clock += 30_000;
    expect(await s.cameraRootsPresent()).toBe(false);
    expect(calls).toHaveLength(1);
    // The scan still takes that one listing, once.
    expect((await collect(s.list())).map((f) => f.relpath)).toHaveLength(3);
    expect(calls).toHaveLength(1);
    clock += 60_001;
    expect(await s.cameraRootsPresent()).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it('scans the media under /store_00010001/PRIVATE/M4ROOT/CLIP by its relpath without the store', async () => {
    const listing = oneFileIn('/store_00010001/PRIVATE/M4ROOT/CLIP');
    const scanned = await scanVolume(session(recorder(() => listing).runner), { requireDcim: true, extensions: new Set(['mp4']), sidecars: true, imported: new Map(), instances: ['nas'] });
    expect(scanned.map((f) => f.relpath)).toEqual(['PRIVATE/M4ROOT/CLIP/C0001.MP4']);
  });

  it("downloads each folder's files in calls of at most batchSize, in argument order", async () => {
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

  it("keeps two stores' files with one relpath apart, and batches each folder however they interleave", async () => {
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

  it('runs every gphoto2 call with LC_ALL=C, and a download in the work dir with at least ten minutes', async () => {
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

  it('gives a lone file too big for ten minutes at 2 MiB/s that long: 1300 MiB 650 s, 1200 MiB 600 s', async () => {
    const timeoutFor = async (bytes: number): Promise<number | undefined> => {
      const clip = sized([bytes], 'MOV');
      const { calls, runner } = recorder(downloader(clip));
      await collect(session(runner).materializeMany(clip, work));
      return calls.find((c) => c.args.includes('--get-file'))?.opts?.timeoutMs;
    };

    expect(await timeoutFor(1300 * MiB)).toBe(650_000);
    expect(await timeoutFor(1200 * MiB)).toBe(600_000);
  });

  const NOT_BUSY_STDERR = "\n*** Error ***\nUnknown model\n*** Error (-105: 'Unknown model') ***\n\nFor debugging messages, please use the --debug option.\n";

  it('returns the files of a failed call that landed, and an error for the others, when the failure is not a busy camera', async () => {
    const { runner } = recorder(downloader(LISTED, { landed: 1, stderr: NOT_BUSY_STDERR }));
    const results = await collect(session(runner).materializeMany(LISTED.slice(0, 3), work));

    expect(results).toEqual([
      { file: LISTED[0], path: localOf(work, LISTED[0]) },
      { file: LISTED[1], error: "Download failed: Error (-105: 'Unknown model')" },
      { file: LISTED[2], error: "Download failed: Error (-105: 'Unknown model')" },
    ]);
  });

  describe('a camera that answers busy in the middle of a download', () => {
    const BUSY_110 = "\n*** Error (-110: 'I/O in progress') ***\n\nFor debugging messages, please use the --debug option.\n";
    const BUSY_7 = "\n*** Error ***\nPTP I/O Error\n*** Error (-7: 'PTP I/O Error') ***\n\nFor debugging messages, please use the --debug option.\n";
    const transportOf = (runner: Runner): Gphoto2Transport => new Gphoto2Transport({ run: runner });
    const cameraFiles = (n: number): CameraFile[] => LISTED.slice(0, n).map((f) => ({ ...f, handle: String(f.index) }));

    /** What the transport yielded, and what it threw after that. */
    async function drain(transport: Gphoto2Transport, files: CameraFile[]): Promise<{ yielded: Materialized[]; thrown: unknown }> {
      const yielded: Materialized[] = [];
      try {
        for await (const result of transport.fetch(transport.portOf(PORT), files, work)) yielded.push(result);
      } catch (e) {
        return { yielded, thrown: e };
      }
      return { yielded, thrown: undefined };
    }

    it.each([
      ["-110 'I/O in progress'", BUSY_110],
      ["-7 'PTP I/O Error'", BUSY_7],
    ])('yields the files that landed, then throws BusyError (%s)', async (_name, stderr) => {
      const { runner } = recorder(downloader(LISTED, { landed: 2, stderr }));
      const files = cameraFiles(4);

      const { yielded, thrown } = await drain(transportOf(runner), files);

      expect(yielded).toEqual([
        { file: files[0], path: localOf(work, LISTED[0]) },
        { file: files[1], path: localOf(work, LISTED[1]) },
      ]);
      expect(thrown).toBeInstanceOf(BusyError);
      expect((thrown as BusyError).message).toBe(stderr.includes('-110') ? "Error (-110: 'I/O in progress')" : "Error (-7: 'PTP I/O Error')");
    });

    it('is still no busy answer when gphoto2 fails another way: the files come back one by one, none thrown', async () => {
      const { runner } = recorder(downloader(LISTED, { landed: 1, stderr: NOT_BUSY_STDERR }));
      const files = cameraFiles(2);

      const { yielded, thrown } = await drain(transportOf(runner), files);

      expect(thrown).toBeUndefined();
      expect(yielded).toEqual([
        { file: files[0], path: localOf(work, LISTED[0]) },
        { file: files[1], error: "Download failed: Error (-105: 'Unknown model')" },
      ]);
    });

    /** A session whose pauses are recorded, not slept, on a clock they move. */
    function waitingSession(runner: Runner) {
      const clock = { now: 0 };
      const waits: number[] = [];
      const lines: string[] = [];
      const s = new PtpSession({
        volumeId: SERIAL_ID,
        port: PORT,
        run: runner,
        now: () => clock.now,
        log: (line) => lines.push(line),
        wait: (ms) => {
          waits.push(ms);
          clock.now += ms;
          return Promise.resolve();
        },
      });
      return { s, waits, lines };
    }

    it('waits 1 s after a -7 and fetches the files left, which land: no file fails (the case that used to fail each file at once)', async () => {
      let first = true;
      const { calls, runner } = recorder((args) => {
        const answer = first ? downloader(LISTED, { landed: 1, stderr: BUSY_7 }) : downloader(LISTED);
        first = false;
        return answer(args);
      });
      const { s, waits, lines } = waitingSession(runner);

      const results = await collect(s.materializeMany(LISTED.slice(0, 3), work));

      expect(results).toEqual(LISTED.slice(0, 3).map((f) => ({ file: f, path: localOf(work, f) })));
      expect(waits).toEqual([1000]);
      expect(calls.map((c) => c.args.filter((a, i) => c.args[i - 1] === '--get-file'))).toEqual([['1', '2', '3'], ['2', '3']]);
      expect(lines).toEqual([`camera ${SERIAL_ID}: busy while downloading; trying the 2 files left again in 1 s`]);
    });

    it('fails the files that never land, after 2 minutes, with gphoto2\'s own words', async () => {
      const { calls, runner } = recorder(downloader(LISTED, { landed: 0, stderr: BUSY_110 }));
      const { s, waits, lines } = waitingSession(runner);

      const results = await collect(s.materializeMany(LISTED.slice(0, 2), work));

      const reason = "Download failed: the camera stayed busy for 2 minutes: Error (-110: 'I/O in progress')";
      expect(results).toEqual(LISTED.slice(0, 2).map((f) => ({ file: f, error: reason })));
      expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
      expect(calls).toHaveLength(9);
      expect(lines.at(-1)).toBe(`camera ${SERIAL_ID}: still busy after 2 minutes; 2 files not downloaded`);
    });
  });

  it('reports a file the call did not write, even when gphoto2 exits 0', async () => {
    const { runner } = recorder(() => '');
    const results = await collect(session(runner).materializeMany(LISTED.slice(0, 1), work));
    expect(results).toEqual([{ file: LISTED[0], error: 'gphoto2 did not download this file' }]);
  });

  it('starts no further call once the consumer stops, as a cancel does', async () => {
    const { calls, runner } = recorder(downloader(LISTED));
    for await (const r of session(runner, 1).materializeMany(LISTED, work)) {
      expect(r).toMatchObject({ file: LISTED[0] });
      break;
    }
    expect(calls).toHaveLength(1);
  });

  describe("the job's cancel", () => {
    /** A gphoto2 that runs until its signal aborts, then fails as the real runner does for an aborted command. */
    const hangs = (): ReturnType<typeof recorder> =>
      recorder(
        (args, opts) =>
          new Promise<Answer>((_resolve, reject) => {
            const abort = (): void => reject(new SysError('gphoto2', args, null, '', `gphoto2 ${args.join(' ')} aborted`, 'aborted'));
            if (opts?.signal?.aborted) abort();
            else opts?.signal?.addEventListener('abort', abort, { once: true });
          }),
      );

    it('hands the signal to the running download, which a cancel ends: its files come back as errors, with no wait for the batch', async () => {
      const { calls, runner } = hangs();
      const cancel = new AbortController();

      const running = collect(session(runner).materializeMany(LISTED.slice(0, 2), work, cancel.signal));
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0].opts?.signal).toBe(cancel.signal);
      cancel.abort();
      const results = await running;

      expect(results.map((r) => ('error' in r ? r.error : r.path))).toEqual(['Download failed: Cancelled', 'Download failed: Cancelled']);
      expect(calls).toHaveLength(1);
    });

    it('starts no further batch once it is cancelled, whatever the consumer does', async () => {
      const cancel = new AbortController();
      const { calls, runner } = recorder(async (args) => {
        const answer = await downloader(LISTED)(args);
        cancel.abort();
        return answer;
      });

      const results = await collect(session(runner, 1).materializeMany(LISTED, work, cancel.signal));

      expect(calls).toHaveLength(1);
      expect(results).toEqual([{ file: LISTED[0], path: localOf(work, LISTED[0]) }]);
    });

    it('starts nothing for a signal that is already aborted', async () => {
      const { calls, runner } = recorder(downloader(LISTED));
      const cancel = new AbortController();
      cancel.abort();

      const results = await collect(session(runner).materializeMany(LISTED, work, cancel.signal));

      expect(calls).toEqual([]);
      expect(results).toEqual([]);
    });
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

/** The files a recorded run fetched from the camera: `<folder>#<index>` per `--get-file`, the store in the folder. */
function fetchedFiles(calls: string[][]): string[] {
  return calls
    .filter((call) => call.includes('--get-file'))
    .flatMap((call) => call.flatMap((a, i) => (call[i - 1] === '--get-file' ? [`${call[call.indexOf('--folder') + 1]}#${a}`] : [])));
}

/** A folder exporter at `root`; auto-import off, so jobs here are started by hand. */
function configure(worker: TestWorker, root: string, sources?: unknown[]): void {
  const doc = {
    version: 1,
    general: { auto_import: false },
    exporters: [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root } }],
    notifiers: [],
    ...(sources === undefined ? {} : { sources }),
  };
  worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
  worker.settings.reload();
}

/** The stored sources of a worker with one camera instance that polls `ADDRESS`. */
const NETWORK_SOURCES = [{ id: 'ptp', type: 'ptp', name: 'Camera', config: { network_cameras: ADDRESS } }];

/** A worker whose stored settings hold `NETWORK_SOURCES` and no fake cards; auto-import off unless asked, the camera polled whatever is on PATH. */
async function startWithAddress(autoImport = false): Promise<TestWorker> {
  return startWorker({
    env: { AIM_FAKE_DEVICES: undefined, AIM_PTP: '1' },
    prepare: (fakeDir) => {
      const configDir = path.dirname(fakeDir);
      const seed = openDb(path.join(configDir, 'aim.db'));
      migrateDb(seed);
      // An auto-import needs its exporter from the start; the folder is under the config dir.
      const exporters = autoImport ? [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root: path.join(configDir, 'nas') } }] : [];
      const doc = { version: 1, general: { auto_import: autoImport }, exporters, sources: NETWORK_SOURCES };
      seed.insert(settings).values({ key: 'app', value: JSON.stringify(doc) }).run();
      seed.sqlite.close();
      return Promise.resolve();
    },
  });
}

async function importCard(worker: TestWorker, volumeId: string): Promise<JobRow> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
}

/** Imports a camera whose files were all imported before: it is checked, its row says that nothing is new, and no job is left. */
async function expectNothingNew(worker: TestWorker, volumeId: string): Promise<void> {
  const id = await worker.queue.enqueue(volumeId, 'manual', {});
  await worker.queue.drain();
  expect(worker.db.select().from(jobs).where(eq(jobs.id, id)).get()).toBeUndefined();
  expect((await worker.state()).devices.find((d) => d.id === volumeId)).toMatchObject({ state: 'done', newFiles: 0, message: NOTHING_NEW_MESSAGE });
}

/** Every file under `root` by its name. */
async function filesByName(root: string): Promise<Map<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return new Map(entries.filter((e) => e.isFile()).map((e) => [e.name, path.join(e.parentPath, e.name)]));
}

describe.skipIf(process.platform === 'win32')('the fake gphoto2 on PATH (POSIX only: the fake is a sh script and gphoto2 is the Linux transport; Windows cameras come with their own transport)', () => {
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

  it('is plugged, unplugged and made busy at run time by its state file (GPHOTO2_STATE_FILE, the e2e stack camera)', async () => {
    const cameraDir = path.join(tmp, 'switched-camera');
    const state = path.join(cameraDir, '.state');
    await mkdir(cameraDir, { recursive: true });
    const restore = setEnv({ GPHOTO2_FIXTURE_DIR: cameraDir, GPHOTO2_STATE_FILE: state });
    try {
      const source = new PtpSource({ run });
      // No store folder: the camera is not listed, and a session on its port finds none.
      expect(await source.poll()).toEqual([]);
      await expect(run('gphoto2', ['--port', PORT, '--summary'], { allowNonZero: true })).resolves.toMatchObject({ code: 1 });

      await mkdir(path.join(cameraDir, 'store_00010001', 'DCIM', '100NIKON'), { recursive: true });
      expect(await source.poll()).toEqual([CAMERA]);

      // The file's keys are data: BUSY and the maker/model/serial/port change the answer, nothing is evaluated.
      await writeFile(state, 'BUSY=1\n');
      await expect(source.open(CAMERA)).rejects.toBeInstanceOf(BusyError);
      await writeFile(state, 'MAKER=Google\nMODEL=Pixel 8\nLISTED=USB PTP Class Camera\nSERIAL=$(touch pwned)\n');
      // --auto-detect lists the generic row; only --summary names the phone.
      expect((await run('gphoto2', ['--auto-detect'])).stdout).toContain('USB PTP Class Camera');
      const summary = await run('gphoto2', ['--summary'], { allowNonZero: true });
      expect(summary.stdout).toContain('Manufacturer: Google\nModel: Pixel 8\n');
      expect(summary.stdout).toContain('Serial Number: $(touch pwned)\n');
      expect(existsSync(path.join(process.cwd(), 'pwned'))).toBe(false);
      // Every run but the poll's --auto-detect is logged beside the state, for a spec that must wait for a probe.
      const logged = (await readFile(path.join(cameraDir, '.calls'), 'utf8')).split('\n');
      expect(logged.filter((line) => line.includes('--summary')).length).toBeGreaterThan(0);
      expect(logged.filter((line) => line.includes('--auto-detect'))).toEqual([]);

      await rm(path.join(cameraDir, 'store_00010001'), { recursive: true });
      expect(await source.poll()).toEqual([]);
    } finally {
      restore();
    }
  });

  it.each(['1.2.3', 'abc', '.5', '1.', '1e2', '1;touch pwned'])('refuses a download DELAY of %s in its state file instead of sleeping', async (delay) => {
    const cameraDir = path.join(tmp, 'delayed-camera');
    await mkdir(path.join(cameraDir, 'store_00010001', 'DCIM', '100NIKON'), { recursive: true });
    await writeFile(path.join(cameraDir, '.state'), `DELAY=${delay}\n`);
    const restore = setEnv({ GPHOTO2_FIXTURE_DIR: cameraDir, GPHOTO2_STATE_FILE: path.join(cameraDir, '.state') });
    try {
      const res = await run('gphoto2', ['--port', PORT, '--folder', '/', '--filename', '%f.%C', '--get-file', '1'], { allowNonZero: true });
      expect([res.code, res.stderr.trim()]).toEqual([1, `*** fake gphoto2: DELAY is seconds: ${delay} ***`]);
      expect(existsSync(path.join(process.cwd(), 'pwned'))).toBe(false);
    } finally {
      restore();
    }
  });

  it('imports through the worker with AIM_PTP=1: downloading, success, then nothing new', async () => {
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

      const fetched = phases.length;
      await expectNothingNew(worker, SERIAL_ID);
      // The second import fetched nothing.
      expect(phases).toHaveLength(fetched);
      expect(calls.flat().filter(isForbidden)).toEqual([]);
    } finally {
      await worker?.stop();
      setRunner(null);
      restore();
    }
  }, 60_000);

  it('lands every file of an import whose camera answers busy after two files, once it has been waited for (GPHOTO2_BUSY_GET_ONCE)', async () => {
    const cameraDir = path.join(tmp, 'busy-once-camera');
    await copyCard(fixtureCard('basic'), path.join(cameraDir, 'store_00010001'));
    const restore = setEnv({ GPHOTO2_FIXTURE_DIR: cameraDir, GPHOTO2_STATE_FILE: path.join(cameraDir, '.state'), GPHOTO2_BUSY_GET_ONCE: '2' });
    const calls: string[][] = [];
    setRunner(recordRealRuns(calls));
    const worker = await startWorker({ env: { AIM_PTP: '1' } });
    try {
      await worker.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'), 15_000);
      const nas = path.join(worker.configDir, 'nas');
      configure(worker, nas);

      const job = await importCard(worker, SERIAL_ID);

      expect(job).toMatchObject({ status: 'success', files_done: 5, files_failed: 0 });
      // The first call was cut short after two files; the camera was asked again for the three left, and only those.
      const downloads = calls.filter((call) => call.includes('--get-file')).map((call) => call.filter((a, i) => call[i - 1] === '--get-file'));
      expect(downloads).toHaveLength(2);
      expect(downloads[0]).toHaveLength(5);
      expect(downloads[1]).toEqual(downloads[0].slice(2));
      const copies = await filesByName(nas);
      const card = path.join(fixtureCard('basic'), 'DCIM', '100MSDCF');
      for (const name of ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', 'MOV00004.MP4']) {
        expect(await readFile(copies.get(name) ?? '')).toEqual(await readFile(path.join(card, name)));
      }
    } finally {
      await worker.stop();
      setRunner(null);
      restore();
    }
  }, 60_000);

  it('imports both slots of a camera whose stores hold one relpath, each with its own bytes', async () => {
    const cameraDir = path.join(tmp, 'dual-camera');
    const slot = (store: string): string => path.join(cameraDir, store, 'DCIM', '100NIKON', 'DSC_0001.JPG');
    await mkdir(path.dirname(slot('store_00010001')), { recursive: true });
    await mkdir(path.dirname(slot('store_00020001')), { recursive: true });
    await writeTinyJpeg(slot('store_00010001'), { DateTimeOriginal: '2026:10:23 10:00:00', Model: 'Slot one' });
    await writeTinyJpeg(slot('store_00020001'), { DateTimeOriginal: '2026:10:23 10:00:00', Model: 'Slot two, other bytes' });
    const restore = setEnv({ GPHOTO2_FIXTURE_DIR: cameraDir });
    const calls: string[][] = [];
    setRunner(recordRealRuns(calls));
    const worker = await startWorker({ env: { AIM_PTP: '1' } });
    try {
      await worker.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'), 15_000);
      const nas = path.join(worker.configDir, 'nas');
      configure(worker, nas);

      const job = await importCard(worker, SERIAL_ID);
      expect(job).toMatchObject({ status: 'success', files_done: 2 });
      // Each slot's file is fetched from the camera exactly once: by store folder and index, one fetch apiece.
      const fetched = fetchedFiles(calls);
      expect(fetched.map((f) => /store_0001|store_0002/.exec(f)?.[0]).sort()).toEqual(['store_0001', 'store_0002']);
      expect(new Set(fetched).size).toBe(2);
      const copies = await filesByName(nas);
      expect(new Set(copies.keys())).toEqual(new Set(['DSC_0001.JPG', 'DSC_0001_1.JPG']));
      const landed = await Promise.all([...copies.values()].map((p) => readFile(p, 'base64')));
      const originals = await Promise.all(['store_00010001', 'store_00020001'].map((s) => readFile(slot(s), 'base64')));
      expect(originals[0]).not.toBe(originals[1]);
      expect(new Set(landed)).toEqual(new Set(originals));
    } finally {
      await worker.stop();
      setRunner(null);
      restore();
    }
  }, 60_000);

  it('imports one of a backup-mode pair with identical bytes and skips the other slot as a duplicate, indexing their one key once', async () => {
    const cameraDir = path.join(tmp, 'mirrored-camera');
    const slot = (store: string): string => path.join(cameraDir, store, 'DCIM', '100NIKON', 'DSC_0001.JPG');
    await mkdir(path.dirname(slot('store_00010001')), { recursive: true });
    await mkdir(path.dirname(slot('store_00020001')), { recursive: true });
    await writeTinyJpeg(slot('store_00010001'), { DateTimeOriginal: '2026:10:23 10:00:00' });
    await copyFile(slot('store_00010001'), slot('store_00020001'));
    const restore = setEnv({ GPHOTO2_FIXTURE_DIR: cameraDir });
    const calls: string[][] = [];
    setRunner(recordRealRuns(calls));
    const worker = await startWorker({ env: { AIM_PTP: '1' } });
    try {
      await worker.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'), 15_000);
      const nas = path.join(worker.configDir, 'nas');
      configure(worker, nas);

      // Identical content inside the job is one shot: the first slot's file lands, the second is a duplicate, never a `_1` copy.
      const job = await importCard(worker, SERIAL_ID);
      expect(job).toMatchObject({ status: 'success', files_done: 1, files_skipped: 1 });
      // Each slot's file came off the camera once: the duplicate check hashed the work dir's copies, it did not fetch them again.
      const fetched = fetchedFiles(calls);
      expect(fetched.map((f) => /store_0001|store_0002/.exec(f)?.[0]).sort()).toEqual(['store_0001', 'store_0002']);
      expect(new Set(fetched).size).toBe(2);
      const rows = worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, job.id)).all();
      expect(rows.map((r) => [r.status, r.reason, r.error]).sort()).toEqual([
        ['imported', null, null],
        ['skipped', 'duplicate', 'DCIM/100NIKON/DSC_0001.JPG'],
      ]);
      const copies = await filesByName(nas);
      expect([...copies.keys()]).toEqual(['DSC_0001.JPG']);
      const original = await readFile(slot('store_00010001'), 'base64');
      expect(await readFile([...copies.values()][0]!, 'base64')).toBe(original);
      // The store is not in the key (relpath, KB × 1024, mtime 0): the pair leaves one index row…
      const indexed = worker.db.select().from(importedFiles).where(eq(importedFiles.volume_id, SERIAL_ID)).all();
      expect(indexed.map((r) => r.relpath)).toEqual(['DCIM/100NIKON/DSC_0001.JPG']);
      // …which skips both on the next import.
      await expectNothingNew(worker, SERIAL_ID);
      // The second import fetched nothing.
      expect(fetchedFiles(calls)).toHaveLength(2);
    } finally {
      await worker.stop();
      setRunner(null);
      restore();
    }
  }, 60_000);

  it('shows a busy camera as error / Camera busy or locked, then admits it once it is free', async () => {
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

  it('holds a camera whose listing is busy through the back-off, and asks it at once when re-plugged', async () => {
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

  describe('as a network camera at GPHOTO2_PORT=ptpip:<address>', () => {
    let restoreNetwork: () => void;

    beforeAll(() => {
      restoreNetwork = setEnv({ GPHOTO2_PORT: NET_PORT, GPHOTO2_AUTODETECT: '0', GPHOTO2_BUSY: undefined, GPHOTO2_BUSY_LIST: undefined });
    });

    afterAll(() => {
      restoreNetwork();
    });

    it('lists no row for it in --auto-detect, as the real one never finds a PTP/IP camera', async () => {
      const { stdout } = await run('gphoto2', ['--auto-detect']);
      expect(parseAutoDetect(stdout)).toEqual([]);
    });

    it('answers --summary on its address only', async () => {
      const answered = await new PtpSource({ run, log: quiet, networkCameras: [ADDRESS, '192.168.1.6'] }).poll();
      expect(answered.map((d) => [d.port, d.unreachable])).toEqual([
        [NET_PORT, undefined],
        ['ptpip:192.168.1.6', true],
      ]);
    });

    it("imports the network camera's files through the worker, found by its stored address", async () => {
      const dest = path.join(tmp, 'network-dest');
      const w = await startWithAddress();
      try {
        await w.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'), 15_000);
        configure(w, dest, NETWORK_SOURCES);
        const job = await importCard(w, SERIAL_ID);
        expect([job.status, job.files_done, [...(await filesByName(dest)).keys()].sort((a, b) => a.localeCompare(b))]).toEqual([
          'success',
          2,
          ['DSC_0001.JPG', 'DSC_0002.JPG'],
        ]);
      } finally {
        await w.stop();
      }
    }, 60_000);

    it('shows an address nothing answers on as error / Camera not reachable', async () => {
      process.env.GPHOTO2_PORT = 'ptpip:192.168.1.99';
      const w = await startWithAddress();
      try {
        const held = await w.waitFor((s) => s.devices.some((d) => d.state === 'error'), 15_000);
        expect(held.devices).toEqual([expect.objectContaining({ state: 'error', message: 'Camera not reachable', label: ADDRESS })]);
      } finally {
        await w.stop();
        process.env.GPHOTO2_PORT = NET_PORT;
      }
    }, 60_000);
  });
});

/**
 * The worker's importer with a camera answering in-process, on any platform. `busy` makes every
 * claim (`--summary`) and listing answer as a camera another program holds, `listBusy` only the
 * listing; `onDownload` runs as each `--get-file` call begins, which `downloads` records.
 */
describe('the importer and a PTP camera', () => {
  let worker: TestWorker | undefined;

  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
    setRunner(null);
  });

  /** `answer` is gphoto2 apart from downloads, busy and listing-busy; default a USB camera, `networkCamera()` a PTP/IP one. */
  function inProcessCamera(answer: (args: string[]) => Answer = camera()) {
    const cam = { busy: false, listBusy: false, summaries: 0, downloads: [] as string[][], onDownload: (): void => {} };
    const download = downloader(LISTED);
    const { runner } = recorder(async (args) => {
      if (args.includes('--summary')) cam.summaries++;
      if (args.includes('--get-file')) {
        cam.downloads.push(args);
        cam.onDownload();
        return download(args);
      }
      if (cam.busy && (args.includes('--summary') || args.includes('--list-files'))) return BUSY;
      if (cam.listBusy && args.includes('--list-files')) return BUSY;
      return answer(args);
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

  it('asks for no further batch once the job is cancelled: the second folder is never downloaded', async () => {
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

  it('fails the job of a camera another program claimed, and imports again once a poll finds it free', async () => {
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
    // Every listed file was imported before: the camera is checked, nothing is new, and no job is left.
    await expectNothingNew(w, SERIAL_ID);
  }, 60_000);

  it('holds a camera whose listing stays busy: over three polls one error frame, and no further card.detected or job', async () => {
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

/** The worker's importer with a PTP/IP camera answering in-process, by the address its stored settings name. */
describe('the importer and a network camera', () => {
  let worker: TestWorker | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await worker?.stop();
    worker = undefined;
    setRunner(null);
  });

  /** A camera on the network that answers `--summary` while `reachable`, and the calls it got. */
  function networkCameraInProcess() {
    const cam = { reachable: true, summaries: 0, downloads: [] as string[][] };
    const download = downloader(LISTED);
    const { runner } = recorder(async (args) => {
      if (args.includes('--get-file')) {
        cam.downloads.push(args);
        return download(args);
      }
      if (args.includes('--summary')) cam.summaries++;
      return networkCamera(() => (cam.reachable ? fixture('summary') : NOT_ANSWERING))(args);
    });
    setRunner(runner);
    return cam;
  }

  async function start(autoImport = false): Promise<TestWorker> {
    worker = await startWithAddress(autoImport);
    return worker;
  }

  it("imports the network camera's files, every download on its ptpip: port", async () => {
    const cam = networkCameraInProcess();
    const w = await start();
    await w.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.state === 'waiting'), 15_000);
    configure(w, path.join(w.configDir, 'nas'), NETWORK_SOURCES);

    const job = await importCard(w, SERIAL_ID);

    expect(job).toMatchObject({ status: 'success', files_done: LISTED.length });
    expect(cam.downloads.map((args) => args[args.indexOf('--port') + 1])).toEqual(cam.downloads.map(() => NET_PORT));
  }, 60_000);

  it('shows an address that does not answer as error / Camera not reachable, named by the address', async () => {
    networkCameraInProcess().reachable = false;
    const w = await start();
    const held = await w.waitFor((s) => s.devices.some((d) => d.state === 'error'), 15_000);
    expect(held.devices).toEqual([
      expect.objectContaining({ id: NET_UNKNOWN_ID, state: 'error', message: 'Camera not reachable', label: ADDRESS }),
    ]);
  }, 60_000);

  it('probes it once over three polls, and writes no volume row, job or notification for it', async () => {
    const cam = networkCameraInProcess();
    cam.reachable = false;
    const w = await start();
    await w.waitFor((s) => s.devices.some((d) => d.state === 'error'), 15_000);
    await w.devices.pollNow();
    await w.devices.pollNow();
    await w.devices.pollNow();
    await w.notify.drain();

    expect([cam.summaries, w.db.select().from(volumes).all(), w.db.select().from(jobs).all(), w.db.select().from(notifications).all()]).toEqual([
      1,
      [],
      [],
      [],
    ]);
  }, 60_000);
  it('imports again when an idle camera goes silent at its slow re-probe and then answers, as a re-plugged USB camera does', async () => {
    // Only the wall clock is faked: the source's clock is Date.now, the worker's timers stay real.
    vi.useFakeTimers({ toFake: ['Date'] });
    const cam = networkCameraInProcess();
    const w = await start(true);
    await w.finishedJob(SERIAL_ID);
    cam.reachable = false;
    vi.setSystemTime(Date.now() + 300_000);
    await w.devices.pollNow();
    await w.waitFor((s) => s.devices.some((d) => d.state === 'error' && d.message === 'Camera not reachable'), 15_000);

    cam.reachable = true;
    vi.setSystemTime(Date.now() + 30_000);
    await w.devices.pollNow();

    // The camera answers again, is checked at once and has nothing new: its row says so, and the check leaves no job.
    await w.waitFor((s) => s.devices.some((d) => d.id === SERIAL_ID && d.message === NOTHING_NEW_MESSAGE), 15_000);
    expect(w.db.select().from(jobs).where(eq(jobs.volume_id, SERIAL_ID)).all()).toHaveLength(1);
  }, 60_000);
});
