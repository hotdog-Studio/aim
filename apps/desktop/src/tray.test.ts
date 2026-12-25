import { describe, expect, it, vi } from 'vitest';
import type { DesktopPlatform } from './paths.ts';
import { canCheckForUpdates, createTray, trayIconFile } from './tray.ts';
import type { TrayActions, TrayMenuItem, TrayView } from './tray.ts';
import type { UpdateState } from './updates.ts';
import { TRAY_CHECK_FOR_UPDATES, TRAY_LOG_FOLDER, TRAY_OPEN, TRAY_OPEN_ON_CARD, TRAY_OTHER_DEVICES, TRAY_QUIT, TRAY_SHOW_WINDOW_AT_SIGN_IN, TRAY_START_AT_SIGN_IN, TRAY_TOOLTIP } from './texts.ts';

const WIN_ICONS = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons`;
const LINUX_ICONS = '/tmp/.mount_AIMa1b2c3/resources/icons';

interface Options {
  /** The system the tray is made for (default: Windows). */
  platform?: DesktopPlatform;
  view?: Partial<TrayView>;
  emptyIcon?: boolean;
  /** The unread picture is missing (an empty image), or loading it throws. */
  emptyUnread?: boolean;
  unreadThrows?: boolean;
  setImageThrows?: boolean;
  makeThrows?: boolean;
  actionThrows?: boolean;
}

/** A tray whose clicks the test makes: the menus it was given, the listeners it registered and every action asked. */
function harness(options: Options = {}) {
  const listeners = new Map<string, () => void>();
  const electronTray = {
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    on: vi.fn((event: string, listener: () => void) => {
      listeners.set(event, listener);
    }),
    setImage: vi.fn(),
    displayBalloon: vi.fn(),
    destroy: vi.fn(),
  };
  const menus: TrayMenuItem[][] = [];
  const view: TrayView = { status: 'Idle', startAtSignIn: false, showWindowAtSignIn: false, openOnCard: true, unread: false, update: { kind: 'idle' }, ...options.view };
  const failing = (): void => {
    if (options.actionThrows === true) throw new Error('the action failed');
  };
  const actions: TrayActions = {
    open: vi.fn(failing),
    otherDevices: vi.fn(failing),
    openLogFolder: vi.fn(async () => failing()),
    quit: vi.fn(async () => failing()),
    setSwitch: vi.fn(async () => failing()),
    checkForUpdates: vi.fn(async () => failing()),
    updateAction: vi.fn(async () => failing()),
  };
  const log = vi.fn();
  const loadIcon = vi.fn((file: string) => {
    const unread = file.includes('icon-unread');
    if (unread && options.unreadThrows === true) throw new Error('the unread picture cannot be read');
    return { file, isEmpty: () => (unread ? options.emptyUnread === true : options.emptyIcon === true) };
  });
  if (options.setImageThrows === true) {
    electronTray.setImage.mockImplementation(() => {
      throw new Error('the system refused the picture');
    });
  }
  const makeTray = vi.fn((image: { file: string }) => {
    if (options.makeThrows === true) throw new Error(`the system refuses a tray for ${image.file}`);
    return electronTray;
  });
  const buildMenu = vi.fn((template: TrayMenuItem[]) => {
    menus.push(template);
    return { template };
  });
  const platform = options.platform ?? 'win32';
  const handle = createTray({ platform, iconsDir: platform === 'win32' ? WIN_ICONS : LINUX_ICONS, loadIcon, makeTray, buildMenu, view: () => view, actions, log });
  return { handle, electronTray, listeners, menus, view, actions, log, loadIcon, makeTray, buildMenu, lastMenu: () => menus.at(-1) as TrayMenuItem[] };
}

/** The item of a menu with this label. */
const item = (menu: TrayMenuItem[], label: string): TrayMenuItem => {
  const found = menu.find((entry) => entry.label === label);
  if (found === undefined) throw new Error(`no item ${label}`);
  return found;
};

const flush = async (): Promise<void> => {
  for (let round = 0; round < 3; round++) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('the icon files (Windows uses .ico, Linux .png)', () => {
  it('is icon.ico in the icons folder on Windows and icon.png on Linux, each joined the system\'s own way', () => {
    expect(trayIconFile(WIN_ICONS, false, 'win32')).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons\icon.ico`);
    expect(trayIconFile(LINUX_ICONS, false, 'linux')).toBe('/tmp/.mount_AIMa1b2c3/resources/icons/icon.png');
  });
});

