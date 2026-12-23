import { describe, expect, it, vi } from 'vitest';
import {
  ENTRY_NAME,
  HIDDEN_ARGUMENT,
  NO_APPIMAGE_NOTE,
  UNPACKAGED_NOTE,
  autostartControl,
  autostartFor,
  isHiddenStart,
  readAutostart,
  setAutostart,
  syncAutostart,
  unpackagedControl,
} from './autostart.ts';
import type { AutostartControl, AutostartDeps, LoginItemChange } from './autostart.ts';
import { APP_USER_MODEL_ID } from './notify.ts';
import { APPROVED_ON, createLoginRegistry } from '../test/login-registry.ts';
import type { LoginRegistry } from '../test/login-registry.ts';

const WIN_PROGRAM = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\AIM.exe`;
const OLD_PROGRAM = String.raw`C:\Old\AIM\AIM.exe`;

/** The command line the installer writes: the program in quotes, a space, `--hidden`. `setLoginItemSettings` writes the same text. */
const lineOf = (program: string): string => `"${program}" --hidden`;
/** `06` followed by eleven zero bytes: a first byte that is not 0 or 2, which Electron's code reads as off (the installer's own reader counts an even first byte as on). */
const APPROVED_OFF_SETTINGS = Uint8Array.from([6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
/** `03` followed by eleven zero bytes: Task Manager's "Disabled". */
const APPROVED_DISABLED = Uint8Array.from([3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

/**
 * Electron's two login-item calls over `test/login-registry.ts`: a registry of Run values (raw command lines), StartupApproved values (bytes) and the application id, which does what
 * Electron 45.3.4's code does (it lists only the Run values for the program asked about, keeps the switches out of `args`, reads the approval's bytes as Electron does, and answers
 * `openAtLogin` by its own exact comparison). `set` and `get` are spies.
 */
function depsOf(seed?: (registry: LoginRegistry) => void) {
  const registry = createLoginRegistry({ appId: APP_USER_MODEL_ID });
  seed?.(registry);
  const set = vi.fn((change: LoginItemChange) => registry.set(change));
  const get = vi.fn((options: { path: string; args: string[] }) => registry.get(options));
  const deps: AutostartDeps = { login: { set, get }, program: WIN_PROGRAM };
  return { deps, login: { set, get, registry } };
}

/** The registry as the installer leaves it for a ticked "Start when I sign in" over this program: the Run value and the approval `02` followed by eleven zero bytes. */
const installed = (registry: LoginRegistry): void => registry.seedInstaller(WIN_PROGRAM);

describe('the launch argument', () => {
  it('is exactly --hidden among the arguments, not the program\'s own name and not after --', () => {
    expect(isHiddenStart(['AIM.exe', '--hidden'])).toBe(true);
    expect(isHiddenStart(['aim', '--no-sandbox', '--hidden', '--other'])).toBe(true);
    expect(isHiddenStart(['AIM.exe'])).toBe(false);
    expect(isHiddenStart(['--hidden'])).toBe(false);
    expect(isHiddenStart(['AIM.exe', '--hiddenly'])).toBe(false);
    expect(isHiddenStart(['AIM.exe', '--', '--hidden'])).toBe(false);
    expect(isHiddenStart(['AIM.exe', '--hidden', '--', 'file'])).toBe(true);
  });

  it('is not a hidden start when the launch also says --quit: quitting wins', () => {
    expect(isHiddenStart(['AIM.exe', '--hidden', '--quit'])).toBe(false);
    expect(isHiddenStart(['AIM.exe', '--quit', '--hidden'])).toBe(false);
  });
});

describe('Windows: the per-user start entry through Electron', () => {
  it('on: one call with the program\'s own path, --hidden, the constant name and the entry enabled; the Run value is the program in quotes and --hidden, and no approval is left', async () => {
    const { deps, login } = depsOf();
    await setAutostart(true, deps);
    expect(login.set).toHaveBeenCalledExactlyOnceWith({ openAtLogin: true, path: WIN_PROGRAM, args: ['--hidden'], name: 'io.github.hotdog-studio.aim', enabled: true });
    expect(ENTRY_NAME).toBe('io.github.hotdog-studio.aim');
    expect(login.registry.user.runValue(ENTRY_NAME)).toBe(lineOf(WIN_PROGRAM));
    expect(login.registry.user.approval(ENTRY_NAME)).toBeUndefined();
  });

  it('off: one call that removes both values of that name', async () => {
    const { deps, login } = depsOf(installed);
    await setAutostart(false, deps);
    expect(login.set).toHaveBeenCalledExactlyOnceWith({ openAtLogin: false, path: WIN_PROGRAM, args: ['--hidden'], name: 'io.github.hotdog-studio.aim' });
    expect(login.registry.user.runValue(ENTRY_NAME)).toBeUndefined();
    expect(login.registry.user.approval(ENTRY_NAME)).toBeUndefined();
  });

  it('off with no entry is not an error', async () => {
    const { deps, login } = depsOf();
    await expect(setAutostart(false, deps)).resolves.toBeUndefined();
    expect(login.registry.user.runValue(ENTRY_NAME)).toBeUndefined();
  });

  it('on over an entry for an older install replaces it by name: one value, for this program', async () => {
    const { deps, login } = depsOf((registry) => registry.seedInstaller(OLD_PROGRAM));
    await setAutostart(true, deps);
    expect(login.registry.user.runValue(ENTRY_NAME)).toBe(lineOf(WIN_PROGRAM));
    expect([...login.registry.user.run.values()]).toHaveLength(1);
    await expect(readAutostart(deps)).resolves.toBe('current');
  });

  it('on turns an entry the user had switched off in Task Manager on again', async () => {
    const { deps, login } = depsOf((registry) => {
      installed(registry);
      registry.user.writeApproval(ENTRY_NAME, APPROVED_DISABLED);
    });
    await setAutostart(true, deps);
    expect(login.registry.user.approval(ENTRY_NAME)).toBeUndefined();
    await expect(readAutostart(deps)).resolves.toBe('current');
  });

  it('a refusal of the system reaches the caller', async () => {
    const { deps, login } = depsOf();
    login.set.mockImplementation(() => {
      throw new Error('the registry refused');
    });
    await expect(setAutostart(true, deps)).rejects.toThrow('the registry refused');
  });
});

describe('the entry\'s name', () => {
  it('is the application id, the name Electron itself uses when none is given: one string with notify.ts\'s', () => {
    expect(ENTRY_NAME).toBe(APP_USER_MODEL_ID);
    expect(ENTRY_NAME).toBe('io.github.hotdog-studio.aim');
  });
});

describe('Windows: the entry the installer writes is the one AIM reads as its own (the defect of 1.19.20)', () => {
  /** The registry exactly as the installer leaves it (`installer.nsh`, "Start when I sign in" ticked): `"<program>" --hidden` and the approval `02` followed by eleven zero bytes. */
  it('reads as on, calls `set` never and leaves the approval\'s bytes as they were', async () => {
    const { deps, login } = depsOf(installed);
    expect(login.registry.user.runValue(ENTRY_NAME)).toBe(lineOf(WIN_PROGRAM));
    await expect(syncAutostart(deps)).resolves.toBe(true);
    await expect(autostartControl(deps).sync()).resolves.toBe(true);
    expect(login.set).not.toHaveBeenCalled();
    await expect(readAutostart(deps)).resolves.toBe('current');
    expect(login.registry.user.approval(ENTRY_NAME)).toEqual(APPROVED_ON);
    expect(login.registry.user.runValue(ENTRY_NAME)).toBe(lineOf(WIN_PROGRAM));
  });

  it('is listed by Electron with no arguments: --hidden is a switch to Chromium\'s parser, so the arguments are not what says an entry is current', () => {
    const { login } = depsOf(installed);
    const answer = login.get({ path: WIN_PROGRAM, args: ['--hidden'] });
    expect(answer.launchItems).toEqual([{ name: ENTRY_NAME, path: WIN_PROGRAM, args: [], scope: 'user', enabled: true }]);
    expect(answer.openAtLogin).toBe(true);
  });
});

describe('Windows: the state is read back after a change', () => {
  it('on that the system silently does not write is a refusal, and nothing is claimed', async () => {
    const { deps, login } = depsOf();
    login.registry.silent = true;
    await expect(setAutostart(true, deps)).rejects.toThrow(/did not keep the start entry/);
    expect(login.set).toHaveBeenCalledTimes(1);
    expect(login.registry.user.runValue(ENTRY_NAME)).toBeUndefined();
  });

  it('off that the system silently does not remove is a refusal', async () => {
    const { deps, login } = depsOf(installed);
    login.registry.silent = true;
    await expect(setAutostart(false, deps)).rejects.toThrow(/did not keep the start entry/);
    expect(login.registry.user.runValue(ENTRY_NAME)).toBe(lineOf(WIN_PROGRAM));
  });

  it('on over a switched-off entry that stays switched off is a refusal', async () => {
    const { deps, login } = depsOf((registry) => {
      installed(registry);
      registry.user.writeApproval(ENTRY_NAME, APPROVED_DISABLED);
    });
    login.registry.silent = true;
    await expect(setAutostart(true, deps)).rejects.toThrow(/did not keep the start entry/);
  });

  it('the control\'s apply refuses the same way', async () => {
    const { deps, login } = depsOf();
    login.registry.silent = true;
    await expect(autostartControl(deps).apply(true)).rejects.toThrow(/did not keep/);
  });

  it('a change that worked reads back as it was asked, on and off', async () => {
    const { deps } = depsOf();
    await expect(setAutostart(true, deps)).resolves.toBeUndefined();
    await expect(readAutostart(deps)).resolves.toBe('current');
    await expect(setAutostart(false, deps)).resolves.toBeUndefined();
    await expect(readAutostart(deps)).resolves.toBe('absent');
  });

  it.each([
    ['the entry the installer writes', (registry: LoginRegistry) => installed(registry), 'current', true],
    ['the entry the installer writes, with an approval of all zero bytes (also enabled)', (registry: LoginRegistry) => {
      installed(registry);
      registry.user.writeApproval(ENTRY_NAME, new Uint8Array(12));
    }, 'current', true],
    ['an entry of this program with no approval value', (registry: LoginRegistry) => registry.user.writeRun(ENTRY_NAME, lineOf(WIN_PROGRAM)), 'current', true],
    ['an entry for this program without --hidden', (registry: LoginRegistry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM}"`), 'stale', true],
    ['an entry for this program with other arguments', (registry: LoginRegistry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM}" --hidden --extra`), 'stale', true],
    ['an entry for this program in other case (listed, and not the text Electron formats)', (registry: LoginRegistry) => registry.user.writeRun(ENTRY_NAME, lineOf(WIN_PROGRAM.toUpperCase())), 'stale', true],
    ['an entry for this program with --hidden before a quoted argument', (registry: LoginRegistry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM}" "--hidden"`), 'stale', true],
    ['an entry switched off in Task Manager (03)', (registry: LoginRegistry) => {
      installed(registry);
      registry.user.writeApproval(ENTRY_NAME, APPROVED_DISABLED);
    }, 'disabled', false],
    ['an entry switched off in the system\'s settings (06)', (registry: LoginRegistry) => {
      installed(registry);
      registry.user.writeApproval(ENTRY_NAME, APPROVED_OFF_SETTINGS);
    }, 'disabled', false],
    ['no entry', () => undefined, 'absent', false],
  ] as const)('the rows: %s', async (_name, seed, state, real) => {
    const { deps, login } = depsOf(seed);
    await expect(readAutostart(deps)).resolves.toBe(state);
    await expect(autostartControl(deps).read()).resolves.toBe(real);
    expect(login.set).not.toHaveBeenCalled();
  });
});

