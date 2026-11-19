// The notification seam (design 6.6): one notice, shown the way this system and this install can show it. Plain logic: Electron's
// `Notification`, the tray and the file system come in as parameters, and nothing here loads Electron.
//
// Linux shows a system notification. Windows shows a toast only for an app that has a Start menu entry (the installer writes one; the
// portable zip has none), so without one the tray icon's own balloon is used. Task 227 adds to this module: an id, a click that opens a page,
// and "not while the window is in front".
import path from 'node:path';
import type { DesktopPlatform } from './paths.ts';

/**
 * The Windows application user model id: Windows groups an app's notifications and finds its Start menu entry by it. It is the packager's
 * `APP_ID` (apps/desktop/electron-builder.config.mjs), which the shell cannot import at run time; `notify.test.ts` pins the two together.
 */
export const APP_USER_MODEL_ID = 'io.github.hotdog-studio.aim';

/** The product's name, as the packager's `PRODUCT_NAME` has it: the installer's Start menu entry is `<name>.lnk`. Pinned by `notify.test.ts` too. */
export const PRODUCT_NAME = 'AIM';

/** What a notice says. Both are shown as text. */
export interface Notice {
  title: string;
  body: string;
}

/** The part of the tray that can show a notice itself (Windows' balloon). */
export interface BalloonTarget {
  balloon: (notice: Notice) => void;
}

/** Tells Windows the application id before anything is shown; Linux has none. `set` is Electron's `app.setAppUserModelId`. */
export function applyAppUserModelId(platform: DesktopPlatform, set: (id: string) => void): void {
  if (platform === 'win32') set(APP_USER_MODEL_ID);
}

/** The per-user shortcut file the installer writes into the Start menu, or `undefined` when the environment has no `APPDATA`. */
export function startMenuShortcutFile(env: NodeJS.ProcessEnv): string | undefined {
  const appData = env.APPDATA;
  if (appData === undefined || appData === '') return undefined;
  return path.win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${PRODUCT_NAME}.lnk`);
}

/** Whether the app has a Start menu entry: the installer's shortcut file is there. `exists` is the file system's check. */
export function hasStartMenuEntry(env: NodeJS.ProcessEnv, exists: (file: string) => boolean): boolean {
  const file = startMenuShortcutFile(env);
  return file !== undefined && exists(file);
}

export interface NotifierDeps {
  platform: DesktopPlatform;
  /** Electron's `Notification.isSupported()`. */
  isSupported: () => boolean;
  /** Shows a system notification (Electron's `new Notification({ title, body }).show()`). */
  show: (notice: Notice) => void;
  /** `hasStartMenuEntry` over the real environment and file system; read at each notice, as the install may be moved. */
  startMenuEntry: () => boolean;
  log: (error: unknown) => void;
}

export interface Notifier {
  /** Shows `notice`; `tray` is where Windows shows it when the app has no Start menu entry. Never throws. */
  notify: (notice: Notice, tray?: BalloonTarget) => void;
}

export function createNotifier(deps: NotifierDeps): Notifier {
  const system = (notice: Notice): void => {
    if (deps.isSupported()) deps.show(notice);
  };
  return {
    notify: (notice, tray) => {
      try {
        if (deps.platform === 'win32' && tray !== undefined && !deps.startMenuEntry()) tray.balloon(notice);
        else system(notice);
      } catch (error) {
        deps.log(error);
      }
    },
  };
}
