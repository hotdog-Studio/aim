import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_FILE_NAME,
  ENTRY_NAME,
  HIDDEN_ARGUMENT,
  UNPACKAGED_NOTE,
  autostartControl,
  autostartFor,
  desktopFilePath,
  desktopFileText,
  execValue,
  isHiddenStart,
  nodeFs,
  readAutostart,
  setAutostart,
  syncAutostart,
  unpackagedControl,
} from './autostart.ts';
import type { AutostartDeps, AutostartFs, LaunchItem, LoginItemChange } from './autostart.ts';
import { APP_USER_MODEL_ID } from './notify.ts';
import type { DesktopPlatform } from './paths.ts';

const WIN_PROGRAM = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\AIM.exe`;
const LINUX_PROGRAM = '/opt/AIM/aim';
const programOf = (platform: DesktopPlatform): string => (platform === 'win32' ? WIN_PROGRAM : LINUX_PROGRAM);
const DESKTOP_FILE = '/home/anna/.config/autostart/aim.desktop';

/**
 * How the real `getLoginItemSettings({ path, args }).launchItems` lists the Run key is not stated by Electron's type file, so the fake has both readings:
 * `all` (reading A): every start entry of the user, whatever its path; `matching` (reading B): only the entries whose program is the queried `path`.
 */
type Reading = 'all' | 'matching';

/** The program of a registry entry as Windows compares it: no quotes, one kind of separator, no case. */
const programKey = (file: string): string => file.replaceAll('"', '').replaceAll('/', '\\').toLowerCase();
const sameProgram = (a: string, b: string): boolean => programKey(a) === programKey(b);

/** Electron's two login-item calls over a list of registry entries: setting one replaces the entry of that name, as the registry does. `silent` makes `set` do nothing, as a locked key may. */
function fakeLogin(entries: LaunchItem[] = [], reading: Reading = 'all') {
  const items = [...entries];
  const state = { silent: false };
  const set = vi.fn((change: LoginItemChange) => {
    if (state.silent) return;
    const at = items.findIndex((item) => item.name === change.name && item.scope === 'user');
    if (at !== -1) items.splice(at, 1);
    if (change.openAtLogin) items.push({ name: change.name, path: change.path, args: change.args, scope: 'user', enabled: change.enabled ?? true });
  });
  const get = vi.fn((options: { path: string; args: string[] }) => ({
    launchItems: items.filter((item) => reading === 'all' || sameProgram(item.path, options.path)).map((item) => ({ ...item })),
  }));
  return { set, get, items, state };
}

/** A file system in memory; one call can be made to fail. */
function memoryFs(files: Record<string, string> = {}) {
  const held = new Map(Object.entries(files));
  const folders: string[] = [];
  const fails: { readFile?: Error; writeFile?: Error; mkdir?: Error; rm?: Error } = {};
  const fs = {
    readFile: vi.fn((file: string) => (fails.readFile === undefined ? Promise.resolve(held.get(file)) : Promise.reject(fails.readFile))),
    writeFile: vi.fn((file: string, text: string) => {
      if (fails.writeFile !== undefined) return Promise.reject(fails.writeFile);
      held.set(file, text);
      return Promise.resolve();
    }),
    mkdir: vi.fn((folder: string) => {
      if (fails.mkdir !== undefined) return Promise.reject(fails.mkdir);
      folders.push(folder);
      return Promise.resolve();
    }),
    rm: vi.fn((file: string) => {
      if (fails.rm !== undefined) return Promise.reject(fails.rm);
      held.delete(file);
      return Promise.resolve();
    }),
  } satisfies AutostartFs;
  return { fs, held, folders, fails };
}

function depsOf(platform: DesktopPlatform, options: { entries?: LaunchItem[]; files?: Record<string, string>; env?: NodeJS.ProcessEnv; reading?: Reading } = {}) {
  const login = fakeLogin(options.entries, options.reading);
  const files = memoryFs(options.files);
  const deps: AutostartDeps = {
    login: { set: login.set, get: login.get },
    fs: files.fs,
    env: options.env ?? {},
    home: '/home/anna',
    program: programOf(platform),
  };
  return { deps, login, files };
}

const winEntry = (change: Partial<LaunchItem> = {}): LaunchItem => ({ name: ENTRY_NAME, path: WIN_PROGRAM, args: [HIDDEN_ARGUMENT], scope: 'user', enabled: true, ...change });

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

describe('the Linux file\'s place', () => {
  it('is autostart/aim.desktop in ~/.config when XDG_CONFIG_HOME is not set', () => {
    expect(desktopFilePath({}, '/home/anna')).toBe(DESKTOP_FILE);
    expect(desktopFilePath({ XDG_CONFIG_HOME: '' }, '/home/anna')).toBe(DESKTOP_FILE);
  });

  it('is in XDG_CONFIG_HOME when that is an absolute path', () => {
    expect(desktopFilePath({ XDG_CONFIG_HOME: '/data/anna-config' }, '/home/anna')).toBe('/data/anna-config/autostart/aim.desktop');
  });

  it('ignores a relative XDG_CONFIG_HOME, as the base directory rule says', () => {
    expect(desktopFilePath({ XDG_CONFIG_HOME: 'config' }, '/home/anna')).toBe(DESKTOP_FILE);
    expect(desktopFilePath({ XDG_CONFIG_HOME: '~/config' }, '/home/anna')).toBe(DESKTOP_FILE);
  });

  it('takes the home from HOME first and the system\'s own answer when the environment has none; with neither it throws', () => {
    expect(desktopFilePath({ HOME: '/home/other' }, '/home/anna')).toBe('/home/other/.config/autostart/aim.desktop');
    expect(desktopFilePath({}, '/home/anna')).toBe(DESKTOP_FILE);
    expect(() => desktopFilePath({}, '')).toThrow(/home folder/);
  });
});

describe('the Linux file\'s content', () => {
  it('is exactly this, with LF line ends and one at the end', () => {
    expect(desktopFileText('/opt/AIM/aim')).toBe(
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=AIM',
        'Exec="/opt/AIM/aim" --hidden',
        'TryExec=/opt/AIM/aim',
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n'),
    );
    expect(desktopFileText('/opt/AIM/aim')).not.toContain('\r');
  });

  // The specification's "The Exec key": quoted, `"` `` ` `` `$` `\` escaped inside the quotes, `%` doubled; and its general string escape, which doubles
  // every backslash again (a literal backslash in a path is four in the file).
  it.each([
    ['a space', '/opt/my app/aim', 'Exec="/opt/my app/aim" --hidden', 'TryExec=/opt/my app/aim'],
    ['a double quote', '/opt/a"b/aim', 'Exec="/opt/a\\\\"b/aim" --hidden', 'TryExec=/opt/a"b/aim'],
    ['a dollar sign', '/opt/a$b/aim', 'Exec="/opt/a\\\\$b/aim" --hidden', 'TryExec=/opt/a$b/aim'],
    ['a backquote', '/opt/a`b/aim', 'Exec="/opt/a\\\\`b/aim" --hidden', 'TryExec=/opt/a`b/aim'],
    ['a backslash', '/opt/a\\b/aim', 'Exec="/opt/a\\\\\\\\b/aim" --hidden', 'TryExec=/opt/a\\\\b/aim'],
    ['a percent sign', '/opt/50%/aim', 'Exec="/opt/50%%/aim" --hidden', 'TryExec=/opt/50%/aim'],
  ])('a path with %s is quoted and escaped, and TryExec only has the string escapes', (_name, program, exec, tryExec) => {
    const lines = desktopFileText(program).split('\n');
    expect(lines).toContain(exec);
    expect(lines).toContain(tryExec);
    expect(lines).toHaveLength(8);
  });

  it('escapes a new line and a tab in a path as the specification does, so a path cannot add a line to the file', () => {
    const text = desktopFileText('/opt/a\nExec=/bin/evil\tb/aim');
    expect(text.split('\n')).toHaveLength(8);
    expect(text).toContain(String.raw`TryExec=/opt/a\nExec=/bin/evil\tb/aim`);
    expect(execValue('/opt/a\nb')).toBe(String.raw`"/opt/a\nb" --hidden`);
  });
});

