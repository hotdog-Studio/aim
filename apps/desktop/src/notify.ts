// The notification seam: one notice, shown the way this system and this install can show it. Plain logic: Electron's
// `Notification`, the tray and the file system come in as parameters, and nothing here loads Electron.
//
// Windows shows a toast only for an app that has a Start menu entry (the installer writes one; the
// portable zip has none), so without one the tray icon's own balloon is used. Linux shows the system's notification and never a balloon. A click on either runs what the notice asked for. WHEN a notice is
// shown (not while the window is in front, once per id, at most a few a minute) is `page-notices.ts`'s; this module only chooses HOW.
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

/** The part of the tray that can show a notice itself (its balloon); `onClick` runs when the balloon is clicked. */
export interface BalloonTarget {
  balloon: (notice: Notice, onClick?: () => void) => void;
}

/** Tells Windows the application id before anything is shown. `set` is Electron's `app.setAppUserModelId`. */
export function applyAppUserModelId(set: (id: string) => void): void {
  set(APP_USER_MODEL_ID);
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

/** The part of Electron's `Notification` the notifier uses: it tells when it is clicked, closed or could not be shown. */
export interface SystemNotification {
  on: (event: 'click' | 'close' | 'failed', listener: (...args: unknown[]) => void) => unknown;
  show: () => void;
}

/** How many shown notifications are held until the system says they are over: Electron does not promise a `close` for every one, so the oldest is let go past this. */
export const MAX_HELD_NOTIFICATIONS = 20;

export interface NotifierDeps {
  /** The system the notices are shown on: only Windows has a Start menu entry to ask about and a balloon to fall back to. */
  platform: DesktopPlatform;
  /** Electron's `Notification.isSupported()`. */
  isSupported: () => boolean;
  /** Makes a system notification (Electron's `new Notification({ title, body })`); it is shown by `show()` after its listeners are on. */
  makeNotification: (notice: Notice) => SystemNotification;
  /** `hasStartMenuEntry` over the real environment and file system; read at each notice, as the install may be moved. Windows only: never asked on Linux. */
  startMenuEntry: () => boolean;
  log: (error: unknown) => void;
}

export interface Notifier {
  /**
   * Shows `notice`; `tray` is where it is shown when the app has no Start menu entry. `onClick` runs when the user clicks it, the
   * system notification or the balloon alike (a throw is logged). Never throws.
   */
  notify: (notice: Notice, tray?: BalloonTarget, onClick?: () => void) => void;
  /** How many system notifications are held now (they are held until clicked, closed or failed: an unreferenced one may lose its click). */
  held: () => number;
}

export function createNotifier(deps: NotifierDeps): Notifier {
  const live = new Set<SystemNotification>();
  let saidNoService = false;

  /** Holds `shown` so Electron's garbage collector cannot take it before it has been clicked or closed. */
  const hold = (shown: SystemNotification): void => {
    live.add(shown);
    if (live.size > MAX_HELD_NOTIFICATIONS) {
      const [oldest] = live;
      if (oldest !== undefined) live.delete(oldest);
    }
  };

  const system = (notice: Notice, onClick: (() => void) | undefined): void => {
    if (!deps.isSupported()) {
      // A Linux desktop with no notification service shows nothing: that is said once, and each notice is dropped.
      if (deps.platform === 'linux' && !saidNoService) {
        saidNoService = true;
        deps.log(new Error('This desktop has no notification service, so AIM shows no notices'));
      }
      return;
    }
    const shown = deps.makeNotification(notice);
    shown.on('click', () => {
      live.delete(shown);
      try {
        onClick?.();
      } catch (error) {
        deps.log(error);
      }
    });
    shown.on('close', () => live.delete(shown));
    shown.on('failed', (_event, reason) => {
      live.delete(shown);
      deps.log(new Error(`The system could not show a notification: ${String(reason)}`));
    });
    hold(shown);
    shown.show();
  };

  return {
    notify: (notice, tray, onClick) => {
      try {
        if (deps.platform === 'win32' && tray !== undefined && !deps.startMenuEntry()) tray.balloon(notice, onClick);
        else system(notice, onClick);
      } catch (error) {
        deps.log(error);
      }
    },
    held: () => live.size,
  };
}
