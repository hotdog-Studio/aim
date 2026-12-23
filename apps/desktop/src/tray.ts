// The tray icon and its menu. Plain logic: Electron's `Tray`, `Menu` and `nativeImage` come in as parameters, so the menu
// and every click are tested on fakes, and nothing here loads Electron.
//
// The menu is built again from `view()` whenever the shell says something it shows has changed (`refresh`), because a native menu is a
// snapshot: the status line and the two check marks are what `view()` said at the last refresh. Every click is guarded: a failing action is
// logged and never thrown into Electron's event loop.
import type { Notice } from './notify.ts';
import { pathOf } from './paths.ts';
import type { DesktopPlatform } from './paths.ts';
import type { UpdateState } from './updates.ts';
import { TRAY_CHECK_FOR_UPDATES, TRAY_LOG_FOLDER, TRAY_OPEN, TRAY_OPEN_ON_CARD, TRAY_OTHER_DEVICES, TRAY_QUIT, TRAY_SHOW_WINDOW_AT_SIGN_IN, TRAY_START_AT_SIGN_IN, TRAY_TOOLTIP, updateItemText } from './texts.ts';

/** The switches of the menu: the settings keys they store (`DesktopSettings`). What they DO is not the tray's. */
export type TraySwitch = 'startAtSignIn' | 'showWindowAtSignIn' | 'openOnCard';

/** What the tray shows, read at every refresh: the menu's status line and three check marks, and whether the icon is the unread picture. */
export interface TrayView {
  status: string;
  startAtSignIn: boolean;
  showWindowAtSignIn: boolean;
  openOnCard: boolean;
  /** The icon is the unread picture: something is unread and AIM is running. */
  unread: boolean;
  /** Where the updater is: it decides "Check for updates" and the update item. */
  update: UpdateState;
}

/** Whether a check would start now: not while there is no updater, a check runs, an update downloads or one is ready to install. The Settings pane's button follows the same rule. */
export function canCheckForUpdates(update: UpdateState): boolean {
  return update.kind === 'idle' || update.kind === 'available' || update.kind === 'failed';
}