describe('Windows: the per-user start entry through Electron', () => {
  it('on: one call with the program\'s own path, --hidden, the constant name and the entry enabled', async () => {
    const { deps, login } = depsOf('win32');
    await setAutostart(true, 'win32', deps);
    expect(login.set).toHaveBeenCalledExactlyOnceWith({ openAtLogin: true, path: WIN_PROGRAM, args: ['--hidden'], name: 'io.github.hotdog-studio.aim', enabled: true });
    expect(ENTRY_NAME).toBe('io.github.hotdog-studio.aim');
  });

  it('off: one call that removes the entry of that name', async () => {
    const { deps, login } = depsOf('win32', { entries: [winEntry()] });
    await setAutostart(false, 'win32', deps);
    expect(login.set).toHaveBeenCalledExactlyOnceWith({ openAtLogin: false, path: WIN_PROGRAM, args: ['--hidden'], name: 'io.github.hotdog-studio.aim' });
    expect(login.items).toEqual([]);
  });

  it('off with no entry is not an error', async () => {
    const { deps, login } = depsOf('win32');
    await expect(setAutostart(false, 'win32', deps)).resolves.toBeUndefined();
    expect(login.items).toEqual([]);
  });

  it('on over an entry for an older install replaces it: one entry, for this program', async () => {
    const { deps, login } = depsOf('win32', { entries: [winEntry({ path: String.raw`C:\Old\AIM\AIM.exe` })] });
    await setAutostart(true, 'win32', deps);
    expect(login.items).toEqual([winEntry()]);
  });

  it('on turns an entry the user had switched off in Task Manager on again', async () => {
    const { deps, login } = depsOf('win32', { entries: [winEntry({ enabled: false })] });
    await setAutostart(true, 'win32', deps);
    expect(login.items).toEqual([winEntry({ enabled: true })]);
  });

  it('writes no file and makes no folder, and a refusal of the system reaches the caller', async () => {
    const { deps, login, files } = depsOf('win32');
    login.set.mockImplementation(() => {
      throw new Error('the registry refused');
    });
    await expect(setAutostart(true, 'win32', deps)).rejects.toThrow('the registry refused');
    expect(files.fs.writeFile).not.toHaveBeenCalled();
    expect(files.fs.mkdir).not.toHaveBeenCalled();
  });
});