describe('the unread icon files (the picture the tab shows when anything is unread)', () => {
  it('is icon-unread.ico on Windows and icon-unread.png on Linux, beside the plain ones', () => {
    expect(trayIconFile(WIN_ICONS, true, 'win32')).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons\icon-unread.ico`);
    expect(trayIconFile(LINUX_ICONS, true, 'linux')).toBe('/tmp/.mount_AIMa1b2c3/resources/icons/icon-unread.png');
    expect(trayIconFile(WIN_ICONS, false, 'win32')).not.toBe(trayIconFile(WIN_ICONS, true, 'win32'));
  });

  it('keeps a Linux folder with a space and a non-ASCII letter whole', () => {
    expect(trayIconFile('/home/José Müller/Téléchargements/AIM apps/icons', true, 'linux')).toBe('/home/José Müller/Téléchargements/AIM apps/icons/icon-unread.png');
  });
});

describe('making the tray', () => {
  it.each([
    ['win32', String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons\icon.ico`],
    ['linux', '/tmp/.mount_AIMa1b2c3/resources/icons/icon.png'],
  ] as const)('%s: loads its icon file, makes the tray from it, names it AIM and sets the menu', (platform, file) => {
    const h = harness({ platform });
    expect(h.loadIcon).toHaveBeenCalledExactlyOnceWith(file);
    expect(h.makeTray).toHaveBeenCalledTimes(1);
    expect(h.makeTray.mock.calls[0]?.[0]).toMatchObject({ file });
    expect(h.electronTray.setToolTip).toHaveBeenCalledExactlyOnceWith(TRAY_TOOLTIP);
    expect(TRAY_TOOLTIP).toBe('AIM');
    expect(h.electronTray.setContextMenu).toHaveBeenCalledTimes(1);
  });

  it('throws when the icon file is missing (the empty picture a missing file gives), and makes no tray', () => {
    const made = vi.fn();
    const deps = { platform: 'win32' as const, iconsDir: WIN_ICONS, loadIcon: () => ({ isEmpty: () => true }), makeTray: made, buildMenu: vi.fn(), view: vi.fn(), actions: harness().actions, log: vi.fn() };
    expect(() => createTray(deps)).toThrow(/icon/i);
    expect(made).not.toHaveBeenCalled();
    expect(() => harness({ emptyIcon: true })).toThrow(/icon/i);
  });

  it('throws what the system throws when it refuses a tray, so the shell can go on without one', () => {
    expect(() => harness({ makeThrows: true })).toThrow('the system refuses a tray');
  });
});

describe('the menu on Linux', () => {
  it('is the same menu, set on the tray, with a click on an item doing what it does on Windows', async () => {
    const h = harness({ platform: 'linux' });
    expect(h.lastMenu().map((entry) => (entry.type === 'separator' ? '---' : entry.label))).toEqual(harness({ platform: 'win32' }).lastMenu().map((entry) => (entry.type === 'separator' ? '---' : entry.label)));
    expect(h.electronTray.setContextMenu).toHaveBeenCalledExactlyOnceWith({ template: h.lastMenu() });
    item(h.lastMenu(), TRAY_OPEN).click?.({ checked: false });
    item(h.lastMenu(), TRAY_QUIT).click?.({ checked: false });
    await flush();
    expect(h.actions.open).toHaveBeenCalledTimes(1);
    expect(h.actions.quit).toHaveBeenCalledTimes(1);
  });

  it('shows the status line and the switches from the view at each refresh', () => {
    const h = harness({ platform: 'linux', view: { status: 'Importing 41 of 120', startAtSignIn: true } });
    h.view.status = 'Idle';
    h.handle.refresh();
    expect(h.menus).toHaveLength(2);
    expect(item(h.lastMenu(), 'Idle').enabled).toBe(false);
    expect(item(h.lastMenu(), TRAY_START_AT_SIGN_IN).checked).toBe(true);
  });
});