describe('Windows: an entry under AIM\'s name for another program (an older install, a zip that was moved)', () => {
  const other = (registry: LoginRegistry): void => registry.seedInstaller(OLD_PROGRAM);
  const otherOff = (registry: LoginRegistry): void => {
    other(registry);
    registry.user.writeApproval(ENTRY_NAME, APPROVED_DISABLED);
  };

  it.each([
    ['one that is on', other],
    ['one the user switched off', otherOff],
  ])('%s is not listed by Electron, so the switch reads as off and NOTHING is written or deleted at a start', async (_name, seed) => {
    const { deps, login } = depsOf(seed);
    const before = [login.registry.user.runValue(ENTRY_NAME), login.registry.user.approval(ENTRY_NAME)];
    await expect(readAutostart(deps)).resolves.toBe('absent');
    await expect(syncAutostart(deps)).resolves.toBe(false);
    await expect(autostartControl(deps).sync()).resolves.toBe(false);
    await expect(autostartControl(deps).read()).resolves.toBe(false);
    expect(login.set).not.toHaveBeenCalled();
    expect([login.registry.user.runValue(ENTRY_NAME), login.registry.user.approval(ENTRY_NAME)]).toEqual(before);
  });

  it('turning the switch on writes the entry by name, which replaces it, and the read-back sees it', async () => {
    const { deps, login } = depsOf(other);
    await setAutostart(true, deps);
    expect(login.registry.user.runValue(ENTRY_NAME)).toBe(lineOf(WIN_PROGRAM));
    expect(login.registry.user.approval(ENTRY_NAME)).toBeUndefined();
    await expect(readAutostart(deps)).resolves.toBe('current');
  });

  it('turning it off removes it by name whether or not it was seen', async () => {
    const { deps, login } = depsOf(other);
    await expect(setAutostart(false, deps)).resolves.toBeUndefined();
    expect(login.registry.user.runValue(ENTRY_NAME)).toBeUndefined();
    expect(login.registry.user.approval(ENTRY_NAME)).toBeUndefined();
  });
});