describe('the entry\'s name', () => {
  it('is the application id, the name Electron itself uses when none is given: one string with notify.ts\'s', () => {
    expect(ENTRY_NAME).toBe(APP_USER_MODEL_ID);
    expect(ENTRY_NAME).toBe('io.github.hotdog-studio.aim');
  });
});

describe.each<Reading>(['all', 'matching'])('Windows: the state is read back after a change (reading %s of the registry)', (reading) => {
  const ours = (): LaunchItem[] => [winEntry()];

  it('on that the system silently does not write is a refusal, and nothing is claimed', async () => {
    const { deps, login } = depsOf('win32', { reading });
    login.state.silent = true;
    await expect(setAutostart(true, 'win32', deps)).rejects.toThrow(/did not keep the start entry/);
    expect(login.set).toHaveBeenCalledTimes(1);
    expect(login.items).toEqual([]);
  });

  it('off that the system silently does not remove is a refusal', async () => {
    const { deps, login } = depsOf('win32', { reading, entries: ours() });
    login.state.silent = true;
    await expect(setAutostart(false, 'win32', deps)).rejects.toThrow(/did not keep the start entry/);
    expect(login.items).toEqual(ours());
  });

  it('on over a switched-off entry that stays switched off is a refusal', async () => {
    const { deps, login } = depsOf('win32', { reading, entries: [winEntry({ enabled: false })] });
    login.state.silent = true;
    await expect(setAutostart(true, 'win32', deps)).rejects.toThrow(/did not keep the start entry/);
  });

  it('the control\'s apply refuses the same way', async () => {
    const { deps, login } = depsOf('win32', { reading });
    login.state.silent = true;
    await expect(autostartControl('win32', deps).apply(true)).rejects.toThrow(/did not keep/);
  });

  it('a change that worked reads back as it was asked, on and off', async () => {
    const { deps } = depsOf('win32', { reading });
    await expect(setAutostart(true, 'win32', deps)).resolves.toBeUndefined();
    await expect(readAutostart('win32', deps)).resolves.toBe('current');
    await expect(setAutostart(false, 'win32', deps)).resolves.toBeUndefined();
    await expect(readAutostart('win32', deps)).resolves.toBe('absent');
  });

  it.each([
    ['an entry for this program with --hidden', () => [winEntry()], 'current', true],
    ['an entry for this program without --hidden', () => [winEntry({ args: [] })], 'stale', true],
    ['an entry switched off in Task Manager', () => [winEntry({ enabled: false })], 'disabled', false],
    ['no entry', () => [], 'absent', false],
  ] as const)('the rows both readings agree on: %s', async (_name, entries, state, real) => {
    const { deps, login } = depsOf('win32', { reading, entries: entries() });
    await expect(readAutostart('win32', deps)).resolves.toBe(state);
    await expect(autostartControl('win32', deps).read()).resolves.toBe(real);
    expect(login.set).not.toHaveBeenCalled();
  });
});