describe('the menu', () => {
  it('has exactly these items, in this order, with these labels and separators', () => {
    const { lastMenu } = harness();
    expect(lastMenu().map((entry) => (entry.type === 'separator' ? '---' : entry.label))).toEqual([
      'Open AIM',
      'Idle',
      '---',
      'Start when I sign in',
      'Show the window at sign-in',
      'Open when a card is plugged in',
      'Other devices…',
      'Open the log folder',
      'Check for updates',
      '---',
      'Quit AIM',
    ]);
  });

  it('has the update item between the separator and Quit AIM when there is something to update', () => {
    const labels = (update: UpdateState): Array<string | undefined> => harness({ view: { update } }).lastMenu().map((entry) => (entry.type === 'separator' ? '---' : entry.label));
    const tail = (update: UpdateState): Array<string | undefined> => labels(update).slice(-4);
    expect(tail({ kind: 'ready', version: '1.20.4' })).toEqual(['Check for updates', '---', 'Restart to update to AIM 1.20.4', 'Quit AIM']);
    expect(tail({ kind: 'available', version: '1.20.4', canInstall: true })).toEqual(['Check for updates', '---', 'Update to AIM 1.20.4', 'Quit AIM']);
    expect(tail({ kind: 'available', version: '1.20.4', canInstall: false })).toEqual(['Check for updates', '---', 'Get AIM 1.20.4', 'Quit AIM']);
    // Every other state has the same menu as no update at all: two separators, no item.
    for (const update of [{ kind: 'off' }, { kind: 'idle', lastCheck: 7 }, { kind: 'checking' }, { kind: 'downloading', version: '1.20.4', percent: 3 }, { kind: 'preparing', version: '1.20.4' }, { kind: 'failed', what: 'check', message: 'x' }] as const) {
      expect(labels(update), update.kind).toEqual(labels({ kind: 'idle' }));
    }
  });

  it('is the same order on Linux, with and without an update item', () => {
    const update: UpdateState = { kind: 'ready', version: '1.20.4' };
    const names = (platform: 'win32' | 'linux'): Array<string | undefined> => harness({ platform, view: { update } }).lastMenu().map((entry) => (entry.type === 'separator' ? '---' : entry.label));
    expect(names('linux')).toEqual(names('win32'));
  });

  it('greys "Check for updates" unless a check would start now: idle, available and failed', () => {
    const enabled = (update: UpdateState): boolean | undefined => item(harness({ view: { update } }).lastMenu(), TRAY_CHECK_FOR_UPDATES).enabled;
    expect(enabled({ kind: 'idle' })).toBe(true);
    expect(enabled({ kind: 'available', version: '1.20.4', canInstall: true })).toBe(true);
    expect(enabled({ kind: 'failed', what: 'check', message: 'x' })).toBe(true);
    expect(enabled({ kind: 'off' })).toBe(false);
    expect(enabled({ kind: 'checking' })).toBe(false);
    expect(enabled({ kind: 'downloading', version: '1.20.4', percent: 50 })).toBe(false);
    expect(enabled({ kind: 'preparing', version: '1.20.4' })).toBe(false);
    expect(enabled({ kind: 'ready', version: '1.20.4' })).toBe(false);
  });

  it('names the same rule as a function of the state, for each kind', () => {
    const rule = (update: UpdateState): boolean => canCheckForUpdates(update);
    expect([{ kind: 'off' }, { kind: 'idle' }, { kind: 'checking' }, { kind: 'available', version: 'v', canInstall: false }, { kind: 'downloading', version: 'v', percent: 0 }, { kind: 'preparing', version: 'v' }, { kind: 'ready', version: 'v' }, { kind: 'failed', what: 'check', message: 'm' }].map((state) => rule(state as UpdateState))).toEqual([false, true, false, true, false, false, false, true]);
  });

  it('a click on "Check for updates" asks the check, and a click on the update item asks the one action, each once', async () => {
    const h = harness({ view: { update: { kind: 'ready', version: '1.20.4' } } });
    item(h.lastMenu(), TRAY_CHECK_FOR_UPDATES).click?.({ checked: false });
    item(h.lastMenu(), 'Restart to update to AIM 1.20.4').click?.({ checked: false });
    await flush();
    expect(h.actions.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(h.actions.updateAction).toHaveBeenCalledTimes(1);
    expect(h.actions.quit).not.toHaveBeenCalled();
  });

  it('a click on the item of an offered update and of a copy that cannot install itself asks the same action', async () => {
    for (const update of [{ kind: 'available', version: '1.20.4', canInstall: true }, { kind: 'available', version: '1.20.4', canInstall: false }] as const) {
      const h = harness({ view: { update } });
      item(h.lastMenu(), update.canInstall ? 'Update to AIM 1.20.4' : 'Get AIM 1.20.4').click?.({ checked: false });
      await flush();
      expect(h.actions.updateAction).toHaveBeenCalledTimes(1);
    }
  });

  it('shows a version with an ampersand as text, not as a shortcut mark', () => {
    const h = harness({ view: { update: { kind: 'ready', version: '1.0&2' } } });
    expect(h.lastMenu().some((entry) => entry.label === 'Restart to update to AIM 1.0&&2')).toBe(true);
  });

  it('the status line is never clickable, whatever it says', () => {
    const h = harness({ view: { status: 'Importing 41 of 120' } });
    const status = h.lastMenu()[1] as TrayMenuItem;
    expect(status.label).toBe('Importing 41 of 120');
    expect(status.enabled).toBe(false);
    expect(status.click).toBeUndefined();
  });

  it('shows the two switches as the view has them, as check items', () => {
    for (const [startAtSignIn, openOnCard] of [
      [false, true],
      [true, false],
      [true, true],
      [false, false],
    ] as const) {
      const h = harness({ view: { startAtSignIn, openOnCard } });
      expect(item(h.lastMenu(), TRAY_START_AT_SIGN_IN)).toMatchObject({ type: 'checkbox', checked: startAtSignIn });
      expect(item(h.lastMenu(), TRAY_OPEN_ON_CARD)).toMatchObject({ type: 'checkbox', checked: openOnCard });
    }
  });

  it('shows "Show the window at sign-in" right below "Start when I sign in", as a check item the view fills, greyed while the first is off', () => {
    for (const [startAtSignIn, showWindowAtSignIn] of [
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ] as const) {
      const h = harness({ view: { startAtSignIn, showWindowAtSignIn } });
      const labels = h.lastMenu().map((entry) => entry.label);
      expect(labels.indexOf(TRAY_SHOW_WINDOW_AT_SIGN_IN)).toBe(labels.indexOf(TRAY_START_AT_SIGN_IN) + 1);
      expect(item(h.lastMenu(), TRAY_SHOW_WINDOW_AT_SIGN_IN)).toMatchObject({ type: 'checkbox', checked: showWindowAtSignIn, enabled: startAtSignIn });
      // The first switch is never greyed.
      expect(item(h.lastMenu(), TRAY_START_AT_SIGN_IN).enabled).not.toBe(false);
    }
  });

  it('a click on the second sign-in switch stores it under its own key', async () => {
    const h = harness({ view: { startAtSignIn: true, showWindowAtSignIn: false } });
    item(h.lastMenu(), TRAY_SHOW_WINDOW_AT_SIGN_IN).click?.({ checked: true });
    await flush();
    expect(h.actions.setSwitch).toHaveBeenCalledWith('showWindowAtSignIn', true);
  });

  it('Open AIM, Other devices…, Open the log folder and Quit AIM each ask their own action, once', async () => {
    const h = harness();
    item(h.lastMenu(), TRAY_OPEN).click?.({ checked: false });
    item(h.lastMenu(), TRAY_OTHER_DEVICES).click?.({ checked: false });
    item(h.lastMenu(), TRAY_LOG_FOLDER).click?.({ checked: false });
    item(h.lastMenu(), TRAY_QUIT).click?.({ checked: false });
    await flush();
    expect(h.actions.open).toHaveBeenCalledTimes(1);
    expect(h.actions.otherDevices).toHaveBeenCalledTimes(1);
    expect(h.actions.openLogFolder).toHaveBeenCalledTimes(1);
    expect(h.actions.quit).toHaveBeenCalledTimes(1);
    expect(h.actions.setSwitch).not.toHaveBeenCalled();
  });

  it('a click on a check item gives the value the click made (Electron has already turned it over)', async () => {
    const h = harness({ view: { startAtSignIn: false, openOnCard: true } });
    item(h.lastMenu(), TRAY_START_AT_SIGN_IN).click?.({ checked: true });
    item(h.lastMenu(), TRAY_OPEN_ON_CARD).click?.({ checked: false });
    await flush();
    expect(h.actions.setSwitch).toHaveBeenNthCalledWith(1, 'startAtSignIn', true);
    expect(h.actions.setSwitch).toHaveBeenNthCalledWith(2, 'openOnCard', false);
  });

  it('shows the item as it was after a change that was not saved: the menu is built again from the view', async () => {
    const h = harness({ view: { startAtSignIn: false }, actionThrows: true });
    const before = h.menus.length;
    item(h.lastMenu(), TRAY_START_AT_SIGN_IN).click?.({ checked: true });
    await flush();
    expect(h.menus.length).toBeGreaterThan(before);
    expect(item(h.lastMenu(), TRAY_START_AT_SIGN_IN).checked).toBe(false);
  });

  it('shows a label with an ampersand as text, not as a shortcut mark', () => {
    const h = harness({ view: { status: 'Importing Tom & Jerry' } });
    expect((h.lastMenu()[1] as TrayMenuItem).label).toBe('Importing Tom && Jerry');
  });
});

describe('refresh', () => {
  it('builds the menu again from the view and sets it, so a new status or switch shows', () => {
    const h = harness();
    const before = h.electronTray.setContextMenu.mock.calls.length;
    h.view.status = 'Stopping…';
    h.view.startAtSignIn = true;
    h.handle.refresh();
    expect(h.electronTray.setContextMenu).toHaveBeenCalledTimes(before + 1);
    expect((h.lastMenu()[1] as TrayMenuItem).label).toBe('Stopping…');
    expect(item(h.lastMenu(), TRAY_START_AT_SIGN_IN).checked).toBe(true);
  });

  it('logs a menu that cannot be built and goes on (it never throws into Electron)', () => {
    const h = harness();
    h.buildMenu.mockImplementation(() => {
      throw new Error('no menu');
    });
    expect(() => h.handle.refresh()).not.toThrow();
    expect(h.log).toHaveBeenCalledTimes(1);
  });
});

describe('a click that fails never reaches Electron', () => {
  it('logs an action that throws and one that rejects, and the icon\'s own click too', async () => {
    const h = harness({ actionThrows: true });
    for (const label of [TRAY_OPEN, TRAY_OTHER_DEVICES, TRAY_LOG_FOLDER, TRAY_CHECK_FOR_UPDATES, TRAY_QUIT, TRAY_START_AT_SIGN_IN]) {
      expect(() => item(h.lastMenu(), label).click?.({ checked: true })).not.toThrow();
    }
    h.listeners.get('click')?.();
    await flush();
    expect(h.log).toHaveBeenCalledTimes(7);
  });
});

describe('a click on the icon itself', () => {
  it('Windows: shows the window', () => {
    const h = harness({ platform: 'win32' });
    h.listeners.get('click')?.();
    expect(h.actions.open).toHaveBeenCalledTimes(1);
  });

  it('Linux: the tray gives a menu only, so no click is listened for', () => {
    const h = harness({ platform: 'linux' });
    expect(h.listeners.has('click')).toBe(false);
    expect(h.electronTray.setContextMenu).toHaveBeenCalledTimes(1);
  });
});

describe('the unread picture', () => {
  it.each([
    ['win32', String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons\icon-unread.ico`, String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons\icon.ico`],
    ['linux', '/tmp/.mount_AIMa1b2c3/resources/icons/icon-unread.png', '/tmp/.mount_AIMa1b2c3/resources/icons/icon.png'],
  ] as const)('%s: a refresh while something is unread sets the unread picture, and the plain one again when nothing is', (platform, unreadFile, plainFile) => {
    const h = harness({ platform });
    expect(h.electronTray.setImage).not.toHaveBeenCalled();
    h.view.unread = true;
    h.handle.refresh();
    expect(h.electronTray.setImage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ file: unreadFile }));
    h.view.unread = false;
    h.handle.refresh();
    expect(h.electronTray.setImage).toHaveBeenCalledTimes(2);
    expect(h.electronTray.setImage).toHaveBeenLastCalledWith(expect.objectContaining({ file: plainFile }));
  });

  it('sets a picture only when it changes, loads the unread one once and keeps the plain one it made the tray with', () => {
    const h = harness();
    for (const unread of [false, false, true, true, true, false, true]) {
      h.view.unread = unread;
      h.handle.refresh();
    }
    expect(h.electronTray.setImage).toHaveBeenCalledTimes(3);
    expect(h.loadIcon).toHaveBeenCalledTimes(2);
    expect(h.loadIcon.mock.calls.map(([file]) => file).filter((file) => file.includes('icon-unread'))).toHaveLength(1);
  });

  it('builds the menu in the same refresh', () => {
    const h = harness();
    const before = h.menus.length;
    h.view.unread = true;
    h.handle.refresh();
    expect(h.menus).toHaveLength(before + 1);
  });

  it('keeps the plain picture and logs once when the unread file is missing (an empty picture), however often it is asked', () => {
    const h = harness({ emptyUnread: true });
    for (const unread of [true, false, true, true]) {
      h.view.unread = unread;
      h.handle.refresh();
    }
    expect(h.electronTray.setImage).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledTimes(1);
    expect((h.log.mock.calls[0]?.[0] as Error).message).toContain('icon-unread');
    expect(h.loadIcon.mock.calls.filter(([file]) => file.includes('icon-unread'))).toHaveLength(1);
  });

  it('keeps the plain picture and logs once when loading the unread file throws', () => {
    const h = harness({ unreadThrows: true });
    h.view.unread = true;
    h.handle.refresh();
    h.handle.refresh();
    expect(h.electronTray.setImage).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledTimes(1);
  });

  it('logs a picture the system refuses and goes on: the menu is still built', () => {
    const h = harness({ setImageThrows: true });
    const before = h.menus.length;
    h.view.unread = true;
    expect(() => h.handle.refresh()).not.toThrow();
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.menus).toHaveLength(before + 1);
  });

  it('sets none after the tray is removed', () => {
    const h = harness();
    h.handle.remove();
    h.view.unread = true;
    h.handle.refresh();
    expect(h.electronTray.setImage).not.toHaveBeenCalled();
  });
});

