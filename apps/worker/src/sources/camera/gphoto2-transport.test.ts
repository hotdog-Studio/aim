import { readFileSync } from 'node:fs';
import { BusyError } from '@aim/core/plugins';
import { SysError } from '../../sys.ts';
import type { RunOptions, RunResult, Runner } from '../../sys.ts';
import { Gphoto2Transport } from './gphoto2-transport.ts';
import { CameraAccessError } from './transport.ts';
import { ACCESS_REFUSED_MESSAGE, UsbRelease } from './usb-access-linux.ts';
import type { UsbDeps } from './usb-access-linux.ts';

const fixture = (name: string): string => readFileSync(new URL(`../../../../../test/fixtures/gphoto2/${name}.txt`, import.meta.url), 'utf8');

const NODE = '/dev/bus/usb/001/004';
const USB = { key: 'usb:001,004', network: false } as const;
const NETWORK = { key: 'ptpip:192.168.1.5', network: true, address: '192.168.1.5' } as const;
const BUSY = fixture('busy');

interface Call {
  cmd: string;
  args: string[];
  opts?: RunOptions;
}

/** A recording runner: gphoto2's answers come from `gphoto2`, in order (a string is stdout, an Error is thrown), and `gio` answers `mounts`. */
function world(gphoto2: Array<string | Error>, mounts = 'Mount(0): Nikon -> gphoto2://[usb:001,004]/\n') {
  const calls: Call[] = [];
  let next = 0;
  const run: Runner = (cmd, args, opts): Promise<RunResult> => {
    calls.push({ cmd, args, opts });
    if (cmd === 'gio') return Promise.resolve({ stdout: args[1] === '-li' ? mounts : '', stderr: '', code: 0 });
    const answer = gphoto2[next++];
    if (answer === undefined) return Promise.reject(new Error(`unexpected gphoto2 ${args.join(' ')}`));
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ stdout: answer, stderr: '', code: 0 });
  };
  return { calls, run, gphoto2Calls: (): Call[] => calls.filter((c) => c.cmd === 'gphoto2') };
}

const busy = (): SysError => new SysError('gphoto2', ['--summary'], 1, BUSY);
const failed = (): SysError => new SysError('gphoto2', ['--summary'], 1, "*** Error (-105: 'Unknown model') ***");

/** The recovery over a written `/proc`: `holders` is pid to its comm for the processes that hold the node. */
function recovery(run: Runner, over: Partial<UsbDeps> & { holders?: Record<number, string> } = {}): UsbRelease {
  const { holders = {}, ...deps } = over;
  const pids = Object.keys(holders);
  return new UsbRelease({
    run,
    gioFound: () => Promise.resolve(true),
    access: () => Promise.resolve(),
    readdir: (dir) => (dir === '/proc' ? Promise.resolve(pids) : Promise.resolve(['0'])),
    readlink: () => Promise.resolve(NODE),
    readFile: (file) => Promise.resolve(`${holders[Number(/\/proc\/(\d+)\/comm/.exec(file)?.[1])] ?? ''}\n`),
    ownPid: 1,
    ...deps,
  });
}