/** What `autostartFor` is told besides the launch's own: a Windows launch has no AppImage and builds no Linux control. */
const onWindows = {
  platform: 'win32',
  appImage: undefined,
  linux: (): AutostartControl => {
    throw new Error('a Windows launch builds no Linux control');
  },
} as const;

describe('the choice between the real entry and an unpackaged run', () => {
  it('a packaged app gets the real control over its entry', async () => {
    const say = vi.fn();
    const { deps, login } = depsOf();
    const control = autostartFor({ ...onWindows, packaged: true, deps, say });
    await control.apply(true);
    expect(login.registry.user.runValue(ENTRY_NAME)).toBe(lineOf(WIN_PROGRAM));
    await expect(control.sync()).resolves.toBe(true);
    expect(say).not.toHaveBeenCalled();
  });

  it('an unpackaged run gets the one that writes nothing and says why', async () => {
    const say = vi.fn();
    const { deps, login } = depsOf();
    const control = autostartFor({ ...onWindows, packaged: false, deps, say });
    await control.apply(true);
    await expect(control.sync()).resolves.toBeUndefined();
    await expect(control.read()).resolves.toBeUndefined();
    expect(say).toHaveBeenCalledExactlyOnceWith(UNPACKAGED_NOTE);
    expect(login.set).not.toHaveBeenCalled();
  });

  describe('on Linux', () => {
    const APP_IMAGE = '/home/José Müller/AIM apps/AIM-1.20.1-linux-x86_64.AppImage';
    const fake = (): AutostartControl => ({ sync: () => Promise.resolve(true), apply: () => Promise.resolve(), read: () => Promise.resolve(true) });
    const onLinux = (appImage: string | undefined, packaged = true) => {
      const say = vi.fn();
      const { deps, login } = depsOf();
      const made = vi.fn<(appImage: string) => AutostartControl>(() => fake());
      const control = autostartFor({ platform: 'linux', packaged, appImage, linux: made, deps, say });
      return { control, say, made, login };
    };

    it('a packaged AppImage gets the control over its entry file, made for the AppImage and not for the running program', async () => {
      const { control, say, made, login } = onLinux(APP_IMAGE);
      await expect(control.sync()).resolves.toBe(true);
      expect(made).toHaveBeenCalledExactlyOnceWith(APP_IMAGE);
      expect(say).not.toHaveBeenCalled();
      expect(login.get).not.toHaveBeenCalled();
      expect(login.set).not.toHaveBeenCalled();
    });

    it.each([undefined, '', 'AIM.AppImage'])('a launch without an absolute AppImage (%j) writes nothing and says there is no AppImage, never that AIM runs in a clone', async (appImage) => {
      const { control, say, made } = onLinux(appImage);
      await control.apply(true);
      await expect(control.sync()).resolves.toBeUndefined();
      await expect(control.read()).resolves.toBeUndefined();
      expect(made).not.toHaveBeenCalled();
      expect(say).toHaveBeenCalledExactlyOnceWith(NO_APPIMAGE_NOTE);
      expect(NO_APPIMAGE_NOTE).toMatch(/AppImage/);
      expect(NO_APPIMAGE_NOTE).not.toMatch(/electron \./);
    });

    it('an unpackaged run says it runs unpackaged, whatever the environment holds', async () => {
      const { control, say, made } = onLinux(APP_IMAGE, false);
      await expect(control.sync()).resolves.toBeUndefined();
      expect(made).not.toHaveBeenCalled();
      expect(say).toHaveBeenCalledExactlyOnceWith(UNPACKAGED_NOTE);
    });
  });
});

