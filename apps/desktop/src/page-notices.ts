// When a notification AIM recorded is shown by the system (design 6.6, D109): only when the user cannot see the page, once for each id, and at
// most a few in a minute. How it is shown (a system notification or the tray's balloon) is `notify.ts`'s. Plain logic: the window, the clock
// and the notifier come in as parameters, and nothing here loads Electron.
//
// A notice that is not shown is not lost: AIM keeps every one in its own list, and the tray's icon shows the unread picture while any is unread.
import type { Notice } from './notify.ts';
import { MAX_HREF_CHARS, isAppPath } from './page-calls.ts';
import type { PageNotice } from './page-calls.ts';

/** At most this many are shown in any `SHOWN_WINDOW_MS`: a run of failures must not flood the desktop. */
export const MAX_SHOWN = 5;
export const SHOWN_WINDOW_MS = 60_000;
/** How many ids are remembered for "once per id"; ids only grow, so the oldest are the ones that cannot come again. */
export const MAX_REMEMBERED_IDS = 500;

/**
 * The query word by which a click names the entry it came from: the page at the other end reads it, marks that entry read as following its
 * link inside AIM does, and takes the word out of the address (`apps/web/src/lib/desktop-read.ts`, which `web-mirror.test.ts` compares).
 * The shell makes no request to AIM's API itself.
 */
export const READ_PARAM = 'aim_read';

/** A base for `URL`, which resolves a path of the app and is never read back out. */
const BASE = 'https://aim.invalid';

/**
 * `href` (a path of the app, checked) with `READ_PARAM=<id>` in its query, before any fragment. The path is returned as it was when `id` is not a
 * whole positive number or the longer path would pass `MAX_HREF_CHARS`: the click then only opens the page, and the entry stays unread.
 */
export function openingPath(href: string, id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0) return href;
  const url = new URL(href, BASE);
  url.searchParams.set(READ_PARAM, String(id));
  const path = `${url.pathname}${url.search}${url.hash}`;
  return path.length <= MAX_HREF_CHARS && isAppPath(path) ? path : href;
}

export interface PageNoticesDeps {
  /** Whether the user can see the page now: the window is shown, not minimised, and focused. A throw counts as "not seen". */
  seen: () => boolean;
  /** Shows a notice (`notify.ts`); `onClick` runs when the user clicks it. */
  show: (notice: Notice, onClick: () => void) => void;
  /** Opens the app at a path of its own: the window is shown and loads it. */
  open: (href: string) => void;
  /** The clock, in milliseconds. */
  now: () => number;
  log: (error: unknown) => void;
}

export interface PageNotices {
  /** The page passed a notification that is new now (already checked by `parseNotice`). Shows it or drops it; never throws. */
  accept: (notice: PageNotice) => void;
}

export function createPageNotices(deps: PageNoticesDeps): PageNotices {
  /** The ids that have been passed, oldest first. */
  const remembered = new Set<number>();
  /** When each of the last shown notices was shown. */
  let shownAt: number[] = [];

  const wasSeen = (): boolean => {
    try {
      return deps.seen();
    } catch (error) {
      deps.log(error);
      return false;
    }
  };

  /** Remembers `id`; false when it was remembered already. */
  function remember(id: number): boolean {
    if (remembered.has(id)) return false;
    remembered.add(id);
    if (remembered.size > MAX_REMEMBERED_IDS) {
      const [oldest] = remembered;
      if (oldest !== undefined) remembered.delete(oldest);
    }
    return true;
  }

  /** Whether one more may be shown now; when it may, the time is taken into the count. */
  function withinRate(): boolean {
    const time = deps.now();
    shownAt = shownAt.filter((at) => time - at < SHOWN_WINDOW_MS);
    if (shownAt.length >= MAX_SHOWN) return false;
    shownAt.push(time);
    return true;
  }

  return {
    accept: (notice) => {
      // A path that is not the app's own would take the window out of it: the click is never given one (the main process checked it already).
      if (!isAppPath(notice.href)) return;
      if (!remember(notice.id)) return;
      if (wasSeen() || !withinRate()) return;
      deps.show({ title: notice.title, body: notice.body }, () => deps.open(openingPath(notice.href, notice.id)));
    },
  };
}