describe('the gphoto2 transport on a Linux desktop (a release is given)', () => {
  it('claims once when the camera answers: no gio, no /proc', async () => {
    const { run, calls } = world([fixture('summary')]);
    const transport = new Gphoto2Transport({ run, release: recovery(run) });
    expect((await transport.identify(USB, 5000)).model).toBeDefined();
    expect(calls.map((c) => c.cmd)).toEqual(['gphoto2']);
  });

  it('lets the desktop go and claims the camera again when --summary found it busy', async () => {
    const { run, calls, gphoto2Calls } = world([busy(), fixture('summary')]);
    const transport = new Gphoto2Transport({ run, release: recovery(run) });
    expect((await transport.identify(USB, 5000)).serial).toBeDefined();
    expect(gphoto2Calls().map((c) => c.args)).toEqual([
      ['--port', 'usb:001,004', '--summary'],
      ['--port', 'usb:001,004', '--summary'],
    ]);
    expect(calls.filter((c) => c.cmd === 'gio').map((c) => c.args)).toEqual([['mount', '-li'], ['mount', '-u', 'gphoto2://[usb:001,004]/']]);
  });

  it('lists again the same way: --list-files that found the camera busy is retried after the release', async () => {
    const { run, gphoto2Calls } = world([busy(), fixture('list-files')]);
    const transport = new Gphoto2Transport({ run, release: recovery(run) });
    expect((await transport.list(USB)).files.length).toBeGreaterThan(0);
    expect(gphoto2Calls().map((c) => c.args[2])).toEqual(['--list-files', '--list-files']);
  });

  it('names the program that still holds the camera after the second try, in a BusyError', async () => {
    const { run, gphoto2Calls } = world([busy(), busy()]);
    const transport = new Gphoto2Transport({ run, release: recovery(run, { holders: { 4321: 'darktable' } }) });
    const failure = await transport.identify(USB, 5000).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BusyError);
    expect((failure as BusyError).message).toBe('AIM cannot open the camera: darktable (pid 4321) is using it. Close that program and try again.');
    expect(gphoto2Calls()).toHaveLength(2);
  });

  it('gives the plain busy answer, as before, when nobody is found holding it', async () => {
    const { run } = world([busy(), busy()]);
    const transport = new Gphoto2Transport({ run, release: recovery(run) });
    const failure = await transport.list(USB).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BusyError);
    expect((failure as BusyError).message).toBe('Camera busy or locked');
  });

  it('with no gio found, claims once and gives the plain busy answer when nobody is found holding the camera', async () => {
    const { run, calls } = world([busy()]);
    const transport = new Gphoto2Transport({ run, release: recovery(run, { gioFound: () => Promise.resolve(false) }) });
    const failure = await transport.identify(USB, 5000).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BusyError);
    expect((failure as BusyError).message).toBe('Camera busy or locked');
    expect(calls.map((c) => c.cmd)).toEqual(['gphoto2']);
  });

  it('with no gio found, names the holder of a busy camera after the one claim: no gio and no second gphoto2 call', async () => {
    const { run, calls } = world([busy()]);
    const transport = new Gphoto2Transport({ run, release: recovery(run, { gioFound: () => Promise.resolve(false), holders: { 4321: 'darktable' } }) });
    const failure = await transport.identify(USB, 5000).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BusyError);
    expect((failure as BusyError).message).toBe('AIM cannot open the camera: darktable (pid 4321) is using it. Close that program and try again.');
    expect(calls.map((c) => c.cmd)).toEqual(['gphoto2']);
  });

  it('says the user may not use the camera, as an error that is not BusyError, when the node is refused (busy or not), with one claim and no release', async () => {
    for (const failure of [busy(), failed()]) {
      const { run, calls } = world([failure]);
      const refusing = recovery(run, { access: () => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) });
      const given = await new Gphoto2Transport({ run, release: refusing }).identify(USB, 5000).catch((e: unknown) => e);
      expect(given).toBeInstanceOf(CameraAccessError);
      expect(given).not.toBeInstanceOf(BusyError);
      expect((given as Error).message).toBe(ACCESS_REFUSED_MESSAGE);
      expect(calls.map((c) => c.cmd)).toEqual(['gphoto2']);
    }
  });

  it('gives any other failure as it was: the error line of gphoto2', async () => {
    const { run, calls } = world([failed()]);
    const given = await new Gphoto2Transport({ run, release: recovery(run) }).identify(USB, 5000).catch((e: unknown) => e);
    expect(given).not.toBeInstanceOf(BusyError);
    expect((given as Error).message).toBe("Error (-105: 'Unknown model')");
    expect(calls.map((c) => c.cmd)).toEqual(['gphoto2']);
  });

  it('leaves a network camera alone: one claim, the plain network answer, nothing read or run besides gphoto2', async () => {
    const { run, calls } = world([busy(), failed()]);
    const transport = new Gphoto2Transport({ run, release: recovery(run) });
    expect(await transport.identify(NETWORK, 5000).catch((e: unknown) => e)).toBeInstanceOf(BusyError);
    expect((await transport.identify(NETWORK, 5000).catch((e: unknown) => e)) as Error).toMatchObject({ name: 'UnreachableError' });
    expect(calls.map((c) => c.cmd)).toEqual(['gphoto2', 'gphoto2']);
  });

  it('leaves --auto-detect alone: it claims nothing, so a failure of it is not a camera that is held', async () => {
    const { run, calls } = world([failed()]);
    const transport = new Gphoto2Transport({ run, release: recovery(run) });
    await expect(transport.detect()).rejects.toThrow();
    expect(calls.map((c) => c.cmd)).toEqual(['gphoto2']);
  });
});

describe('the gphoto2 transport anywhere else (no release)', () => {
  it('gives a busy camera as the plain BusyError, with one claim and no gio, as it always did', async () => {
    const { run, calls } = world([busy()]);
    const failure = await new Gphoto2Transport({ run }).identify(USB, 5000).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BusyError);
    expect((failure as BusyError).message).toBe('Camera busy or locked');
    expect(calls.map((c) => c.cmd)).toEqual(['gphoto2']);
  });
});