describe('Windows: the two readings of the registry, and the rows where they differ', () => {
  const OLD = String.raw`C:\Old\AIM\AIM.exe`;

  it('reading A (every start entry is listed): an entry of ours for another program is seen, and replaced at a start', async () => {
    const { deps, login } = depsOf('win32', { reading: 'all', entries: [winEntry({ path: OLD })] });
    await expect(readAutostart('win32', deps)).resolves.toBe('stale');
    await expect(syncAutostart('win32', deps)).resolves.toBe(true);
    expect(login.items).toEqual([winEntry()]);
  });

  it('reading A: one switched off for another program is read as off, and left alone', async () => {
    const entry = winEntry({ path: OLD, enabled: false });
    const { deps, login } = depsOf('win32', { reading: 'all', entries: [entry] });
    await expect(syncAutostart('win32', deps)).resolves.toBe(false);
    expect(login.set).not.toHaveBeenCalled();
    expect(login.items).toEqual([entry]);
  });

  it.each([
    ['one for another program', winEntry({ path: OLD })],
    ['one for another program that the user switched off', winEntry({ path: OLD, enabled: false })],
  ])('reading B (only entries for the queried program are listed): %s cannot be seen, so the switch reads off and NOTHING is written or deleted at a start', async (_name, entry) => {
    const { deps, login } = depsOf('win32', { reading: 'matching', entries: [entry] });
    await expect(readAutostart('win32', deps)).resolves.toBe('absent');
    await expect(syncAutostart('win32', deps)).resolves.toBe(false);
    await expect(autostartControl('win32', deps).sync()).resolves.toBe(false);
    expect(login.set).not.toHaveBeenCalled();
    expect(login.items).toEqual([entry]);
  });

  it('reading B: turning the switch on writes the entry by name, which replaces the unseen one, and the read-back sees it', async () => {
    const { deps, login } = depsOf('win32', { reading: 'matching', entries: [winEntry({ path: OLD })] });
    await setAutostart(true, 'win32', deps);
    expect(login.items).toEqual([winEntry()]);
    await expect(readAutostart('win32', deps)).resolves.toBe('current');
  });

  it('reading B: turning it off removes the entry by name whether or not it was seen', async () => {
    const { deps, login } = depsOf('win32', { reading: 'matching', entries: [winEntry({ path: OLD })] });
    await expect(setAutostart(false, 'win32', deps)).resolves.toBeUndefined();
    expect(login.items).toEqual([]);
  });
});

