// The shell and the applications-menu entry: the start makes the entry follow the settings and the AppImage (after the start entry), the page's switch makes it follow
// the switch before the setting is saved, and a refusal leaves the settings as they were. The shell, its server and window and the menu entry's control are the
// fakes of shell-harness.ts.
import { describe, expect, it, vi } from 'vitest';
import { SettingsRefusedError } from './ipc.ts';
import type { MenuEntryControl, MenuEntrySettings } from './menu-entry-linux.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { MENU_ENTRY_REFUSED } from './texts.ts';
import { flush, harness, running } from '../test/shell-harness.ts';
import type { Options } from '../test/shell-harness.ts';
import type { MenuEntryKind } from './bridge.ts';

/** A menu entry's control whose answers the test decides. */
function fakeMenuEntry(answer: { kind?: MenuEntryKind; settings?: MenuEntrySettings; reconcileFails?: Error; setFails?: Error } = {}) {
  const reconcile = vi.fn((given: MenuEntrySettings) => {
    if (answer.reconcileFails !== undefined) return Promise.reject(answer.reconcileFails);
    return Promise.resolve({ kind: answer.kind ?? 'own', settings: answer.settings ?? given });
  });
  const set = vi.fn<MenuEntryControl['set']>(() => (answer.setFails === undefined ? Promise.resolve() : Promise.reject(answer.setFails)));
  const kind = vi.fn(() => Promise.resolve(answer.kind ?? 'own'));
  const control: MenuEntryControl = { reconcile, set, kind, repoint: vi.fn() };
  return { control, reconcile, set, kind };
}

const linux = (extra: Options = {}): Options => ({ platform: 'linux', ...extra });

describe('the start', () => {
  it('reconciles the menu entry with the settings the file had, after the start entry was read', async () => {
    const menu = fakeMenuEntry();
    const h = await running(linux({ menuEntry: menu.control, autostart: { entry: false } }));
    expect(menu.reconcile).toHaveBeenCalledExactlyOnceWith({ menuEntry: true, menuEntryWritten: false });
    expect(menu.reconcile.mock.invocationCallOrder[0]).toBeGreaterThan(h.autostart.sync.mock.invocationCallOrder[0] ?? Infinity);
  });

  it('saves what the reconcile answers when it changed the settings: a first start writes the entry and says so', async () => {
    const menu = fakeMenuEntry({ settings: { menuEntry: true, menuEntryWritten: true } });
    const h = await running(linux({ menuEntry: menu.control }));
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, menuEntry: true, menuEntryWritten: true });
  });

  it('saves the switch off when the entry was deleted by hand', async () => {
    const menu = fakeMenuEntry({ settings: { menuEntry: false, menuEntryWritten: true } });
    const h = await running(linux({ menuEntry: menu.control, saved: { ...DEFAULT_SETTINGS, menuEntry: true, menuEntryWritten: true } }));
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, menuEntry: false, menuEntryWritten: true });
  });

  it('writes no settings when the reconcile changed none', async () => {
    const menu = fakeMenuEntry();
    const h = await running(linux({ menuEntry: menu.control, saved: { ...DEFAULT_SETTINGS, menuEntry: true, menuEntryWritten: true } }));
    expect(h.writeSettings).not.toHaveBeenCalled();
  });

  it('logs a menu entry that cannot be made and goes on with the start, the settings as they were', async () => {
    const menu = fakeMenuEntry({ reconcileFails: new Error('EACCES: permission denied') });
    const h = await running(linux({ menuEntry: menu.control }));
    expect(h.shell.state()).toBe('running');
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'EACCES: permission denied' }));
    expect(h.file()).toEqual(DEFAULT_SETTINGS);
  });

  it('does not undo a switch the page changed while the reconcile ran', async () => {
    const gate = Promise.withResolvers<void>();
    const menu = fakeMenuEntry({ settings: { menuEntry: true, menuEntryWritten: true } });
    menu.reconcile.mockImplementation(async (given) => {
      await gate.promise;
      return { kind: 'own', settings: { ...given, menuEntryWritten: true } };
    });
    const h = harness(linux({ menuEntry: menu.control, saved: { ...DEFAULT_SETTINGS, menuEntry: true, menuEntryWritten: false } }));
    const started = h.shell.start();
    await flush();
    await h.pageSettings().update({ menuEntry: false });
    gate.resolve();
    await flush();
    h.server.up();
    await started;
    await flush();
    expect(h.file().menuEntry).toBe(false);
  });

  it('with no menu entry (Windows, or no AppImage) writes nothing about it', async () => {
    const h = await running({});
    expect(h.file()).toEqual(DEFAULT_SETTINGS);
    expect(h.writeSettings).not.toHaveBeenCalled();
  });
});

