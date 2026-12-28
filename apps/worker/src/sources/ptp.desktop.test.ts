import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BusyError } from '@aim/core/plugins';
import type { DeviceInfo, Materialized, Source, SourceFile } from '@aim/core/plugins';
import { SysError } from '../sys.ts';
import type { RunResult, Runner } from '../sys.ts';
import { UsbRelease } from './camera/usb-access-linux.ts';
import type { UsbDeps } from './camera/usb-access-linux.ts';
import { builtinSourceTypes } from './index.ts';
import { PtpSource } from './ptp.ts';

const fixture = (name: string): string => readFileSync(new URL(`../../../../test/fixtures/gphoto2/${name}.txt`, import.meta.url), 'utf8');

const PORT = 'usb:001,004';
const NODE = '/dev/bus/usb/001/004';
const CAMERA: DeviceInfo = { id: 'ptp-6012345', sourceKind: 'ptp', sourceInstance: 'ptp', port: PORT, model: 'Nikon Z 6_2', label: 'Nikon Z 6_2' };
const HOLDER = 'AIM cannot open the camera: darktable (pid 4321) is using it. Close that program and try again.';

const busy = (): SysError => new SysError('gphoto2', ['--summary'], 1, fixture('busy'));

/** A runner that answers gphoto2 from `answer` (called with the arguments) and `gio` with one camera mount. */
function runnerOf(answer: (args: string[]) => string | Error) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const run: Runner = (cmd, args): Promise<RunResult> => {
    calls.push({ cmd, args });
    if (cmd === 'gio') return Promise.resolve({ stdout: args[1] === '-li' ? 'Mount(0): Nikon -> gphoto2://[usb:001,004]/\n' : '', stderr: '', code: 0 });
    const result = args[0] === '--auto-detect' ? fixture('auto-detect') : answer(args);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve({ stdout: result, stderr: '', code: 0 });
  };
  return { calls, run };
}

/** The recovery over a written `/proc` in which darktable has the camera. */
const releaseOver = (run: Runner): UsbRelease => {
  const deps: UsbDeps = {
    run,
    gioFound: () => Promise.resolve(true),
    access: () => Promise.resolve(),
    readdir: (dir) => Promise.resolve(dir === '/proc' ? ['4321'] : ['0']),
    readlink: () => Promise.resolve(NODE),
    readFile: () => Promise.resolve('darktable\n'),
    ownPid: 1,
  };
  return new UsbRelease(deps);
};

const gphoto2Calls = (calls: Array<{ cmd: string; args: string[] }>): string[] => calls.filter((c) => c.cmd === 'gphoto2').map((c) => c.args.join(' '));

async function collect(items: AsyncIterable<SourceFile>): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  for await (const item of items) out.push(item);
  return out;
}

describe('PtpSource with the Linux desktop\'s release', () => {
  it('opens a camera the desktop held once the desktop let go: the claim is made twice, the mount unmounted between', async () => {
    let claims = 0;
    const { run, calls } = runnerOf((args) => {
      if (args.includes('--summary') && claims++ === 0) return busy();
      return args.includes('--list-files') ? fixture('list-files') : fixture('summary');
    });
    const source = new PtpSource({ run, release: releaseOver(run) });
    const session = await source.open(CAMERA);
    expect(session).toBeDefined();
    expect(calls.map((c) => [c.cmd, c.args[0]])).toEqual([['gphoto2', '--port'], ['gio', 'mount'], ['gio', 'mount'], ['gphoto2', '--port']]);
  });

  it('names the program that holds the camera when opening it is refused twice', async () => {
    const { run } = runnerOf((args) => (args.includes('--summary') ? busy() : ''));
    const failure = await new PtpSource({ run, release: releaseOver(run) }).open(CAMERA).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BusyError);
    expect((failure as BusyError).message).toBe(HOLDER);
  });

  it('gives the session the same release: a listing that is refused twice names the holder too', async () => {
    const { run, calls } = runnerOf((args) => (args.includes('--list-files') ? busy() : fixture('summary')));
    const session = await new PtpSource({ run, release: releaseOver(run) }).open(CAMERA);
    const failure = await collect(session.list()).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BusyError);
    expect((failure as BusyError).message).toBe(HOLDER);
    expect(gphoto2Calls(calls).filter((line) => line.includes('--list-files'))).toHaveLength(2);
  });

  it('is as before without it: a refused claim is tried once, and no gio is run', async () => {
    const { run, calls } = runnerOf((args) => (args.includes('--summary') ? busy() : ''));
    const failure = await new PtpSource({ run }).open(CAMERA).catch((e: unknown) => e);
    expect((failure as BusyError).message).toBe('Camera busy or locked');
    expect(calls.filter((c) => c.cmd === 'gio')).toEqual([]);
  });
});