describe('what the switch really is, read without changing anything', () => {
  it.each<DesktopPlatform>(['win32', 'linux'])('is on for an entry that is there, current or for another program, and off for none or one switched off (%s)', async (platform) => {
    const other = platform === 'win32' ? [winEntry({ path: String.raw`C:\Old\AIM\AIM.exe` })] : [];
    const files: Record<string, string> = platform === 'linux' ? { [DESKTOP_FILE]: desktopFileText('/opt/old/aim') } : {};
    const stale = depsOf(platform, { entries: other, files });
    await expect(autostartControl(platform, stale.deps).read()).resolves.toBe(true);
    expect(stale.login.set).not.toHaveBeenCalled();
    expect(stale.files.fs.writeFile).not.toHaveBeenCalled();
    const none = depsOf(platform);
    await expect(autostartControl(platform, none.deps).read()).resolves.toBe(false);
    const off = platform === 'win32' ? depsOf(platform, { entries: [winEntry({ enabled: false })] }) : depsOf(platform, { files: { [DESKTOP_FILE]: `${desktopFileText(LINUX_PROGRAM)}Hidden=true\n` } });
    await expect(autostartControl(platform, off.deps).read()).resolves.toBe(false);
  });
});

describe('the choice between the real entry and an unpackaged run', () => {
  it('a packaged app gets the real control over its entry', async () => {
    const say = vi.fn();
    const { deps, login } = depsOf('win32');
    const control = autostartFor({ packaged: true, platform: 'win32', deps, say });
    await control.apply(true);
    expect(login.items).toEqual([winEntry()]);
    await expect(control.sync()).resolves.toBe(true);
    expect(say).not.toHaveBeenCalled();
  });

  it('an unpackaged run gets the one that writes nothing and says why', async () => {
    const say = vi.fn();
    const { deps, login, files } = depsOf('linux');
    const control = autostartFor({ packaged: false, platform: 'linux', deps, say });
    await control.apply(true);
    await expect(control.sync()).resolves.toBeUndefined();
    await expect(control.read()).resolves.toBeUndefined();
    expect(say).toHaveBeenCalledExactlyOnceWith(UNPACKAGED_NOTE);
    expect(login.set).not.toHaveBeenCalled();
    expect(files.fs.writeFile).not.toHaveBeenCalled();
  });
});

describe('Linux: the desktop file', () => {
  it('on: makes the folder and writes the exact text', async () => {
    const { deps, files, login } = depsOf('linux');
    await setAutostart(true, 'linux', deps);
    expect(files.folders).toEqual(['/home/anna/.config/autostart']);
    expect(files.held.get(DESKTOP_FILE)).toBe(desktopFileText(LINUX_PROGRAM));
    expect(login.set).not.toHaveBeenCalled();
  });

  it('on twice leaves the one file, the same', async () => {
    const { deps, files } = depsOf('linux');
    await setAutostart(true, 'linux', deps);
    await setAutostart(true, 'linux', deps);
    expect([...files.held.keys()]).toEqual([DESKTOP_FILE]);
    expect(files.held.get(DESKTOP_FILE)).toBe(desktopFileText(LINUX_PROGRAM));
  });

  it('on over a file for an older install replaces it by one for this program', async () => {
    const { deps, files } = depsOf('linux', { files: { [DESKTOP_FILE]: desktopFileText('/opt/old/aim') } });
    await setAutostart(true, 'linux', deps);
    expect(files.held.get(DESKTOP_FILE)).toBe(desktopFileText(LINUX_PROGRAM));
  });

  it('on over a file the desktop had switched off makes it a fresh, enabled one', async () => {
    const off = `${desktopFileText(LINUX_PROGRAM)}Hidden=true\n`;
    const { deps, files } = depsOf('linux', { files: { [DESKTOP_FILE]: off } });
    await setAutostart(true, 'linux', deps);
    expect(files.held.get(DESKTOP_FILE)).toBe(desktopFileText(LINUX_PROGRAM));
  });

  it('off: removes the file; a file that is not there is not an error', async () => {
    const { deps, files } = depsOf('linux', { files: { [DESKTOP_FILE]: desktopFileText(LINUX_PROGRAM) } });
    await setAutostart(false, 'linux', deps);
    expect(files.held.size).toBe(0);
    await expect(setAutostart(false, 'linux', deps)).resolves.toBeUndefined();
  });

  it('writes in XDG_CONFIG_HOME when that is absolute', async () => {
    const { deps, files } = depsOf('linux', { env: { XDG_CONFIG_HOME: '/data/cfg' } });
    await setAutostart(true, 'linux', deps);
    expect([...files.held.keys()]).toEqual(['/data/cfg/autostart/aim.desktop']);
    expect(files.folders).toEqual(['/data/cfg/autostart']);
  });

  it('a folder or a file that cannot be written reaches the caller', async () => {
    const a = depsOf('linux');
    a.files.fails.mkdir = new Error('read-only file system');
    await expect(setAutostart(true, 'linux', a.deps)).rejects.toThrow('read-only file system');
    const b = depsOf('linux');
    b.files.fails.writeFile = new Error('disk full');
    await expect(setAutostart(true, 'linux', b.deps)).rejects.toThrow('disk full');
    const c = depsOf('linux', { files: { [DESKTOP_FILE]: 'x' } });
    c.files.fails.rm = new Error('permission denied');
    await expect(setAutostart(false, 'linux', c.deps)).rejects.toThrow('permission denied');
  });
});

