// The follower over the real control and a registry that does what Electron 45.3.4's login-item calls do (test/login-registry.ts): the start's read of the entry the installer writes.
import { describe, expect, it, vi } from 'vitest';
import { autostartControl, ENTRY_NAME } from './autostart.ts';
import type { AutostartDeps, LoginItemChange } from './autostart.ts';
import { createAutostartFollow } from './autostart-follow.ts';
import { APP_USER_MODEL_ID } from './notify.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import type { DesktopSettings } from './settings.ts';
import { createSettingsStore } from './settings-store.ts';
import { APPROVED_ON, createLoginRegistry } from '../test/login-registry.ts';

const PROGRAM = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\AIM.exe`;

/** The follower over a settings file held in memory (`file.current`) and the registry as `seed` leaves it. */
function world(seed: (registry: ReturnType<typeof createLoginRegistry>) => void, saved: DesktopSettings = { ...DEFAULT_SETTINGS, startAtSignIn: false }) {
  const registry = createLoginRegistry({ appId: APP_USER_MODEL_ID });
  seed(registry);
  const set = vi.fn((change: LoginItemChange) => registry.set(change));
  const deps: AutostartDeps = { login: { set, get: (options) => registry.get(options) }, program: PROGRAM };
  const file = { current: saved };
  const writes = vi.fn();
  const log = vi.fn();
  const store = createSettingsStore({
    read: () => Promise.resolve({ ...file.current }),
    write: (next) => {
      file.current = { ...next };
      writes(next);
      return Promise.resolve();
    },
    log,
  });
  const follow = createAutostartFollow({ autostart: autostartControl(deps), store, log });
  return { registry, set, file, writes, log, store, follow };
}

describe('the start reads the entry the installer wrote', () => {
  it('the setting becomes startAtSignIn: true, nothing is logged, the entry is not written and its approval is left as it was', async () => {
    const w = world((registry) => registry.seedInstaller(PROGRAM));
    const read = await w.store.read();
    expect(read.startAtSignIn).toBe(false);
    await w.follow.reconcile(read);
    await w.follow.settled();
    expect(w.file.current.startAtSignIn).toBe(true);
    expect(w.log).not.toHaveBeenCalled();
    expect(w.set).not.toHaveBeenCalled();
    expect(w.registry.user.runValue(ENTRY_NAME)).toBe(`"${PROGRAM}" --hidden`);
    expect(w.registry.user.approval(ENTRY_NAME)).toEqual(APPROVED_ON);
  });

  it('a switch that says on and an entry that is there change nothing at all', async () => {
    const w = world((registry) => registry.seedInstaller(PROGRAM), { ...DEFAULT_SETTINGS, startAtSignIn: true });
    await w.follow.reconcile(await w.store.read());
    await w.follow.settled();
    expect(w.writes).not.toHaveBeenCalled();
    expect(w.set).not.toHaveBeenCalled();
  });

  it('an entry that is not the one AIM writes (no --hidden) is replaced once, and the setting says on', async () => {
    const w = world((registry) => registry.user.writeRun(APP_USER_MODEL_ID, `"${PROGRAM}"`));
    await w.follow.reconcile(await w.store.read());
    await w.follow.settled();
    expect(w.set).toHaveBeenCalledTimes(1);
    expect(w.file.current.startAtSignIn).toBe(true);
    expect(w.log).not.toHaveBeenCalled();
    expect(w.registry.user.runValue(ENTRY_NAME)).toBe(`"${PROGRAM}" --hidden`);
  });

  it('an entry under the name for another program reads as off: the setting says off and the entry is left', async () => {
    const w = world((registry) => registry.seedInstaller(String.raw`C:\Old\AIM\AIM.exe`), { ...DEFAULT_SETTINGS, startAtSignIn: true });
    await w.follow.reconcile(await w.store.read());
    await w.follow.settled();
    expect(w.file.current.startAtSignIn).toBe(false);
    expect(w.set).not.toHaveBeenCalled();
    expect(w.registry.user.runValue(ENTRY_NAME)).toBe(String.raw`"C:\Old\AIM\AIM.exe" --hidden`);
  });
});