describe('a download on a Linux desktop that took the camera', () => {
  let work: string;

  beforeEach(async () => {
    work = await mkdtemp(path.join(tmpdir(), 'aim-ptp-desktop-'));
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  /** A runner whose `--get-file` calls answer `busyFor` times with the busy error, then write the files into the `--filename` pattern. */
  function downloading(busyFor: number) {
    let gets = 0;
    return runnerOf((args) => {
      if (args.includes('--get-file')) {
        if (gets++ < busyFor) return busy();
        const pattern = args[args.indexOf('--filename') + 1];
        mkdirSync(path.dirname(pattern), { recursive: true });
        writeFileSync(pattern.replace('%f', 'DSC_0001').replace('%C', 'JPG'), 'bytes');
        return '';
      }
      return args.includes('--list-files') ? fixture('list-files') : fixture('summary');
    });
  }

  /** A source whose pauses are recorded, not slept, on a clock they move. */
  function sourceOver(run: Runner) {
    const clock = { now: 0 };
    const waits: number[] = [];
    const source = new PtpSource({
      run,
      release: releaseOver(run),
      now: () => clock.now,
      log: () => undefined,
      wait: (ms) => {
        waits.push(ms);
        clock.now += ms;
        return Promise.resolve();
      },
    });
    return { source, waits };
  }

  async function firstFile(session: Awaited<ReturnType<Source['open']>>): Promise<SourceFile> {
    const [first] = await collect(session.list());
    return first;
  }

  async function resultsOf(session: Awaited<ReturnType<Source['open']>>, file: SourceFile): Promise<Materialized[]> {
    const out: Materialized[] = [];
    for await (const result of session.materializeMany!([file], work)) out.push(result);
    return out;
  }

  it('lets the desktop go of the camera first: the claim is made twice, the mount unmounted between, and the file lands with no wait', async () => {
    const { run, calls } = downloading(1);
    const { source, waits } = sourceOver(run);
    const session = await source.open(CAMERA);
    const file = await firstFile(session);
    calls.length = 0;

    const results = await resultsOf(session, file);

    expect(results).toEqual([expect.objectContaining({ file, path: expect.stringContaining('DSC_0001.JPG') })]);
    expect(calls.map((c) => [c.cmd, c.args.includes('--get-file') ? '--get-file' : c.args[0]])).toEqual([
      ['gphoto2', '--get-file'],
      ['gio', 'mount'],
      ['gio', 'mount'],
      ['gphoto2', '--get-file'],
    ]);
    expect(waits).toEqual([]);
  });

  it('waits for a camera that stays held and names the program that holds it in the files that fail', async () => {
    const { run } = downloading(Number.POSITIVE_INFINITY);
    const { source, waits } = sourceOver(run);
    const session = await source.open(CAMERA);
    const file = await firstFile(session);

    const results = await resultsOf(session, file);

    expect(results).toEqual([{ file, error: `Download failed: the camera stayed busy for 2 minutes: ${HOLDER}` }]);
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
  });
});

describe('the camera type on a Linux desktop', () => {
  const ptpOf = (ctx: Parameters<typeof builtinSourceTypes>[0]) => builtinSourceTypes(ctx).find((type) => type.typeId === 'ptp');
  const created = (ctx: Parameters<typeof builtinSourceTypes>[0], run: Runner, log: (line: string) => void = () => undefined): Source | undefined => {
    const type = ptpOf(ctx);
    return type?.create('ptp', type.config.parse({}), { run, log });
  };

  it('builds the release over its own runner and log, for each source made, and gives it to the source', async () => {
    const asked: Array<{ run: Runner; log: unknown }> = [];
    const { run } = runnerOf((args) => (args.includes('--summary') ? busy() : ''));
    const log = (): void => undefined;
    const source = created({ platform: 'linux', desktop: true, ptpAvailable: () => Promise.resolve(true), usbRelease: (r, l) => {
        asked.push({ run: r, log: l });
        return releaseOver(r);
      },
    }, run, log);
    expect(asked).toEqual([{ run, log }]);
    const failure = await source?.open(CAMERA).catch((e: unknown) => e);
    expect((failure as BusyError).message).toBe(HOLDER);
  });

  it.each([
    ['a Linux server', { platform: 'linux' as const }],
    ['a Linux server told it is not a desktop', { platform: 'linux' as const, desktop: false }],
    ['no platform given', {}],
  ])('builds no release on %s', async (_label, ctx) => {
    let built = 0;
    const { run, calls } = runnerOf((args) => (args.includes('--summary') ? busy() : ''));
    const source = created({ ...ctx, usbRelease: (r) => {
        built++;
        return releaseOver(r);
      },
    }, run);
    const failure = await source?.open(CAMERA).catch((e: unknown) => e);
    expect(built).toBe(0);
    expect((failure as BusyError).message).toBe('Camera busy or locked');
    expect(calls.filter((c) => c.cmd === 'gio')).toEqual([]);
  });

  it('registers no camera type, so builds no release, on Windows or macOS, desktop or not', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      expect(ptpOf({ platform, desktop: true, usbRelease: () => releaseOver(runnerOf(() => '').run) })).toBeUndefined();
    }
  });
});
