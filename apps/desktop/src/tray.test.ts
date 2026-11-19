import { describe, expect, it, vi } from 'vitest';
import type { DesktopPlatform } from './paths.ts';
import { createTray, trayIconFile } from './tray.ts';
import type { TrayActions, TrayMenuItem, TrayView } from './tray.ts';
import { TRAY_LOG_FOLDER, TRAY_OPEN, TRAY_OPEN_ON_CARD, TRAY_OTHER_DEVICES, TRAY_QUIT, TRAY_START_AT_SIGN_IN, TRAY_TOOLTIP } from './texts.ts';

const WIN_ICONS = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons`;
const LINUX_ICONS = '/opt/AIM/resources/icons';

interface Options {
  platform?: DesktopPlatform;
  view?: Partial<TrayView>;
  emptyIcon?: boolean;
  makeThrows?: boolean;
  actionThrows?: boolean;
}

/** A tray whose clicks the test makes: the menus it was given, the listeners it registered and every action asked. */
function harness(options: Options = {}) {
  const platform = options.platform ?? 'win32';
  const listeners = new Map<string, () => void>();
  const electronTray = {
    setToolTip: vi.fn(),
    setContextMenu: vi.fn(),
    on: vi.fn((event: string, listener: () => void) => {
      listeners.set(event, listener);
    }),
    displayBalloon: vi.fn(),
    destroy: vi.fn(),
  };
  const menus: TrayMenuItem[][] = [];
  const view: TrayView = { status: 'Idle', startAtSignIn: false, openOnCard: true, ...options.view };
  const failing = (): void => {
    if (options.actionThrows === true) throw new Error('the action failed');
  };
  const actions: TrayActions = {
    open: vi.fn(failing),
    otherDevices: vi.fn(failing),
    openLogFolder: vi.fn(async () => failing()),
    quit: vi.fn(async () => failing()),
    setSwitch: vi.fn(async () => failing()),
  };
  const log = vi.fn();
  const loadIcon = vi.fn((file: string) => ({ file, isEmpty: () => options.emptyIcon === true }));
  const makeTray = vi.fn((image: { file: string }) => {
    if (options.makeThrows === true) throw new Error(`the system refuses a tray for ${image.file}`);
    return electronTray;
  });
  const buildMenu = vi.fn((template: TrayMenuItem[]) => {
    menus.push(template);
    return { template };
  });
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

describe('the icon files (design 6.6: Windows uses .ico, Linux .png)', () => {
  it('is icon.ico in the icons folder on Windows and icon.png on Linux, each joined the system\'s own way', () => {
    expect(trayIconFile('win32', WIN_ICONS)).toBe(String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons\icon.ico`);
    expect(trayIconFile('linux', LINUX_ICONS)).toBe('/opt/AIM/resources/icons/icon.png');
  });
});

describe('making the tray', () => {
  it.each([
    ['win32', String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\icons\icon.ico`],
    ['linux', '/opt/AIM/resources/icons/icon.png'],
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
    const deps = { platform: 'linux' as const, iconsDir: LINUX_ICONS, loadIcon: () => ({ isEmpty: () => true }), makeTray: made, buildMenu: vi.fn(), view: vi.fn(), actions: harness().actions, log: vi.fn() };
    expect(() => createTray(deps)).toThrow(/icon/i);
    expect(made).not.toHaveBeenCalled();
    expect(() => harness({ emptyIcon: true })).toThrow(/icon/i);
  });

  it('throws what the system throws when it refuses a tray, so the shell can go on without one', () => {
    expect(() => harness({ makeThrows: true })).toThrow('the system refuses a tray');
  });
});

describe('the menu (design 6.6)', () => {
  it('has exactly the design\'s items, in its order, with its labels and separators', () => {
    const { lastMenu } = harness();
    expect(lastMenu().map((entry) => (entry.type === 'separator' ? '---' : entry.label))).toEqual([
      'Open AIM',
      'Idle',
      '---',
      'Start when I sign in',
      'Open when a card is plugged in',
      'Other devices…',
      'Open the log folder',
      '---',
      'Quit AIM',
    ]);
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
    for (const label of [TRAY_OPEN, TRAY_OTHER_DEVICES, TRAY_LOG_FOLDER, TRAY_QUIT, TRAY_START_AT_SIGN_IN]) {
      expect(() => item(h.lastMenu(), label).click?.({ checked: true })).not.toThrow();
    }
    h.listeners.get('click')?.();
    await flush();
    expect(h.log).toHaveBeenCalledTimes(6);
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
  });
});

describe('the balloon (Windows, an app with no Start menu entry)', () => {
  it('shows a notice as the tray\'s own balloon, title and text', () => {
    const h = harness();
    h.handle.balloon({ title: 'AIM is still running', body: 'It stays in the tray.' });
    expect(h.electronTray.displayBalloon).toHaveBeenCalledExactlyOnceWith({ title: 'AIM is still running', content: 'It stays in the tray.' });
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