describe.each<DesktopPlatform>(['win32', 'linux'])('the real state wins at each start (%s)', (platform) => {
  const program = programOf(platform);
  /** The system as `state` describes it, built for this platform. */
  function system(state: 'absent' | 'current' | 'other-path' | 'no-hidden' | 'switched-off' | 'switched-off-other-path' | 'garbage') {
    if (platform === 'win32') {
      const entries: Record<typeof state, LaunchItem[]> = {
        absent: [],
        current: [winEntry()],
        'other-path': [winEntry({ path: String.raw`C:\Old\AIM\AIM.exe` })],
        'no-hidden': [winEntry({ args: [] })],
        'switched-off': [winEntry({ enabled: false })],
        'switched-off-other-path': [winEntry({ enabled: false, path: String.raw`C:\Old\AIM\AIM.exe` })],
        garbage: [],
      };
      return depsOf(platform, { entries: entries[state] });
    }
    const files: Record<typeof state, Record<string, string>> = {
      absent: {},
      current: { [DESKTOP_FILE]: desktopFileText(program) },
      'other-path': { [DESKTOP_FILE]: desktopFileText('/opt/old/aim') },
      'no-hidden': { [DESKTOP_FILE]: desktopFileText(program).replace(' --hidden', '') },
      'switched-off': { [DESKTOP_FILE]: `${desktopFileText(program)}Hidden=true\n` },
      'switched-off-other-path': { [DESKTOP_FILE]: `${desktopFileText('/opt/old/aim').replace('X-GNOME-Autostart-enabled=true', 'X-GNOME-Autostart-enabled=false')}` },
      garbage: { [DESKTOP_FILE]: 'this is not a desktop file\n' },
    };
    return depsOf(platform, { files: files[state] });
  }
  /** Whether anything was changed in the system. */
  const touched = (s: ReturnType<typeof system>): boolean => s.login.set.mock.calls.length > 0 || s.files.fs.writeFile.mock.calls.length > 0 || s.files.fs.rm.mock.calls.length > 0;

  it('no entry of ours reads as off', async () => {
    const s = system('absent');
    await expect(readAutostart(platform, s.deps)).resolves.toBe('absent');
    await expect(syncAutostart(platform, s.deps)).resolves.toBe(false);
    expect(touched(s)).toBe(false);
  });

  it('an entry for this program with --hidden, enabled, reads as on and is left alone', async () => {
    const s = system('current');
    await expect(readAutostart(platform, s.deps)).resolves.toBe('current');
    await expect(syncAutostart(platform, s.deps)).resolves.toBe(true);
    expect(touched(s)).toBe(false);
  });

  it.each(['other-path', 'no-hidden'] as const)('an entry that is for another program or lacks --hidden (%s) is replaced by one for this program, and reads as on', async (state) => {
    const s = system(state);
    await expect(readAutostart(platform, s.deps)).resolves.toBe('stale');
    await expect(syncAutostart(platform, s.deps)).resolves.toBe(true);
    await expect(readAutostart(platform, s.deps)).resolves.toBe('current');
    if (platform === 'win32') expect(s.login.items).toEqual([winEntry()]);
    else expect(s.files.held.get(DESKTOP_FILE)).toBe(desktopFileText(program));
  });

  it.each(['switched-off', 'switched-off-other-path'] as const)('an entry the user switched off with the system\'s own means (%s) reads as off, and is left as the user made it', async (state) => {
    const s = system(state);
    const before = platform === 'win32' ? JSON.stringify(s.login.items) : s.files.held.get(DESKTOP_FILE);
    await expect(readAutostart(platform, s.deps)).resolves.toBe('disabled');
    await expect(syncAutostart(platform, s.deps)).resolves.toBe(false);
    expect(touched(s)).toBe(false);
    expect(platform === 'win32' ? JSON.stringify(s.login.items) : s.files.held.get(DESKTOP_FILE)).toBe(before);
  });

  it('turning the switch on afterwards enables the entry again', async () => {
    const s = system('switched-off');
    await setAutostart(true, platform, s.deps);
    await expect(readAutostart(platform, s.deps)).resolves.toBe('current');
  });

  it('a state that cannot be read changes nothing and the failure reaches the caller', async () => {
    const s = system('other-path');
    if (platform === 'win32') {
      s.login.get.mockImplementation(() => {
        throw new Error('the registry cannot be read');
      });
    } else {
      s.files.fails.readFile = new Error('permission denied');
    }
    await expect(syncAutostart(platform, s.deps)).rejects.toThrow(/cannot be read|permission denied/);
    expect(touched(s)).toBe(false);
  });

  it('a replacement the system refuses reaches the caller', async () => {
    const s = system('other-path');
    if (platform === 'win32') {
      s.login.set.mockImplementation(() => {
        throw new Error('the registry refused');
      });
    } else {
      s.files.fails.writeFile = new Error('disk full');
    }
    await expect(syncAutostart(platform, s.deps)).rejects.toThrow(/refused|disk full/);
  });

  it('reads the entry by the system\'s own call and file, never by a registry or file of the test\'s own making', async () => {
    const s = system('current');
    await readAutostart(platform, s.deps);
    if (platform === 'win32') expect(s.login.get).toHaveBeenCalledExactlyOnceWith({ path: WIN_PROGRAM, args: ['--hidden'] });
    else expect(s.files.fs.readFile).toHaveBeenCalledExactlyOnceWith(DESKTOP_FILE);
  });

  it('the control is the same two calls over the real entry', async () => {
    const s = system('other-path');
    const control = autostartControl(platform, s.deps);
    await expect(control.sync()).resolves.toBe(true);
    await control.apply(false);
    await expect(readAutostart(platform, s.deps)).resolves.toBe('absent');
  });
});

