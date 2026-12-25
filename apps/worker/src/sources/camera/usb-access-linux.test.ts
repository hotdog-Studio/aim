import { closeSync, constants, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { access, readFile, readdir, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BusyError } from '@aim/core/plugins';
import { SysError } from '../../sys.ts';
import type { RunOptions, RunResult } from '../../sys.ts';
import { CameraAccessError } from './transport.ts';
import { ACCESS_REFUSED_MESSAGE, UsbRelease, holderMessage, usbNodeOf, usbReleaseOver } from './usb-access-linux.ts';
import type { UsbDeps } from './usb-access-linux.ts';

const NODE = '/dev/bus/usb/001/004';
const PORT = 'usb:001,004';

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

/**
 * What `gio mount -li` prints (written from gvfs's own output, not captured): the camera's volume carries the `unix-device` of its USB node, the
 * mount nests under its volume, and a mount with no volume stands at the left edge.
 */
const volumeOf = (index: number, name: string, device: string, uri: string): string[] => [
  `Volume(${index}): ${name}`,
  '  Type: GProxyVolume (GProxyVolumeMonitorGPhoto2)',
  '  ids:',
  `   unix-device: '${device}'`,
  '  can_mount=1',
  `  activation_root=${uri}`,
  `  Mount(${index}): ${name} -> ${uri}`,
  '    Type: GDaemonMount',
];

/** A desktop with two cameras (the Nikon on 001/004, a Canon on 001/009) and a phone (001/007) mounted, and a card and a share. */
const MOUNTS = [
  'Drive(0): SanDisk Ultra',
  '  Type: GProxyDrive (GProxyVolumeMonitorUDisks2)',
  '  ids:',
  "   unix-device: '/dev/sdb'",
  ...volumeOf(0, 'Nikon Z 6_2', '/dev/bus/usb/001/004', 'gphoto2://Nikon_Corporation_Z_6_2_6012345/'),
  ...volumeOf(1, 'Canon EOS R', '/dev/bus/usb/001/009', 'gphoto2://Canon_Inc._Canon_Digital_Camera_77/'),
  ...volumeOf(2, 'Pixel 8', '/dev/bus/usb/001/007', 'mtp://Google_Pixel_8_4A2B/'),
  'Mount(3): SD card -> file:///media/user/SD',
  'Mount(4): share -> smb://nas/photos',
  '',
].join('\n');

/** A recording runner: `answer` gives each command's result (a string is stdout), or throws for a failed one. */
function runner(answer: (cmd: string, args: string[]) => string | RunResult | Error) {
  const calls: Array<{ cmd: string; args: string[]; opts?: RunOptions }> = [];
  const run = (cmd: string, args: string[], opts?: RunOptions): Promise<RunResult> => {
    calls.push({ cmd, args, opts });
    const result = answer(cmd, args);
    if (result instanceof Error) return Promise.reject(result);
    return Promise.resolve(typeof result === 'string' ? { stdout: result, stderr: '', code: 0 } : result);
  };
  return { calls, run };
}

/** A made-up /proc: `fds` is pid to its fd links, `comm` is pid to the program's name file; a pid in `hidden` refuses its fd folder. */
interface FakeProc {
  fds: Record<number, string[]>;
  comm?: Record<number, string>;
  hidden?: number[];
  /** Pids whose link at fd `n` cannot be read: `"<pid>/<n>"`. */
  brokenLinks?: string[];
  /** The names `/proc` lists besides the pids. */
  others?: string[];
}

function procOf(proc: FakeProc): Pick<UsbDeps, 'readdir' | 'readlink' | 'readFile'> {
  return {
    readdir: (dir) => {
      if (dir === '/proc') return Promise.resolve([...Object.keys(proc.fds), ...(proc.others ?? ['self', 'cpuinfo'])]);
      const pid = /^\/proc\/(\d+)\/fd$/.exec(dir)?.[1];
      if (pid === undefined || proc.hidden?.includes(Number(pid))) return Promise.reject(errno('EACCES'));
      const links = proc.fds[Number(pid)];
      return links === undefined ? Promise.reject(errno('ENOENT')) : Promise.resolve(links.map((_, i) => String(i)));
    },
    readlink: (file) => {
      const [, pid, fd] = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(file) ?? [];
      const link = proc.fds[Number(pid)]?.[Number(fd)];
      return link === undefined || proc.brokenLinks?.includes(`${pid}/${fd}`) === true ? Promise.reject(errno('EACCES')) : Promise.resolve(link);
    },
    readFile: (file) => {
      const pid = /^\/proc\/(\d+)\/comm$/.exec(file)?.[1];
      const name = pid === undefined ? undefined : proc.comm?.[Number(pid)];
      return name === undefined ? Promise.reject(errno('ENOENT')) : Promise.resolve(name);
    },
  };
}

function depsOf(over: Partial<UsbDeps> & { run: UsbDeps['run'] }): UsbDeps {
  return {
    gioFound: () => Promise.resolve(true),
    access: () => Promise.resolve(),
    ownPid: 1,
    ...procOf({ fds: {} }),
    ...over,
  };
}

const busy = (): SysError => new SysError('gphoto2', ['--summary'], 1, 'Could not claim the USB device');
const other = (): SysError => new SysError('gphoto2', ['--summary'], 1, '*** Error: No camera found. ***');
const isBusy = (e: unknown): boolean => e instanceof SysError && /claim/.test(e.stderr);

describe('the node of a USB port', () => {
  it('is /dev/bus/usb/<bus>/<device> for gphoto2\'s usb:BBB,DDD, padded to the three digits the kernel names it with', () => {
    expect(usbNodeOf('usb:001,004')).toBe(NODE);
    expect(usbNodeOf('usb:2,15')).toBe('/dev/bus/usb/002/015');
  });

  it.each(['ptpip:192.168.1.5', 'usb:', 'usb:001', 'usb:001,004,005', 'usb:0001,004', 'usb:abc,def', 'disk:/media/x', 'usb:001,004/../x', ' usb:001,004', ''])('is nothing for %j', (key) => {
    expect(usbNodeOf(key)).toBeUndefined();
  });
});

describe('the sentences', () => {
  it('names the holder: its program and pid, and what to do', () => {
    expect(holderMessage({ pid: 4321, program: 'darktable' })).toBe('AIM cannot open the camera: darktable (pid 4321) is using it. Close that program and try again.');
  });

  it('says the system does not let the user use the camera, and where the one-time fix is', () => {
    expect(ACCESS_REFUSED_MESSAGE).toBe('AIM cannot open the camera: this system does not let your user use it. The one-time fix is in AIM\'s docs: deploy, "Cameras on Linux".');
  });
});

describe('the access check of a camera\'s node', () => {
  it('asks for read and write, and says refused for a node the user may not use (EACCES, EPERM)', async () => {
    const asked: Array<[string, number]> = [];
    for (const code of ['EACCES', 'EPERM']) {
      const release = new UsbRelease(
        depsOf({
          run: runner(() => '').run,
          access: (file, mode) => {
            asked.push([file, mode]);
            return Promise.reject(errno(code));
          },
        }),
      );
      expect(await release.accessRefused(NODE), code).toBe(true);
    }
    expect(asked).toEqual([
      [NODE, constants.R_OK | constants.W_OK],
      [NODE, constants.R_OK | constants.W_OK],
    ]);
  });

  it('is not refused when the node can be used, is gone (the camera went away), or fails in another way', async () => {
    const outcomes: Array<Error | undefined> = [undefined, errno('ENOENT'), errno('EIO')];
    for (const outcome of outcomes) {
      const release = new UsbRelease(depsOf({ run: runner(() => '').run, access: () => (outcome === undefined ? Promise.resolve() : Promise.reject(outcome)) }));
      expect(await release.accessRefused(NODE), String(outcome)).toBe(false);
    }
  });
});

describe('letting the desktop go of the camera', () => {
  it('lists the desktop\'s mounts and unmounts each gphoto2:// and mtp:// one of that camera, and no other', async () => {
    const both = [...volumeOf(0, 'Nikon (PTP)', NODE, 'gphoto2://Nikon_PTP/'), ...volumeOf(1, 'Nikon (MTP)', NODE, 'mtp://Nikon_MTP/'), ...volumeOf(2, 'Pixel', '/dev/bus/usb/001/007', 'mtp://Pixel/'), 'Mount(3): SD -> file:///media/user/SD', ''].join('\n');
    const { calls, run } = runner((cmd, args) => (args.join(' ') === 'mount -li' ? both : ''));
    const release = new UsbRelease(depsOf({ run }));
    expect(await release.letGo(NODE)).toBe(true);
    expect(calls.map((c) => [c.cmd, ...c.args])).toEqual([
      ['gio', 'mount', '-li'],
      ['gio', 'mount', '-u', 'gphoto2://Nikon_PTP/'],
      ['gio', 'mount', '-u', 'mtp://Nikon_MTP/'],
    ]);
  });

  it('runs gio in the C locale, with a bound on every call', async () => {
    const { calls, run } = runner((cmd, args) => (args.join(' ') === 'mount -li' ? MOUNTS : ''));
    await new UsbRelease(depsOf({ run })).letGo(NODE);
    for (const call of calls) {
      expect(call.opts?.env).toEqual({ LC_ALL: 'C' });
      expect(call.opts?.timeoutMs).toBeGreaterThan(0);
    }
  });

  it('with no gio found runs nothing and asks for no second try', async () => {
    const { calls, run } = runner(() => MOUNTS);
    expect(await new UsbRelease(depsOf({ run, gioFound: () => Promise.resolve(false) })).letGo(NODE)).toBe(false);
    expect(calls).toEqual([]);
  });

  it('with nothing of the camera mounted unmounts nothing, and still asks for the second try', async () => {
    const { calls, run } = runner(() => 'Mount(0): SD card -> file:///media/user/SD\n');
    expect(await new UsbRelease(depsOf({ run })).letGo(NODE)).toBe(true);
    expect(calls.map((c) => c.args)).toEqual([['mount', '-li']]);
  });

  it('logs an unmount that failed, tries the others, and never throws', async () => {
    const lines: string[] = [];
    const { calls, run } = runner((cmd, args) => {
      if (args[1] === '-li') return [...volumeOf(0, 'Nikon (PTP)', NODE, 'gphoto2://Nikon_PTP/'), ...volumeOf(1, 'Nikon (MTP)', NODE, 'mtp://Nikon_MTP/'), ''].join('\n');
      return args[2]?.startsWith('gphoto2://') === true ? new SysError('gio', args, 1, 'Operation not supported') : '';
    });
    expect(await new UsbRelease(depsOf({ run, log: (line) => lines.push(line) })).letGo(NODE)).toBe(true);
    expect(calls.map((c) => c.args[2])).toEqual([undefined, 'gphoto2://Nikon_PTP/', 'mtp://Nikon_MTP/']);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('gphoto2://Nikon_PTP/');
    expect(lines[0]).toContain('Operation not supported');
  });

  it('logs a listing that failed and unmounts nothing', async () => {
    const lines: string[] = [];
    const { calls, run } = runner(() => new SysError('gio', ['mount', '-li'], 1, 'boom'));
    expect(await new UsbRelease(depsOf({ run, log: (line) => lines.push(line) })).letGo(NODE)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(lines).toHaveLength(1);
  });

  it('leaves out a mount whose address has blanks or starts oddly, so no argument could be read as an option', async () => {
    const { calls, run } = runner((cmd, args) => (args[1] === '-li' ? 'Mount(0): x -> gphoto2://a b/\nMount(1): y -> mtp://[usb:001,004]/\nMount(2): z -> -u mtp://x\n' : ''));
    await new UsbRelease(depsOf({ run })).letGo(NODE);
    expect(calls.map((c) => c.args)).toEqual([['mount', '-li'], ['mount', '-u', 'mtp://[usb:001,004]/']]);
  });
});

describe('letting go of only the camera that is claimed (the desktop\'s other cameras and phones stay mounted)', () => {
  const unmounted = (calls: Array<{ args: string[] }>): string[] => calls.filter((c) => c.args[1] === '-u').map((c) => c.args[2]!);

  it('unmounts the mount of the camera on that node, and neither the other camera nor the phone', async () => {
    const { calls, run } = runner((cmd, args) => (args.join(' ') === 'mount -li' ? MOUNTS : ''));
    expect(await new UsbRelease(depsOf({ run })).letGo(NODE)).toBe(true);
    expect(calls.map((c) => c.args)).toEqual([['mount', '-li'], ['mount', '-u', 'gphoto2://Nikon_Corporation_Z_6_2_6012345/']]);
    const other = runner((cmd, args) => (args.join(' ') === 'mount -li' ? MOUNTS : ''));
    await new UsbRelease(depsOf({ run: other.run })).letGo('/dev/bus/usb/001/007');
    expect(unmounted(other.calls)).toEqual(['mtp://Google_Pixel_8_4A2B/']);
  });

  it('takes a mount by the bus and device in its address when the listing has no device for it', async () => {
    const listing = 'Mount(0): Nikon -> gphoto2://[usb:001,004]/\nMount(1): Pixel -> mtp://[usb:001,007]/\nMount(2): Canon -> gphoto2://[usb:1,9]/\n';
    const { calls, run } = runner((cmd, args) => (args[1] === '-li' ? listing : ''));
    await new UsbRelease(depsOf({ run })).letGo(NODE);
    expect(unmounted(calls)).toEqual(['gphoto2://[usb:001,004]/']);
    const short = runner((cmd, args) => (args[1] === '-li' ? listing : ''));
    await new UsbRelease(depsOf({ run: short.run })).letGo('/dev/bus/usb/001/009');
    expect(unmounted(short.calls)).toEqual(['gphoto2://[usb:1,9]/']);
  });

  it('unmounts nothing when the camera is not among the desktop\'s mounts, and still asks for the second try', async () => {
    const { calls, run } = runner((cmd, args) => (args[1] === '-li' ? MOUNTS : ''));
    expect(await new UsbRelease(depsOf({ run })).letGo('/dev/bus/usb/002/002')).toBe(true);
    expect(calls.map((c) => c.args)).toEqual([['mount', '-li']]);
  });

  it('leaves a mount whose device cannot be told alone, and says so once, by its address, however often it asks', async () => {
    const lines: string[] = [];
    const listing = 'Mount(0): Nikon -> gphoto2://Nikon_Z/\nMount(1): Pixel -> mtp://Google_Pixel_8_4A2B/\n' + volumeOf(1, 'Canon', '/dev/bus/usb/001/004', 'gphoto2://Canon_77/').join('\n') + '\n';
    const { calls, run } = runner((cmd, args) => (args[1] === '-li' ? listing : ''));
    const release = new UsbRelease(depsOf({ run, log: (line) => lines.push(line) }));
    await release.letGo(NODE);
    await release.letGo(NODE);
    expect(unmounted(calls)).toEqual(['gphoto2://Canon_77/', 'gphoto2://Canon_77/']);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('gphoto2://Nikon_Z/');
    expect(lines[1]).toContain('mtp://Google_Pixel_8_4A2B/');
    expect(lines.join('\n')).toMatch(/left alone/);
  });
});

describe('who holds the camera', () => {
  const holderOf = (proc: FakeProc, over: Partial<UsbDeps> = {}) => new UsbRelease(depsOf({ run: runner(() => '').run, ...procOf(proc), ...over })).holder(NODE);

  it('is the program of the process that has the node open: its comm, trimmed, and its pid', async () => {
    expect(await holderOf({ fds: { 100: ['/dev/null', '/tmp/x'], 200: ['/dev/null', NODE] }, comm: { 100: 'bash\n', 200: 'darktable\n' } })).toEqual({ pid: 200, program: 'darktable' });
  });

  it('is the first by pid, in number order, when several have it open', async () => {
    expect(await holderOf({ fds: { 90: [NODE], 100: [NODE], 9: ['/x'] }, comm: { 90: 'gimp\n', 100: 'darktable\n' } })).toEqual({ pid: 90, program: 'gimp' });
  });

  it('never counts the worker\'s own pid', async () => {
    expect(await holderOf({ fds: { 5: [NODE], 6: [NODE] }, comm: { 5: 'node\n', 6: 'gvfsd-gphoto2\n' } }, { ownPid: 5 })).toEqual({ pid: 6, program: 'gvfsd-gphoto2' });
  });

  it('skips a process whose fd folder or link it may not read, and reads on', async () => {
    const proc: FakeProc = { fds: { 10: [NODE], 20: [NODE], 30: ['/x', NODE] }, hidden: [10], brokenLinks: ['20/0'], comm: { 30: 'shotwell\n' } };
    expect(await holderOf(proc)).toEqual({ pid: 30, program: 'shotwell' });
  });

  it('passes over a holder whose comm cannot be read and names the next', async () => {
    expect(await holderOf({ fds: { 10: [NODE], 20: [NODE] }, comm: { 20: 'digikam\n' } })).toEqual({ pid: 20, program: 'digikam' });
  });

  it('is nobody when no process has the node open, when a name is blank, or when /proc cannot be read', async () => {
    expect(await holderOf({ fds: { 10: ['/dev/null'] }, comm: { 10: 'bash\n' } })).toBeUndefined();
    expect(await holderOf({ fds: { 10: [NODE] }, comm: { 10: '  \n' } })).toBeUndefined();
    const release = new UsbRelease(depsOf({ run: runner(() => '').run, readdir: () => Promise.reject(errno('ENOENT')) }));
    expect(await release.holder(NODE)).toBeUndefined();
  });

  it('matches the node exactly, not a longer or shorter name', async () => {
    expect(await holderOf({ fds: { 10: [`${NODE}0`, '/dev/bus/usb/001/00', '/dev/bus/usb/001'] }, comm: { 10: 'x\n' } })).toBeUndefined();
  });

  it('reads only the numbered folders of /proc', async () => {
    const seen: string[] = [];
    const proc = procOf({ fds: { 10: [NODE] }, comm: { 10: 'x\n' }, others: ['self', 'net', '10abc', '-3'] });
    const release = new UsbRelease(
      depsOf({
        run: runner(() => '').run,
        ...proc,
        readdir: (dir) => {
          seen.push(dir);
          return proc.readdir(dir);
        },
      }),
    );
    expect(await release.holder(NODE)).toEqual({ pid: 10, program: 'x' });
    expect(seen).toEqual(['/proc', '/proc/10/fd']);
  });
});

describe('a claim that fails, on a camera the desktop may hold', () => {
  /** A claim that fails with `failures` in turn, then works with `value`. */
  const claimOf = (failures: unknown[], value = 'summary') => {
    const attempts: number[] = [];
    return {
      attempts,
      call: (): Promise<string> => {
        const failure = failures[attempts.length];
        attempts.push(attempts.length);
        return failure === undefined ? Promise.resolve(value) : Promise.reject(failure as Error);
      },
    };
  };
  const fixture = (over: Partial<UsbDeps> = {}, proc: FakeProc = { fds: {} }) => {
    const order: string[] = [];
    const { calls, run } = runner((cmd, args) => {
      order.push(`gio ${args.join(' ')}`);
      return args[1] === '-li' ? MOUNTS : '';
    });
    const release = new UsbRelease(
      depsOf({
        run,
        access: () => {
          order.push('access');
          return Promise.resolve();
        },
        ...procOf(proc),
        ...over,
      }),
    );
    return { release, calls, order };
  };

  it('does nothing more when the claim works', async () => {
    const { release, order } = fixture();
    const claim = claimOf([]);
    expect(await release.claim(PORT, claim.call, isBusy)).toBe('summary');
    expect(order).toEqual([]);
    expect(claim.attempts).toHaveLength(1);
  });

  it('lets the desktop go and tries once more when the camera was busy, and gives the second answer', async () => {
    const { release, order } = fixture();
    const claim = claimOf([busy()]);
    expect(await release.claim(PORT, claim.call, isBusy)).toBe('summary');
    expect(claim.attempts).toHaveLength(2);
    expect(order).toEqual(['access', 'gio mount -li', 'gio mount -u gphoto2://Nikon_Corporation_Z_6_2_6012345/']);
  });

  it('names the holder when the camera is still refused after the second try', async () => {
    const { release } = fixture({}, { fds: { 777: [NODE] }, comm: { 777: 'darktable\n' } });
    const claim = claimOf([busy(), busy()]);
    const failure = await release.claim(PORT, claim.call, isBusy).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BusyError);
    expect((failure as BusyError).message).toBe('AIM cannot open the camera: darktable (pid 777) is using it. Close that program and try again.');
    expect(claim.attempts).toHaveLength(2);
  });

  it('gives the second failure as it was when nobody is found holding the camera', async () => {
    const { release } = fixture();
    const second = busy();
    expect(await release.claim(PORT, claimOf([busy(), second]).call, isBusy).catch((e: unknown) => e)).toBe(second);
  });

  it('gives a second failure that is not busy as it was, without a holder search', async () => {
    const { release } = fixture({}, { fds: { 777: [NODE] }, comm: { 777: 'darktable\n' } });
    const second = other();
    expect(await release.claim(PORT, claimOf([busy(), second]).call, isBusy).catch((e: unknown) => e)).toBe(second);
  });

  it('with no gio found does not release or try again, and gives the first failure as it was when nobody is found holding the camera', async () => {
    const { release, calls } = fixture({ gioFound: () => Promise.resolve(false) });
    const first = busy();
    const claim = claimOf([first]);
    expect(await release.claim(PORT, claim.call, isBusy).catch((e: unknown) => e)).toBe(first);
    expect(claim.attempts).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it('with no gio found still names the holder of a busy camera: no release, no second try, only reads', async () => {
    const { release, calls, order } = fixture({ gioFound: () => Promise.resolve(false) }, { fds: { 777: [NODE] }, comm: { 777: 'darktable\n' } });
    const claim = claimOf([busy()]);
    const failure = await release.claim(PORT, claim.call, isBusy).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BusyError);
    expect((failure as BusyError).message).toBe('AIM cannot open the camera: darktable (pid 777) is using it. Close that program and try again.');
    expect(claim.attempts).toHaveLength(1);
    expect(calls).toEqual([]);
    expect(order).toEqual(['access']);
  });

  it('with no gio found does not search for a holder of a failure that is not busy', async () => {
    const { release, order } = fixture({ gioFound: () => Promise.resolve(false) }, { fds: { 777: [NODE] }, comm: { 777: 'darktable\n' } });
    const failure = other();
    expect(await release.claim(PORT, claimOf([failure]).call, isBusy).catch((e: unknown) => e)).toBe(failure);
    expect(order).toEqual(['access']);
  });

  it('says the system does not let the user use the camera, when the node is refused: no release and no second try, busy or not', async () => {
    for (const failure of [busy(), other()]) {
      const { release, calls } = fixture({ access: () => Promise.reject(errno('EACCES')) });
      const claim = claimOf([failure]);
      const given = await release.claim(PORT, claim.call, isBusy).catch((e: unknown) => e);
      expect(given).toBeInstanceOf(CameraAccessError);
      expect(given).not.toBeInstanceOf(BusyError);
      expect((given as Error).message).toBe(ACCESS_REFUSED_MESSAGE);
      expect((given as Error).cause).toBe(failure);
      expect(claim.attempts).toHaveLength(1);
      expect(calls).toEqual([]);
    }
  });

  it('gives a failure that is not busy as it was when the node can be used: no release', async () => {
    const { release, calls } = fixture();
    const failure = other();
    const claim = claimOf([failure]);
    expect(await release.claim(PORT, claim.call, isBusy).catch((e: unknown) => e)).toBe(failure);
    expect(claim.attempts).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  describe('a camera that stayed held is not worked over again at every poll', () => {
    const held = (clock: { at: number }) => fixture({ now: () => clock.at }, { fds: { 777: [NODE] }, comm: { 777: 'darktable\n' } });

    it('gives the holder it named a moment ago, with one claim and no gio, no second try and no /proc search', async () => {
      const clock = { at: 0 };
      const { release, calls, order } = held(clock);
      await release.claim(PORT, claimOf([busy(), busy()]).call, isBusy).catch(() => undefined);
      // The cheap access check is made each time; nothing else is.
      const before = [calls.length, order.filter((step) => step !== 'access').length];
      clock.at = 29_999;
      const claim = claimOf([busy()]);
      const failure = await release.claim(PORT, claim.call, isBusy).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(BusyError);
      expect((failure as BusyError).message).toBe('AIM cannot open the camera: darktable (pid 777) is using it. Close that program and try again.');
      expect(claim.attempts).toHaveLength(1);
      expect([calls.length, order.filter((step) => step !== 'access').length]).toEqual(before);
    });

    it('works the whole recovery over again once 30 s have passed', async () => {
      const clock = { at: 0 };
      const { release, calls } = held(clock);
      await release.claim(PORT, claimOf([busy(), busy()]).call, isBusy).catch(() => undefined);
      const before = calls.length;
      clock.at = 30_000;
      const claim = claimOf([busy()]);
      expect(await release.claim(PORT, claim.call, isBusy)).toBe('summary');
      expect(claim.attempts).toHaveLength(2);
      expect(calls.length).toBeGreaterThan(before);
    });

    it('gives the plain failure, as it was, when nobody was found holding it the last time', async () => {
      const clock = { at: 0 };
      const { release, calls } = fixture({ now: () => clock.at });
      await release.claim(PORT, claimOf([busy(), busy()]).call, isBusy).catch(() => undefined);
      const before = calls.length;
      const again = busy();
      expect(await release.claim(PORT, claimOf([again]).call, isBusy).catch((e: unknown) => e)).toBe(again);
      expect(calls).toHaveLength(before);
    });

    it('applies to a desktop with no gio too: the holder named a moment ago is given again without a search', async () => {
      const clock = { at: 0 };
      const written: FakeProc = { fds: { 777: [NODE] }, comm: { 777: 'darktable\n' } };
      const proc = procOf(written);
      let searches = 0;
      const { release, calls } = fixture(
        {
          gioFound: () => Promise.resolve(false),
          now: () => clock.at,
          readdir: (dir) => {
            if (dir === '/proc') searches++;
            return proc.readdir(dir);
          },
        },
        written,
      );
      const first = await release.claim(PORT, claimOf([busy()]).call, isBusy).catch((e: unknown) => e);
      expect(first).toBeInstanceOf(BusyError);
      clock.at = 29_000;
      const again = await release.claim(PORT, claimOf([busy()]).call, isBusy).catch((e: unknown) => e);
      expect((again as BusyError).message).toBe((first as BusyError).message);
      expect(searches).toBe(1);
      expect(calls).toEqual([]);
    });

    it('forgets it as soon as the camera is claimed, and keeps a port\'s answer apart from another\'s', async () => {
      const clock = { at: 0 };
      const { release, calls } = held(clock);
      await release.claim(PORT, claimOf([busy(), busy()]).call, isBusy).catch(() => undefined);
      // Another camera is not judged by this one's record.
      const otherCamera = claimOf([busy()]);
      await release.claim('usb:001,009', otherCamera.call, isBusy).catch(() => undefined);
      expect(otherCamera.attempts).toHaveLength(2);
      // This one, claimed, is free: the next failure starts over.
      expect(await release.claim(PORT, claimOf([]).call, isBusy)).toBe('summary');
      const before = calls.length;
      await release.claim(PORT, claimOf([busy(), busy()]).call, isBusy).catch(() => undefined);
      expect(calls.length).toBeGreaterThan(before);
    });
  });

  it('leaves a port that has no node (a network camera) alone: the call runs once, and nothing is read or run', async () => {
    const { release, calls, order } = fixture();
    const failure = busy();
    const claim = claimOf([failure]);
    expect(await release.claim('ptpip:192.168.1.5', claim.call, isBusy).catch((e: unknown) => e)).toBe(failure);
    expect(claim.attempts).toHaveLength(1);
    expect(calls).toEqual([]);
    expect(order).toEqual([]);
  });

  it('runs no command as another user: nothing with sudo or pkexec, in the program or an argument', async () => {
    const { release, calls } = fixture({}, { fds: { 777: [NODE] }, comm: { 777: 'darktable\n' } });
    await release.claim(PORT, claimOf([busy(), busy()]).call, isBusy).catch(() => undefined);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(['sudo', 'pkexec', 'doas', 'su']).not.toContain(call.cmd);
      for (const arg of call.args) expect(arg).not.toMatch(/sudo|pkexec/);
    }
  });
});

describe('the release over the worker\'s own runner and /proc', () => {
  it('is built over the runner and the log it is given, and starts nothing by itself', () => {
    const { calls, run } = runner(() => '');
    expect(usbReleaseOver(run, () => undefined)).toBeInstanceOf(UsbRelease);
    expect(calls).toEqual([]);
  });
});

describe.skipIf(process.platform !== 'linux')('the holder search over the real /proc (Linux only: /proc is a Linux file system)', () => {
  it('finds this test process holding a file it opened, with its pid and its comm', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-holder-'));
    const file = path.join(dir, 'camera-node');
    writeFileSync(file, '');
    const fd = openSync(file, 'r');
    try {
      const release = new UsbRelease({
        run: runner(() => '').run,
        gioFound: () => Promise.resolve(false),
        access: (name, mode) => access(name, mode),
        readdir: (name) => readdir(name),
        readlink: (name) => readlink(name),
        readFile: (name) => readFile(name, 'utf8'),
        // Not this process: the test is looking for it.
        ownPid: 0,
      });
      const holder = await release.holder(realpathSync(file));
      expect(holder).toEqual({ pid: process.pid, program: readFileSync('/proc/self/comm', 'utf8').trim() });
    } finally {
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