describe('the page\'s switch', () => {
  it('turned off removes the entry first, then saves the switch, leaving the mark that AIM wrote it', async () => {
    const menu = fakeMenuEntry();
    const h = await running(linux({ menuEntry: menu.control, saved: { ...DEFAULT_SETTINGS, menuEntry: true, menuEntryWritten: true } }));
    const next = await h.pageSettings().update({ menuEntry: false });
    expect(menu.set).toHaveBeenCalledExactlyOnceWith(false);
    expect(menu.set.mock.invocationCallOrder[0]).toBeLessThan(h.writeSettings.mock.invocationCallOrder[0] ?? 0);
    expect(next).toMatchObject({ menuEntry: false, menuEntryWritten: true });
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, menuEntry: false, menuEntryWritten: true });
  });

  it('turned on writes the entry first, then saves the switch with the mark that AIM wrote it', async () => {
    const menu = fakeMenuEntry();
    const h = await running(linux({ menuEntry: menu.control, saved: { ...DEFAULT_SETTINGS, menuEntry: false, menuEntryWritten: false } }));
    const next = await h.pageSettings().update({ menuEntry: true });
    expect(menu.set).toHaveBeenCalledExactlyOnceWith(true);
    expect(next).toMatchObject({ menuEntry: true, menuEntryWritten: true });
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, menuEntry: true, menuEntryWritten: true });
  });

  it('a refusal leaves the settings as they were, tells the page the shell\'s sentence and logs the system\'s message', async () => {
    const menu = fakeMenuEntry({ setFails: new Error('EACCES: permission denied') });
    const h = await running(linux({ menuEntry: menu.control }));
    const writes = h.writeSettings.mock.calls.length;
    const refused = await h.pageSettings().update({ menuEntry: false }).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(SettingsRefusedError);
    expect((refused as Error).message).toBe(MENU_ENTRY_REFUSED);
    expect(h.writeSettings.mock.calls).toHaveLength(writes);
    expect(h.file().menuEntry).toBe(true);
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'EACCES: permission denied' }));
  });

  it('a patch without the menu entry never asks it for anything', async () => {
    const menu = fakeMenuEntry();
    const h = await running(linux({ menuEntry: menu.control }));
    await h.pageSettings().update({ openOnCard: false });
    expect(menu.set).not.toHaveBeenCalled();
  });

  it('with no menu entry control (Windows, or no AppImage) the patch is saved as it is, with no written mark', async () => {
    const h = await running({});
    await expect(h.pageSettings().update({ menuEntry: false })).resolves.toMatchObject({ menuEntry: false, menuEntryWritten: false });
    expect(h.file()).toEqual({ ...DEFAULT_SETTINGS, menuEntry: false });
  });

  it('a read of the settings carries the two menu keys', async () => {
    const h = await running(linux({ saved: { ...DEFAULT_SETTINGS, menuEntry: false, menuEntryWritten: true } }));
    await expect(h.pageSettings().read()).resolves.toMatchObject({ menuEntry: false, menuEntryWritten: true });
  });
});