describe('Windows reads only its own entry', () => {
  it('ignores an entry of another name, another program\'s entry and one of the machine scope', async () => {
    const { deps } = depsOf('win32', { entries: [winEntry({ name: 'Other' }), winEntry({ scope: 'machine' })] });
    await expect(readAutostart('win32', deps)).resolves.toBe('absent');
  });

  it('compares the program as Windows does: no case, either slash, quotes ignored', async () => {
    const { deps } = depsOf('win32', { entries: [winEntry({ path: `"${WIN_PROGRAM.toUpperCase().replaceAll('\\', '/')}"` })] });
    await expect(readAutostart('win32', deps)).resolves.toBe('current');
  });

  it('an entry with more arguments than --hidden is not the one AIM wrote', async () => {
    const { deps } = depsOf('win32', { entries: [winEntry({ args: ['--hidden', '--extra'] })] });
    await expect(readAutostart('win32', deps)).resolves.toBe('stale');
  });
});

describe('Linux reads the file as a desktop file', () => {
  it('Hidden=true and X-GNOME-Autostart-enabled=false in the entry group switch it off; the same in another group do not', async () => {
    const other = `${desktopFileText(LINUX_PROGRAM)}[Desktop Action x]\nHidden=true\nX-GNOME-Autostart-enabled=false\n`;
    const { deps } = depsOf('linux', { files: { [DESKTOP_FILE]: other } });
    await expect(readAutostart('linux', deps)).resolves.toBe('current');
    const gnome = depsOf('linux', { files: { [DESKTOP_FILE]: desktopFileText(LINUX_PROGRAM).replace('enabled=true', 'enabled=false') } });
    await expect(readAutostart('linux', gnome.deps)).resolves.toBe('disabled');
  });

  it('keys a desktop adds (a delay, a comment, a localized name) do not make an entry for this program stale', async () => {
    const text = `# written by GNOME Tweaks\n${desktopFileText(LINUX_PROGRAM)}X-GNOME-Autostart-Delay=5\nName[de]=AIM\n`;
    const { deps, files } = depsOf('linux', { files: { [DESKTOP_FILE]: text } });
    await expect(syncAutostart('linux', deps)).resolves.toBe(true);
    expect(files.fs.writeFile).not.toHaveBeenCalled();
  });

  it('Windows line ends in the file do not matter to the reading', async () => {
    const { deps } = depsOf('linux', { files: { [DESKTOP_FILE]: desktopFileText(LINUX_PROGRAM).replaceAll('\n', '\r\n') } });
    await expect(readAutostart('linux', deps)).resolves.toBe('current');
  });

  it('a file with no [Desktop Entry] group is not an entry of ours that works: it is replaced', async () => {
    const { deps, files } = depsOf('linux', { files: { [DESKTOP_FILE]: 'this is not a desktop file\n' } });
    await expect(syncAutostart('linux', deps)).resolves.toBe(true);
    expect(files.held.get(DESKTOP_FILE)).toBe(desktopFileText(LINUX_PROGRAM));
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
});

describe('the real file system, in a temporary folder', () => {
  const folders: string[] = [];
  const temporary = (): string => {
    const folder = mkdtempSync(path.join(tmpdir(), 'aim-autostart-'));
    folders.push(folder);
    return folder;
  };
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  it('on writes ~/.config/autostart/aim.desktop with the exact text and off removes it', async () => {
    const home = temporary();
    const deps: AutostartDeps = { login: fakeLogin(), fs: nodeFs, env: {}, home, program: LINUX_PROGRAM };
    const file = desktopFilePath({}, home);
    await setAutostart(true, 'linux', deps);
    expect(readFileSync(file, 'utf8')).toBe(desktopFileText(LINUX_PROGRAM));
    await expect(readAutostart('linux', deps)).resolves.toBe('current');
    await setAutostart(false, 'linux', deps);
    await expect(readAutostart('linux', deps)).resolves.toBe('absent');
    await expect(setAutostart(false, 'linux', deps)).resolves.toBeUndefined();
  });

  it('an entry pointing at an older install is replaced, in a folder that already holds other autostart files', async () => {
    const home = temporary();
    const file = desktopFilePath({}, home);
    await mkdir(path.dirname(file), { recursive: true });
    writeFileSync(file, desktopFileText('/opt/old/aim'));
    writeFileSync(path.join(path.dirname(file), 'other.desktop'), 'x');
    const deps: AutostartDeps = { login: fakeLogin(), fs: nodeFs, env: {}, home, program: LINUX_PROGRAM };
    await expect(syncAutostart('linux', deps)).resolves.toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(desktopFileText(LINUX_PROGRAM));
    expect(readFileSync(path.join(path.dirname(file), 'other.desktop'), 'utf8')).toBe('x');
  });

  it('reads a file that is not there as none and any other failure as a failure', async () => {
    const folder = temporary();
    await expect(nodeFs.readFile(path.join(folder, 'nothing.desktop'))).resolves.toBeUndefined();
    await expect(nodeFs.readFile(folder)).rejects.toThrow();
    await expect(nodeFs.rm(path.join(folder, 'nothing.desktop'))).resolves.toBeUndefined();
  });

  it('keeps the file name as a constant of the module', () => {
    expect(DESKTOP_FILE_NAME).toBe('aim.desktop');
  });
});
