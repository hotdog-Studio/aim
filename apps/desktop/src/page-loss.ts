// What the shell does when the app's page is lost: its renderer ended (a crash, no memory) or its main frame did not load. Electron reloads neither, and the window has no menu to reload
// from, so a page that dies in the tray would stay dead for hours while the worker goes on importing: the page is what tells the shell about notifications, the unread picture and a card
// plugged in. While AIM runs and its web is still trusted the app is loaded again, at most `PAGE_RELOAD_MAX` times in `PAGE_RELOAD_WINDOW_MS` on the clock that cannot go backwards; past
// that the shell gives up and shows a page of its own. Plain logic: the state, the clock and the two things it can do come in as parameters.

/** How many times the app is loaded again in one `PAGE_RELOAD_WINDOW_MS` before the shell gives up. */
export const PAGE_RELOAD_MAX = 3;
export const PAGE_RELOAD_WINDOW_MS = 60_000;

export interface PageLossDeps {
  /** AIM is running and the origin it loaded is still trusted: only then is a lost page the shell's business. */
  active: () => boolean;
  /** A clock in milliseconds that cannot go backwards. */
  monotonic: () => number;
  /** Loads the app again at its origin. */
  reload: () => void;
  /** Shows the page of the shell's own for a window that cannot be brought back. */
  giveUp: () => void;
}

export interface PageLoss {
  /** The window says the page is gone. Nothing happens unless `active`; never throws. */
  lost: () => void;
}

export function createPageLoss(deps: PageLossDeps): PageLoss {
  /** When the app was loaded again, within the last `PAGE_RELOAD_WINDOW_MS`. */
  let reloads: number[] = [];
  return {
    lost: () => {
      if (!deps.active()) return;
      const now = deps.monotonic();
      reloads = reloads.filter((at) => now - at < PAGE_RELOAD_WINDOW_MS);
      if (reloads.length >= PAGE_RELOAD_MAX) {
        deps.giveUp();
        return;
      }
      reloads.push(now);
      deps.reload();
    },
  };
}
