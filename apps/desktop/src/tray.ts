// The tray icon and its menu (design 6.6, D103). Plain logic: Electron's `Tray`, `Menu` and `nativeImage` come in as parameters, so the menu
// and every click are tested on fakes, and nothing here loads Electron.
//
// The menu is built again from `view()` whenever the shell says something it shows has changed (`refresh`), because a native menu is a
// snapshot: the status line and the two check marks are what `view()` said at the last refresh. Every click is guarded: a failing action is
// logged and never thrown into Electron's event loop.
import { pathOf } from './paths.ts';
import type { DesktopPlatform } from './paths.ts';
import type { Notice } from './notify.ts';
import { TRAY_LOG_FOLDER, TRAY_OPEN, TRAY_OPEN_ON_CARD, TRAY_OTHER_DEVICES, TRAY_QUIT, TRAY_START_AT_SIGN_IN, TRAY_TOOLTIP } from './texts.ts';

/** The two switches of the menu: the settings keys they store (`DesktopSettings`). What they DO is not the tray's. */
export type TraySwitch = 'startAtSignIn' | 'openOnCard';

/** What the menu shows, read at every refresh: the status line and the two check marks. */
export interface TrayView {
  status: string;
  startAtSignIn: boolean;
  openOnCard: boolean;
}

/** What the menu's items do. The shell gives them; each may be slow or fail. */
export interface TrayActions {
  /** Open AIM: the window is shown. */
  open: () => void;
  /** Other devices…: the window is shown, at Settings' switch when the app is loaded. */
  otherDevices: () => void;
  openLogFolder: () => Promise<void>;
  /** Quit AIM: with its question while an import runs. */
  quit: () => Promise<void>;
  /** A check item was clicked: store `value` for `key`. A rejection leaves the item as it was. */
  setSwitch: (key: TraySwitch, value: boolean) => Promise<void>;
}

/** An item of the menu, in the shape Electron's `Menu.buildFromTemplate` takes (the part the tray uses). */
export interface TrayMenuItem {
  label?: string;
  type?: 'normal' | 'separator' | 'checkbox';
  enabled?: boolean;
  checked?: boolean;
  /** For a check item `item.checked` is the value the click made: Electron turns the mark over before it calls this. */
  click?: (item: { checked: boolean }) => void;
}

/** The part of Electron's `Tray` the shell uses. */
export interface TrayLike<Menu> {
  setToolTip: (text: string) => void;
  setContextMenu: (menu: Menu | null) => void;
  on: (event: 'click', listener: () => void) => unknown;
  /** Windows only. */
  displayBalloon: (options: { title: string; content: string }) => void;
  destroy: () => void;
}

/** The part of Electron's `NativeImage` the tray asks: a picture that could not be loaded is empty. */
export interface IconImage {
  isEmpty: () => boolean;
}

export interface TrayDeps<Image extends IconImage, Menu> {
  platform: DesktopPlatform;
  /** The folder of the icon files (`BootPlan.iconsDir`). */
  iconsDir: string;
  /** Electron's `nativeImage.createFromPath`. */
  loadIcon: (file: string) => Image;
  /** `new Tray(image)`; throws when the system refuses a tray. */
  makeTray: (image: Image) => TrayLike<Menu>;
  /** Electron's `Menu.buildFromTemplate`. */
  buildMenu: (template: TrayMenuItem[]) => Menu;
  view: () => TrayView;
  actions: TrayActions;
  /** Where a failed click, refresh or removal is reported (the main process's log). */
  log: (error: unknown) => void;
}

export interface TrayHandle {
  /** Builds the menu again from the view. Never throws. */
  refresh: () => void;
  /** Shows `notice` as the tray's own balloon (Windows). */
  balloon: (notice: Notice) => void;
  /** Takes the icon away (Windows leaves a dead icon otherwise). Once; later calls and refreshes do nothing. */
  remove: () => void;
}

/** The icon file the tray uses: Windows' `.ico`, Linux's `.png`, in `iconsDir` (`resources/icons`, or `build/icons` in an unpackaged run). */
export function trayIconFile(platform: DesktopPlatform, iconsDir: string): string {
  return pathOf(platform).join(iconsDir, platform === 'win32' ? 'icon.ico' : 'icon.png');
}

/** A menu label that is shown as text: Electron's menus read `&` as a mark for a shortcut key, and `&&` is the character itself. */
const asLabel = (text: string): string => text.replaceAll('&', '&&');

/**
 * Makes the tray with its menu. Throws when it cannot (a missing icon file, a system that refuses): the shell then goes on without a
 * tray, and the window's close behaves as it does without one.
 */
export function createTray<Image extends IconImage, Menu>(deps: TrayDeps<Image, Menu>): TrayHandle {
  const file = trayIconFile(deps.platform, deps.iconsDir);
  const image = deps.loadIcon(file);
  if (image.isEmpty()) throw new Error(`The tray icon could not be loaded from ${file}`);
  const tray = deps.makeTray(image);
  let removed = false;

  /** Runs a click's action: a throw and a rejection are logged, and `after` runs when it has settled. */
  const guarded = (action: () => void | Promise<void>, after?: () => void): void => {
    try {
      void Promise.resolve(action())
        .catch((error: unknown) => deps.log(error))
        .finally(() => after?.());
    } catch (error) {
      deps.log(error);
      after?.();
    }
  };

  const template = (): TrayMenuItem[] => {
    const view = deps.view();
    const switchItem = (label: string, key: TraySwitch, checked: boolean): TrayMenuItem => ({
      label,
      type: 'checkbox',
      checked,
      click: (clicked) => guarded(() => deps.actions.setSwitch(key, clicked.checked), refresh),
    });
    return [
      { label: TRAY_OPEN, click: () => guarded(deps.actions.open) },
      { label: asLabel(view.status), enabled: false },
      { type: 'separator' },
      switchItem(TRAY_START_AT_SIGN_IN, 'startAtSignIn', view.startAtSignIn),
      switchItem(TRAY_OPEN_ON_CARD, 'openOnCard', view.openOnCard),
      { label: TRAY_OTHER_DEVICES, click: () => guarded(deps.actions.otherDevices) },
      { label: TRAY_LOG_FOLDER, click: () => guarded(deps.actions.openLogFolder) },
      { type: 'separator' },
      { label: TRAY_QUIT, click: () => guarded(deps.actions.quit) },
    ];
  };

  function refresh(): void {
    if (removed) return;
    try {
      tray.setContextMenu(deps.buildMenu(template()));
    } catch (error) {
      deps.log(error);
    }
  }

  tray.setToolTip(TRAY_TOOLTIP);
  // Only Windows reports a click on the icon itself; on Linux the icon has the menu and nothing else.
  if (deps.platform === 'win32') tray.on('click', () => guarded(deps.actions.open));
  refresh();

  return {
    refresh,
    balloon: (notice) => {
      if (!removed) tray.displayBalloon({ title: notice.title, content: notice.body });
    },
    remove: () => {
      if (removed) return;
      removed = true;
      try {
        tray.destroy();
      } catch (error) {
        deps.log(error);
      }
    },
  };
}
