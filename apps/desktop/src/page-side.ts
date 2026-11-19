// The page's calls into the shell (design 6.6, Task 227): the four calls the window's page makes (a notification, the unread count, a device that
// was attached, what AIM is doing), and what the shell does with each. The window's handlers have already checked who is calling and what; each call
// waits for a running AIM. Plain logic: the window, the tray's calls, the clock and the notifier come in as parameters, and nothing here loads Electron.
import type { Notice } from './notify.ts';
import type { PageCalls } from './page-calls.ts';
import { createPageNotices } from './page-notices.ts';
import type { ShellState, ShellWindow } from './shell-types.ts';
import type { TrayHandle } from './tray.ts';

/** The question for other devices is refused for this long after a reveal that a page call caused (design 6.7), so a page cannot show the window and ask at once. */
export const PAGE_REVEAL_REFUSAL_MS = 5000;

/** The window opens for a card at most once in this long (design 6.6): a card, or a page that says so in a loop, cannot hold it in front. */
export const OPEN_ON_CARD_GAP_MS = 5000;

export interface PageSideDeps {
  window: () => ShellWindow | undefined;
  state: () => ShellState;
  /** The tray, when the system gave one: where Windows' balloon goes. */
  tray: () => TrayHandle | undefined;
  /** Shows a notice (`notify.ts`); `onClick` runs when the user clicks it. Absent: nothing is shown. */
  notify: ((notice: Notice, tray?: TrayHandle, onClick?: () => void) => void) | undefined;
  /** The settings last read or written say the window opens for a card. */
  openOnCard: () => boolean;
  /** Shows the window, as Open AIM does. */
  reveal: () => void;
  /** Shows the window and opens the app at a path of its own. */
  openApp: (path: string) => void;
  /** The tray's calls: the unread picture, and the second line. */
  setUnread: (count: number) => void;
  setActivity: (text: string) => void;
  /** The clock, in milliseconds, that the page's notifications and the card's gap are measured on. */
  now: () => number;
  /** A clock that cannot go backwards: the question for other devices is refused on it after a page call showed the window. */
  monotonic: () => number;
  log: (error: unknown) => void;
}

export interface PageSide {
  /** The four calls the window's page makes. */
  calls: PageCalls;
  /** A page call brought the window forward less than `PAGE_REVEAL_REFUSAL_MS` ago. */
  revealRecent: () => boolean;
}

export function createPageSide(deps: PageSideDeps): PageSide {
  /** When a page call last made the window come forward, on the clock that cannot go backwards (design 6.7): the question for other devices waits `PAGE_REVEAL_REFUSAL_MS` after it. */
  let pageRevealedAt: number | undefined;
  /** When `deviceAttached` last showed the window. */
  let openedOnCardAt: number | undefined;

  /** Whether and how a notification the page passed is shown (`page-notices.ts`); a click shows the window at its page, in any state but the end. */
  const notices = createPageNotices({
    seen: () => deps.window()?.inFront() === true,
    show: (notice, onClick) => {
      try {
        deps.notify?.(notice, deps.tray(), onClick);
      } catch (error) {
        deps.log(error);
      }
    },
    open: (href) => {
      if (deps.state() !== 'ended') deps.openApp(href);
    },
    now: deps.now,
    log: deps.log,
  });

  /**
   * The page's `deviceAttached`: the window is shown, as Open AIM does, when `openOnCard` is on in the settings last read or written (design 6.6),
   * at most once in `OPEN_ON_CARD_GAP_MS`, so a page that calls in a loop cannot keep the window in front. It never navigates.
   */
  function deviceAttached(): void {
    if (deps.state() !== 'running' || !deps.openOnCard()) return;
    const time = deps.now();
    if (openedOnCardAt !== undefined && time - openedOnCardAt < OPEN_ON_CARD_GAP_MS) return;
    openedOnCardAt = time;
    // A window that comes forward because the page said so is not one the user chose to look at: the question for other devices waits (design 6.7).
    if (deps.window()?.inFront() !== true) pageRevealedAt = deps.monotonic();
    deps.reveal();
  }

  const calls: PageCalls = {
    notify: (notice) => {
      if (deps.state() === 'running') notices.accept(notice);
    },
    setUnread: deps.setUnread,
    deviceAttached,
    setActivity: (text) => deps.setActivity(text),
  };

  return { calls, revealRecent: () => pageRevealedAt !== undefined && deps.monotonic() - pageRevealedAt < PAGE_REVEAL_REFUSAL_MS };
}