describe('the balloon (Windows, an app with no Start menu entry)', () => {
  it('Linux: a notice is never shown as a balloon, and no balloon click is listened for', () => {
    const h = harness({ platform: 'linux' });
    h.handle.balloon({ title: 'AIM is still running', body: 'It stays in the tray.' }, vi.fn());
    expect(h.electronTray.displayBalloon).not.toHaveBeenCalled();
    expect(h.listeners.has('balloon-click')).toBe(false);
  });

  it('shows a notice as the tray\'s own balloon, title and text', () => {
    const h = harness();
    h.handle.balloon({ title: 'AIM is still running', body: 'It stays in the tray.' });
    expect(h.electronTray.displayBalloon).toHaveBeenCalledExactlyOnceWith({ title: 'AIM is still running', content: 'It stays in the tray.' });
  });

  it('Windows: a click on the balloon does what the notice asked for, once', () => {
    const h = harness();
    const onClick = vi.fn();
    h.handle.balloon({ title: 'a', body: 'b' }, onClick);
    expect(onClick).not.toHaveBeenCalled();
    h.listeners.get('balloon-click')?.();
    expect(onClick).toHaveBeenCalledTimes(1);
    h.listeners.get('balloon-click')?.();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('a click answers the balloon shown last: the earlier one\'s click is gone', () => {
    const h = harness();
    const first = vi.fn();
    const second = vi.fn();
    h.handle.balloon({ title: 'a', body: 'b' }, first);
    h.handle.balloon({ title: 'c', body: 'd' }, second);
    h.listeners.get('balloon-click')?.();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('a click on a balloon that asked for nothing (the hint) does nothing', () => {
    const h = harness();
    h.handle.balloon({ title: 'a', body: 'b' });
    expect(() => h.listeners.get('balloon-click')?.()).not.toThrow();
    expect(h.log).not.toHaveBeenCalled();
  });

  it('logs a click that fails and never throws it into Electron', async () => {
    const h = harness();
    h.handle.balloon({ title: 'a', body: 'b' }, () => {
      throw new Error('the window is gone');
    });
    expect(() => h.listeners.get('balloon-click')?.()).not.toThrow();
    await flush();
    expect(h.log).toHaveBeenCalledTimes(1);
  });
});

describe('removing the tray (Windows leaves a dead icon otherwise)', () => {
  it('destroys the icon once, and does nothing after: no refresh, no balloon, no second destroy', () => {
    const h = harness();
    const menus = h.menus.length;
    h.handle.remove();
    h.handle.remove();
    h.handle.refresh();
    h.handle.balloon({ title: 'a', body: 'b' });
    expect(h.electronTray.destroy).toHaveBeenCalledTimes(1);
    expect(h.menus).toHaveLength(menus);
    expect(h.electronTray.displayBalloon).not.toHaveBeenCalled();
  });

  it('logs a destroy that throws', () => {
    const h = harness();
    h.electronTray.destroy.mockImplementation(() => {
      throw new Error('already gone');
    });
    expect(() => h.handle.remove()).not.toThrow();
    expect(h.log).toHaveBeenCalledTimes(1);
  });
});