/** What the menu's items do. The shell gives them; each may be slow or fail. */
export interface TrayActions {
  /** Open AIM: the window is shown. */
  open: () => void;
  /** Other devices…: the window is shown, at Settings' pane "Desktop app" (where the switch is) when the app is loaded. */
  otherDevices: () => void;
  openLogFolder: () => Promise<void>;
  /** Quit AIM: with its question while an import runs. */
  quit: () => Promise<void>;
  /** A check item was clicked: store `value` for `key`. A rejection leaves the item as it was. */
  setSwitch: (key: TraySwitch, value: boolean) => Promise<void>;
  /** Check for updates: starts one check and does not wait for it. */
  checkForUpdates: () => Promise<void>;
  /** The update item: restart to install, download, or open the release page, by the state; it does not wait for the download. */
  updateAction: () => Promise<void>;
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
export interface TrayLike<Image, Menu> {
  setToolTip: (text: string) => void;
  setContextMenu: (menu: Menu | null) => void;
  setImage: (image: Image) => void;
  on(event: 'click', listener: () => void): unknown;
  /** Windows only, as `displayBalloon` is: the Linux tray never makes a balloon. */
  on(event: 'balloon-click', listener: () => void): unknown;
  displayBalloon: (options: { title: string; content: string }) => void;
  destroy: () => void;
}

/** The part of Electron's `NativeImage` the tray asks: a picture that could not be loaded is empty. */
export interface IconImage {
  isEmpty: () => boolean;
}

export interface TrayDeps<Image extends IconImage, Menu> {
  /** The system the tray is made for: it decides the icon file, whether a click on the icon is listened for, and whether a balloon exists. */
  platform: DesktopPlatform;
  /** The folder of the icon files (`BootPlan.iconsDir`). */
  iconsDir: string;
  /** Electron's `nativeImage.createFromPath`. */
  loadIcon: (file: string) => Image;
  /** `new Tray(image)`; throws when the system refuses a tray. */
  makeTray: (image: Image) => TrayLike<Image, Menu>;
  /** Electron's `Menu.buildFromTemplate`. */
  buildMenu: (template: TrayMenuItem[]) => Menu;
  view: () => TrayView;
  actions: TrayActions;
  /** Where a failed click, refresh or removal is reported (the main process's log). */
  log: (error: unknown) => void;
}

export interface TrayHandle {
  /** Builds the menu again from the view, and sets the icon the view says (the plain one, or the unread one). Never throws. */
  refresh: () => void;
  /** Shows `notice` as the tray's own balloon (Windows; on Linux nothing is shown); `onClick` runs when the balloon is clicked, once, as long as no later balloon has taken its place. */
  balloon: (notice: Notice, onClick?: () => void) => void;
  /** Takes the icon away (Windows leaves a dead icon otherwise). Once; later calls and refreshes do nothing. */
  remove: () => void;
}

/**
 * The icon file the tray uses: Windows' `.ico`, Linux's `.png`, in `iconsDir` (`resources/icons`, or `build/icons` in an unpackaged run), joined the
 * way the system joins paths; with `unread`, the picture beside it that has the dot (`icon-unread.ico`, `icon-unread.png`).
 */
export function trayIconFile(iconsDir: string, unread: boolean, platform: DesktopPlatform): string {
  const name = unread ? 'icon-unread' : 'icon';
  return pathOf(platform).join(iconsDir, `${name}.${platform === 'win32' ? 'ico' : 'png'}`);
}

/** A menu label that is shown as text: Electron's menus read `&` as a mark for a shortcut key, and `&&` is the character itself. */
const asLabel = (text: string): string => text.replaceAll('&', '&&');

/**
 * Makes the tray with its menu. Throws when it cannot (a missing icon file, a system that refuses): the shell then goes on without a
 * tray, and the window's close behaves as it does without one.
 */
export function createTray<Image extends IconImage, Menu>(deps: TrayDeps<Image, Menu>): TrayHandle {
  const file = trayIconFile(deps.iconsDir, false, deps.platform);
  const image = deps.loadIcon(file);
  if (image.isEmpty()) throw new Error(`The tray icon could not be loaded from ${file}`);
  const tray = deps.makeTray(image);
  let removed = false;
  /** The unread picture, made the first time it is wanted; `null` when it could not be (logged once, and the plain one stays). */
  let unreadImage: Image | null | undefined;
  let showingUnread = false;
  /** What a click on the balloon shown last does (Windows), until it is clicked or another balloon takes its place. */
  let balloonClick: (() => void) | undefined;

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
    const updateText = updateItemText(view.update);
    const switchItem = (label: string, key: TraySwitch, checked: boolean, enabled = true): TrayMenuItem => ({
      label,
      type: 'checkbox',
      checked,
      enabled,
      click: (clicked) => guarded(() => deps.actions.setSwitch(key, clicked.checked), refresh),
    });
    return [
      { label: TRAY_OPEN, click: () => guarded(deps.actions.open) },
      { label: asLabel(view.status), enabled: false },
      { type: 'separator' },
      switchItem(TRAY_START_AT_SIGN_IN, 'startAtSignIn', view.startAtSignIn),
      // Greyed while the start at sign-in is off: there is no sign-in start for it to change.
      switchItem(TRAY_SHOW_WINDOW_AT_SIGN_IN, 'showWindowAtSignIn', view.showWindowAtSignIn, view.startAtSignIn),
      switchItem(TRAY_OPEN_ON_CARD, 'openOnCard', view.openOnCard),
      { label: TRAY_OTHER_DEVICES, click: () => guarded(deps.actions.otherDevices) },
      { label: TRAY_LOG_FOLDER, click: () => guarded(deps.actions.openLogFolder) },
      { label: TRAY_CHECK_FOR_UPDATES, enabled: canCheckForUpdates(view.update), click: () => guarded(deps.actions.checkForUpdates) },
      { type: 'separator' },
      ...(updateText === undefined ? [] : [{ label: asLabel(updateText), click: () => guarded(deps.actions.updateAction) }]),
      { label: TRAY_QUIT, click: () => guarded(deps.actions.quit) },
    ];
  };

  function unreadPicture(): Image | null {
    if (unreadImage !== undefined) return unreadImage;
    const file = trayIconFile(deps.iconsDir, true, deps.platform);
    try {
      const loaded = deps.loadIcon(file);
      if (loaded.isEmpty()) throw new Error(`The tray's unread icon could not be loaded from ${file}`);
      unreadImage = loaded;
    } catch (error) {
      deps.log(error);
      unreadImage = null;
    }
    return unreadImage;
  }

  /** Sets the picture the view says; only when it changes. A picture that is missing leaves the plain one, once logged. */
  function showIcon(): void {
    try {
      const wanted = deps.view().unread;
      if (wanted === showingUnread) return;
      const picture = wanted ? unreadPicture() : image;
      if (picture === null) return;
      showingUnread = wanted;
      tray.setImage(picture);
    } catch (error) {
      deps.log(error);
    }
  }

  function refresh(): void {
    if (removed) return;
    showIcon();
    try {
      tray.setContextMenu(deps.buildMenu(template()));
    } catch (error) {
      deps.log(error);
    }
  }

  tray.setToolTip(TRAY_TOOLTIP);
  // Only Windows reports a click on the icon itself and on a balloon; on Linux the icon has the menu and nothing else (the desktop's tray host decides what a click does).
  if (deps.platform === 'win32') {
    tray.on('click', () => guarded(deps.actions.open));
    tray.on('balloon-click', () => {
      const act = balloonClick;
      balloonClick = undefined;
      if (act !== undefined) guarded(act);
    });
  }
  refresh();

  return {
    refresh,
    balloon: (notice, onClick) => {
      if (removed || deps.platform !== 'win32') return;
      balloonClick = onClick;
      tray.displayBalloon({ title: notice.title, content: notice.body });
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
