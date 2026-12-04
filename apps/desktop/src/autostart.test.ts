import { describe, expect, it, vi } from 'vitest';
import {
  ENTRY_NAME,
  HIDDEN_ARGUMENT,
  UNPACKAGED_NOTE,
  autostartControl,
  autostartFor,
  isHiddenStart,
  readAutostart,
  setAutostart,
  syncAutostart,
  unpackagedControl,
} from './autostart.ts';
import type { AutostartDeps, LaunchItem, LoginItemChange } from './autostart.ts';
import { APP_USER_MODEL_ID } from './notify.ts';

const WIN_PROGRAM = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\AIM.exe`;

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

function depsOf(options: { entries?: LaunchItem[]; reading?: Reading } = {}) {
  const login = fakeLogin(options.entries, options.reading);
  const deps: AutostartDeps = { login: { set: login.set, get: login.get }, program: WIN_PROGRAM };
  return { deps, login };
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

describe('Windows: the per-user start entry through Electron', () => {
  it('on: one call with the program\'s own path, --hidden, the constant name and the entry enabled', async () => {
    const { deps, login } = depsOf();
    await setAutostart(true, deps);
    expect(login.set).toHaveBeenCalledExactlyOnceWith({ openAtLogin: true, path: WIN_PROGRAM, args: ['--hidden'], name: 'io.github.hotdog-studio.aim', enabled: true });
    expect(ENTRY_NAME).toBe('io.github.hotdog-studio.aim');
  });

  it('off: one call that removes the entry of that name', async () => {
    const { deps, login } = depsOf({ entries: [winEntry()] });
    await setAutostart(false, deps);
    expect(login.set).toHaveBeenCalledExactlyOnceWith({ openAtLogin: false, path: WIN_PROGRAM, args: ['--hidden'], name: 'io.github.hotdog-studio.aim' });
    expect(login.items).toEqual([]);
  });

  it('off with no entry is not an error', async () => {
    const { deps, login } = depsOf();
    await expect(setAutostart(false, deps)).resolves.toBeUndefined();
    expect(login.items).toEqual([]);
  });

  it('on over an entry for an older install replaces it: one entry, for this program', async () => {
    const { deps, login } = depsOf({ entries: [winEntry({ path: String.raw`C:\Old\AIM\AIM.exe` })] });
    await setAutostart(true, deps);
    expect(login.items).toEqual([winEntry()]);
  });

  it('on turns an entry the user had switched off in Task Manager on again', async () => {
    const { deps, login } = depsOf({ entries: [winEntry({ enabled: false })] });
    await setAutostart(true, deps);
    expect(login.items).toEqual([winEntry({ enabled: true })]);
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

describe.each<Reading>(['all', 'matching'])('Windows: the state is read back after a change (reading %s of the registry)', (reading) => {
  const ours = (): LaunchItem[] => [winEntry()];

  it('on that the system silently does not write is a refusal, and nothing is claimed', async () => {
    const { deps, login } = depsOf({ reading });
    login.state.silent = true;
    await expect(setAutostart(true, deps)).rejects.toThrow(/did not keep the start entry/);
    expect(login.set).toHaveBeenCalledTimes(1);
    expect(login.items).toEqual([]);
  });

  it('off that the system silently does not remove is a refusal', async () => {
    const { deps, login } = depsOf({ reading, entries: ours() });
    login.state.silent = true;
    await expect(setAutostart(false, deps)).rejects.toThrow(/did not keep the start entry/);
    expect(login.items).toEqual(ours());
  });

  it('on over a switched-off entry that stays switched off is a refusal', async () => {
    const { deps, login } = depsOf({ reading, entries: [winEntry({ enabled: false })] });
    login.state.silent = true;
    await expect(setAutostart(true, deps)).rejects.toThrow(/did not keep the start entry/);
  });

  it('the control\'s apply refuses the same way', async () => {
    const { deps, login } = depsOf({ reading });
    login.state.silent = true;
    await expect(autostartControl(deps).apply(true)).rejects.toThrow(/did not keep/);
  });

  it('a change that worked reads back as it was asked, on and off', async () => {
    const { deps } = depsOf({ reading });
    await expect(setAutostart(true, deps)).resolves.toBeUndefined();
    await expect(readAutostart(deps)).resolves.toBe('current');
    await expect(setAutostart(false, deps)).resolves.toBeUndefined();
    await expect(readAutostart(deps)).resolves.toBe('absent');
  });

  it.each([
    ['an entry for this program with --hidden', () => [winEntry()], 'current', true],
    ['an entry for this program without --hidden', () => [winEntry({ args: [] })], 'stale', true],
    ['an entry switched off in Task Manager', () => [winEntry({ enabled: false })], 'disabled', false],
    ['no entry', () => [], 'absent', false],
  ] as const)('the rows both readings agree on: %s', async (_name, entries, state, real) => {
    const { deps, login } = depsOf({ reading, entries: entries() });
    await expect(readAutostart(deps)).resolves.toBe(state);
    await expect(autostartControl(deps).read()).resolves.toBe(real);
    expect(login.set).not.toHaveBeenCalled();
  });
});

describe('Windows: the two readings of the registry, and the rows where they differ', () => {
  const OLD = String.raw`C:\Old\AIM\AIM.exe`;

  it('reading A (every start entry is listed): an entry of ours for another program is seen, and replaced at a start', async () => {
    const { deps, login } = depsOf({ reading: 'all', entries: [winEntry({ path: OLD })] });
    await expect(readAutostart(deps)).resolves.toBe('stale');
    await expect(syncAutostart(deps)).resolves.toBe(true);
    expect(login.items).toEqual([winEntry()]);
  });

  it('reading A: one switched off for another program is read as off, and left alone', async () => {
    const entry = winEntry({ path: OLD, enabled: false });
    const { deps, login } = depsOf({ reading: 'all', entries: [entry] });
    await expect(syncAutostart(deps)).resolves.toBe(false);
    expect(login.set).not.toHaveBeenCalled();
    expect(login.items).toEqual([entry]);
  });

  it.each([
    ['one for another program', winEntry({ path: OLD })],
    ['one for another program that the user switched off', winEntry({ path: OLD, enabled: false })],
  ])('reading B (only entries for the queried program are listed): %s cannot be seen, so the switch reads off and NOTHING is written or deleted at a start', async (_name, entry) => {
    const { deps, login } = depsOf({ reading: 'matching', entries: [entry] });
    await expect(readAutostart(deps)).resolves.toBe('absent');
    await expect(syncAutostart(deps)).resolves.toBe(false);
    await expect(autostartControl(deps).sync()).resolves.toBe(false);
    expect(login.set).not.toHaveBeenCalled();
    expect(login.items).toEqual([entry]);
  });

  it('reading B: turning the switch on writes the entry by name, which replaces the unseen one, and the read-back sees it', async () => {
    const { deps, login } = depsOf({ reading: 'matching', entries: [winEntry({ path: OLD })] });
    await setAutostart(true, deps);
    expect(login.items).toEqual([winEntry()]);
    await expect(readAutostart(deps)).resolves.toBe('current');
  });

  it('reading B: turning it off removes the entry by name whether or not it was seen', async () => {
    const { deps, login } = depsOf({ reading: 'matching', entries: [winEntry({ path: OLD })] });
    await expect(setAutostart(false, deps)).resolves.toBeUndefined();
    expect(login.items).toEqual([]);
  });
});

describe('what the switch really is, read without changing anything', () => {
  it('is on for an entry that is there, current or for another program, and off for none or one switched off', async () => {
    const stale = depsOf({ entries: [winEntry({ path: String.raw`C:\Old\AIM\AIM.exe` })] });
    await expect(autostartControl(stale.deps).read()).resolves.toBe(true);
    expect(stale.login.set).not.toHaveBeenCalled();
    const none = depsOf();
    await expect(autostartControl(none.deps).read()).resolves.toBe(false);
    const off = depsOf({ entries: [winEntry({ enabled: false })] });
    await expect(autostartControl(off.deps).read()).resolves.toBe(false);
  });
});

describe('the choice between the real entry and an unpackaged run', () => {
  it('a packaged app gets the real control over its entry', async () => {
    const say = vi.fn();
    const { deps, login } = depsOf();
    const control = autostartFor({ packaged: true, deps, say });
    await control.apply(true);
    expect(login.items).toEqual([winEntry()]);
    await expect(control.sync()).resolves.toBe(true);
    expect(say).not.toHaveBeenCalled();
  });

  it('an unpackaged run gets the one that writes nothing and says why', async () => {
    const say = vi.fn();
    const { deps, login } = depsOf();
    const control = autostartFor({ packaged: false, deps, say });
    await control.apply(true);
    await expect(control.sync()).resolves.toBeUndefined();
    await expect(control.read()).resolves.toBeUndefined();
    expect(say).toHaveBeenCalledExactlyOnceWith(UNPACKAGED_NOTE);
    expect(login.set).not.toHaveBeenCalled();
  });
});

describe('the real state wins at each start', () => {
  /** The system as `state` describes it. */
  function system(state: 'absent' | 'current' | 'other-path' | 'no-hidden' | 'switched-off' | 'switched-off-other-path') {
    const entries: Record<typeof state, LaunchItem[]> = {
      absent: [],
      current: [winEntry()],
      'other-path': [winEntry({ path: String.raw`C:\Old\AIM\AIM.exe` })],
      'no-hidden': [winEntry({ args: [] })],
      'switched-off': [winEntry({ enabled: false })],
      'switched-off-other-path': [winEntry({ enabled: false, path: String.raw`C:\Old\AIM\AIM.exe` })],
    };
    return depsOf({ entries: entries[state] });
  }
  /** Whether anything was changed in the system. */
  const touched = (s: ReturnType<typeof system>): boolean => s.login.set.mock.calls.length > 0;

  it('no entry of ours reads as off', async () => {
    const s = system('absent');
    await expect(readAutostart(s.deps)).resolves.toBe('absent');
    await expect(syncAutostart(s.deps)).resolves.toBe(false);
    expect(touched(s)).toBe(false);
  });

  it('an entry for this program with --hidden, enabled, reads as on and is left alone', async () => {
    const s = system('current');
    await expect(readAutostart(s.deps)).resolves.toBe('current');
    await expect(syncAutostart(s.deps)).resolves.toBe(true);
    expect(touched(s)).toBe(false);
  });

  it.each(['other-path', 'no-hidden'] as const)('an entry that is for another program or lacks --hidden (%s) is replaced by one for this program, and reads as on', async (state) => {
    const s = system(state);
    await expect(readAutostart(s.deps)).resolves.toBe('stale');
    await expect(syncAutostart(s.deps)).resolves.toBe(true);
    await expect(readAutostart(s.deps)).resolves.toBe('current');
    expect(s.login.items).toEqual([winEntry()]);
  });

  it.each(['switched-off', 'switched-off-other-path'] as const)('an entry the user switched off with the system\'s own means (%s) reads as off, and is left as the user made it', async (state) => {
    const s = system(state);
    const before = JSON.stringify(s.login.items);
    await expect(readAutostart(s.deps)).resolves.toBe('disabled');
    await expect(syncAutostart(s.deps)).resolves.toBe(false);
    expect(touched(s)).toBe(false);
    expect(JSON.stringify(s.login.items)).toBe(before);
  });

  it('turning the switch on afterwards enables the entry again', async () => {
    const s = system('switched-off');
    await setAutostart(true, s.deps);
    await expect(readAutostart(s.deps)).resolves.toBe('current');
  });

  it('a state that cannot be read changes nothing and the failure reaches the caller', async () => {
    const s = system('other-path');
    s.login.get.mockImplementation(() => {
      throw new Error('the registry cannot be read');
    });
    await expect(syncAutostart(s.deps)).rejects.toThrow(/cannot be read/);
    expect(touched(s)).toBe(false);
  });

  it('a replacement the system refuses reaches the caller', async () => {
    const s = system('other-path');
    s.login.set.mockImplementation(() => {
      throw new Error('the registry refused');
    });
    await expect(syncAutostart(s.deps)).rejects.toThrow(/refused/);
  });

  it('reads the entry by the system\'s own call, never by a registry of the test\'s own making', async () => {
    const s = system('current');
    await readAutostart(s.deps);
    expect(s.login.get).toHaveBeenCalledExactlyOnceWith({ path: WIN_PROGRAM, args: ['--hidden'] });
  });

  it('the control is the same two calls over the real entry', async () => {
    const s = system('other-path');
    const control = autostartControl(s.deps);
    await expect(control.sync()).resolves.toBe(true);
    await control.apply(false);
    await expect(readAutostart(s.deps)).resolves.toBe('absent');
  });
});

describe('Windows reads only its own entry', () => {
  it('ignores an entry of another name, another program\'s entry and one of the machine scope', async () => {
    const { deps } = depsOf({ entries: [winEntry({ name: 'Other' }), winEntry({ scope: 'machine' })] });
    await expect(readAutostart(deps)).resolves.toBe('absent');
  });

  it('compares the program as Windows does: no case, either slash, quotes ignored', async () => {
    const { deps } = depsOf({ entries: [winEntry({ path: `"${WIN_PROGRAM.toUpperCase().replaceAll('\\', '/')}"` })] });
    await expect(readAutostart(deps)).resolves.toBe('current');
  });

  it('an entry with more arguments than --hidden is not the one AIM wrote', async () => {
    const { deps } = depsOf({ entries: [winEntry({ args: ['--hidden', '--extra'] })] });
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
});