describe('the real state wins at each start', () => {
  it('no entry of ours reads as off', async () => {
    const { deps, login } = depsOf();
    await expect(readAutostart(deps)).resolves.toBe('absent');
    await expect(syncAutostart(deps)).resolves.toBe(false);
    expect(login.set).not.toHaveBeenCalled();
  });

  it.each([
    ['without --hidden', (registry: LoginRegistry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM}"`)],
    ['with other arguments', (registry: LoginRegistry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM}" --hidden --extra`)],
    ['in other case', (registry: LoginRegistry) => registry.user.writeRun(ENTRY_NAME, lineOf(WIN_PROGRAM.toLowerCase()))],
  ])('an entry for this program that is not the one AIM writes (%s) is replaced once, reads as on, and is the one AIM writes after', async (_name, seed) => {
    const { deps, login } = depsOf((registry) => {
      installed(registry);
      seed(registry);
    });
    await expect(readAutostart(deps)).resolves.toBe('stale');
    await expect(syncAutostart(deps)).resolves.toBe(true);
    expect(login.set).toHaveBeenCalledExactlyOnceWith({ openAtLogin: true, path: WIN_PROGRAM, args: ['--hidden'], name: ENTRY_NAME, enabled: true });
    await expect(readAutostart(deps)).resolves.toBe('current');
    expect(login.registry.user.runValue(ENTRY_NAME)).toBe(lineOf(WIN_PROGRAM));
    expect(login.registry.user.approval(ENTRY_NAME)).toBeUndefined();
    login.set.mockClear();
    await expect(syncAutostart(deps)).resolves.toBe(true);
    expect(login.set).not.toHaveBeenCalled();
  });

  it('an entry the user switched off with the system\'s own means reads as off, and is left as the user made it', async () => {
    for (const bytes of [APPROVED_DISABLED, APPROVED_OFF_SETTINGS]) {
      const { deps, login } = depsOf((registry) => {
        installed(registry);
        registry.user.writeApproval(ENTRY_NAME, bytes);
      });
      await expect(readAutostart(deps)).resolves.toBe('disabled');
      await expect(syncAutostart(deps)).resolves.toBe(false);
      expect(login.set).not.toHaveBeenCalled();
      expect(login.registry.user.approval(ENTRY_NAME)).toEqual(bytes);
      expect(login.registry.user.runValue(ENTRY_NAME)).toBe(lineOf(WIN_PROGRAM));
    }
  });

  it('turning the switch on afterwards enables the entry again', async () => {
    const { deps } = depsOf((registry) => {
      installed(registry);
      registry.user.writeApproval(ENTRY_NAME, APPROVED_DISABLED);
    });
    await setAutostart(true, deps);
    await expect(readAutostart(deps)).resolves.toBe('current');
  });

  it('a state that cannot be read changes nothing and the failure reaches the caller', async () => {
    const { deps, login } = depsOf((registry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM}"`));
    login.get.mockImplementation(() => {
      throw new Error('the registry cannot be read');
    });
    await expect(syncAutostart(deps)).rejects.toThrow(/cannot be read/);
    expect(login.set).not.toHaveBeenCalled();
  });

  it('a replacement the system refuses reaches the caller', async () => {
    const { deps, login } = depsOf((registry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM}"`));
    login.set.mockImplementation(() => {
      throw new Error('the registry refused');
    });
    await expect(syncAutostart(deps)).rejects.toThrow(/refused/);
  });

  it('a replacement the system silently does not keep reaches the caller: it is not read back as the one AIM writes', async () => {
    const { deps, login } = depsOf((registry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM}"`));
    login.registry.silent = true;
    await expect(syncAutostart(deps)).rejects.toThrow(/did not keep the start entry: it reads stale/);
  });

  it('reads the entry by the system\'s own call, never by a registry of the test\'s own making', async () => {
    const { deps, login } = depsOf(installed);
    await readAutostart(deps);
    expect(login.get).toHaveBeenCalledExactlyOnceWith({ path: WIN_PROGRAM, args: ['--hidden'] });
  });

  it('the control is the same two calls over the real entry', async () => {
    const { deps } = depsOf((registry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM}"`));
    const control = autostartControl(deps);
    await expect(control.sync()).resolves.toBe(true);
    await control.apply(false);
    await expect(readAutostart(deps)).resolves.toBe('absent');
  });
});

describe('Windows reads only its own entry', () => {
  it('ignores a value of another name for this program, and one of the machine scope', async () => {
    const { deps } = depsOf((registry) => {
      registry.user.writeRun('Other', lineOf(WIN_PROGRAM));
      registry.machine.writeRun(ENTRY_NAME, lineOf(WIN_PROGRAM));
    });
    await expect(readAutostart(deps)).resolves.toBe('absent');
  });

  it('lists a value for this program in other case (Electron compares the program without case) and the state is stale: its text is not the one Electron formats', async () => {
    const { deps } = depsOf((registry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM.toUpperCase()}" --hidden`));
    await expect(readAutostart(deps)).resolves.toBe('stale');
  });

  it('an entry with more arguments than --hidden is not the one AIM wrote', async () => {
    const { deps } = depsOf((registry) => registry.user.writeRun(ENTRY_NAME, `"${WIN_PROGRAM}" --hidden extra`));
    await expect(readAutostart(deps)).resolves.toBe('stale');
  });
});

describe('an unpackaged run', () => {
  it('writes nothing, reads nothing, and says why once', async () => {
    const say = vi.fn();
    const control = unpackagedControl(say);
    await expect(control.sync()).resolves.toBeUndefined();
    await expect(control.sync()).resolves.toBeUndefined();
    await expect(control.apply(true)).resolves.toBeUndefined();
    await expect(control.apply(false)).resolves.toBeUndefined();
    expect(say).toHaveBeenCalledExactlyOnceWith(UNPACKAGED_NOTE);
    expect(UNPACKAGED_NOTE).toMatch(/unpackaged/);
  });

  it('says the reason it is given, once', async () => {
    const say = vi.fn();
    const control = unpackagedControl(say, 'no AppImage');
    await control.sync();
    await control.sync();
    expect(say).toHaveBeenCalledExactlyOnceWith('no AppImage');
  });
});

describe('the test\'s fake of Electron\'s two calls does what the sources say', () => {
  const listed = (line: string, path = WIN_PROGRAM) => {
    const registry = createLoginRegistry({ appId: APP_USER_MODEL_ID });
    registry.user.writeRun('x', line);
    return registry.get({ path, args: [] }).launchItems;
  };

  it('keeps every switch out of args, in each of its three prefixes, and keeps the plain arguments', () => {
    expect(listed(`"${WIN_PROGRAM}" --hidden`)[0]?.args).toEqual([]);
    expect(listed(`"${WIN_PROGRAM}" -hidden /hidden --a=b`)[0]?.args).toEqual([]);
    expect(listed(`"${WIN_PROGRAM}" --hidden arg1 "two words"`)[0]?.args).toEqual(['arg1', 'two words']);
    expect(listed(`"${WIN_PROGRAM}" -- --hidden`)[0]?.args).toEqual(['--hidden']);
  });

  it('lists a value only when its program is the path asked about: quotes stripped, no case, slashes as they are', () => {
    expect(listed(`"${WIN_PROGRAM.toLowerCase()}" --hidden`, `"${WIN_PROGRAM}"`)).toHaveLength(1);
    expect(listed(`"${OLD_PROGRAM}" --hidden`)).toHaveLength(0);
    expect(listed(`"${WIN_PROGRAM.replaceAll('\\', '/')}" --hidden`)).toHaveLength(0);
    expect(listed(WIN_PROGRAM)).toHaveLength(0);
  });

  it('reads the approval\'s bytes as a C string of the first bytes: "" or "\\x02" is enabled, 03 and 06 are not, no value is', () => {
    const enabledAfter = (bytes: Uint8Array | undefined) => {
      const registry = createLoginRegistry({ appId: APP_USER_MODEL_ID });
      registry.user.writeRun(ENTRY_NAME, lineOf(WIN_PROGRAM));
      if (bytes !== undefined) registry.user.writeApproval(ENTRY_NAME, bytes);
      return registry.get({ path: WIN_PROGRAM, args: ['--hidden'] }).launchItems[0]?.enabled;
    };
    expect(enabledAfter(undefined)).toBe(true);
    expect(enabledAfter(new Uint8Array(12))).toBe(true);
    expect(enabledAfter(APPROVED_ON)).toBe(true);
    expect(enabledAfter(APPROVED_DISABLED)).toBe(false);
    expect(enabledAfter(APPROVED_OFF_SETTINGS)).toBe(false);
    expect(enabledAfter(Uint8Array.from([2, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
  });

  it('answers openAtLogin by the exact text under the application id: a value of another name never', () => {
    const registry = createLoginRegistry({ appId: APP_USER_MODEL_ID });
    registry.user.writeRun('Other', lineOf(WIN_PROGRAM));
    expect(registry.get({ path: WIN_PROGRAM, args: ['--hidden'] }).openAtLogin).toBe(false);
    registry.user.writeRun(APP_USER_MODEL_ID, lineOf(WIN_PROGRAM));
    expect(registry.get({ path: WIN_PROGRAM, args: ['--hidden'] }).openAtLogin).toBe(true);
    expect(registry.get({ path: WIN_PROGRAM, args: [] }).openAtLogin).toBe(false);
    expect(registry.get({ path: WIN_PROGRAM, args: ['--hidden', 'x'] }).openAtLogin).toBe(false);
  });

  it('writes an argument with a space, a backslash or a quote as CommandLineToArgvW wants, and leaves a plain one', () => {
    const registry = createLoginRegistry({ appId: APP_USER_MODEL_ID });
    registry.set({ openAtLogin: true, path: WIN_PROGRAM, args: ['--hidden', 'a b', 'c\\', 'say "x"'], name: 'n' });
    expect(registry.user.runValue('N')).toBe(`"${WIN_PROGRAM}" --hidden "a b" "c\\\\" "say \\"x\\""`);
  });

  it('enabled false writes 03 and eleven zero bytes, enabled true or absent deletes the approval, off deletes both', () => {
    const registry = createLoginRegistry({ appId: APP_USER_MODEL_ID });
    registry.set({ openAtLogin: true, path: WIN_PROGRAM, args: ['--hidden'], name: 'n', enabled: false });
    expect(registry.user.approval('n')).toEqual(APPROVED_DISABLED);
    registry.set({ openAtLogin: true, path: WIN_PROGRAM, args: ['--hidden'], name: 'n' });
    expect(registry.user.approval('n')).toBeUndefined();
    registry.user.writeApproval('n', APPROVED_ON);
    registry.set({ openAtLogin: false, path: WIN_PROGRAM, args: ['--hidden'], name: 'n' });
    expect([registry.user.runValue('n'), registry.user.approval('n')]).toEqual([undefined, undefined]);
  });
});

describe('the argument constant', () => {
  it('is --hidden', () => {
    expect(HIDDEN_ARGUMENT).toBe('--hidden');
  });
});
