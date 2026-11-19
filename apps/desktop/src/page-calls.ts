// What the page may tell the shell, and how a call is checked (design 6.6): a notification to show, the unread count, a device that was
// attached, and what AIM is doing. The page is trusted with nothing, so every value is checked before the shell acts on it; a value that
// does not pass is no call at all. Plain logic: nothing here loads Electron.

/** What the page passes for a notification AIM recorded: its id, its words and the page it leads to (a path of the app itself). */
export interface PageNotice {
  id: number;
  title: string;
  body: string;
  href: string;
}

/** The four calls, as the shell does them (`shell.ts`). Each is fire-and-forget: the page is told nothing back. */
export interface PageCalls {
  notify: (notice: PageNotice) => void;
  setUnread: (count: number) => void;
  deviceAttached: () => void;
  setActivity: (text: string) => void;
}

/** The calls of a shell that has none: every one does nothing (handlers made for a test of something else). */
export const NO_PAGE_CALLS: PageCalls = { notify: () => undefined, setUnread: () => undefined, deviceAttached: () => undefined, setActivity: () => undefined };

/** The bounds of what a call may carry, in characters. */
export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 1000;
export const MAX_HREF_CHARS = 500;
/** The page's activity texts are short; the shell cuts one for the menu (`MAX_ACTIVITY_CHARS`), and refuses a text far past that. */
export const MAX_ACTIVITY_INPUT_CHARS = 200;

/** Whether `text` has at most `max` characters; an emoji is one. A text of more than twice `max` code units cannot, so it is not counted. */
function within(text: string, max: number): boolean {
  return text.length <= max * 2 && [...text].length <= max;
}

/**
 * Whether `href` is a path of the app itself: it starts with exactly one `/` (not `//host`, not `/\host`), holds no backslash and no
 * control character, and is at most `MAX_HREF_CHARS` long. Such a path, resolved against the app's origin, stays on it.
 */
export function isAppPath(href: unknown): href is string {
  if (typeof href !== 'string' || href.length === 0 || href.length > MAX_HREF_CHARS) return false;
  if (!href.startsWith('/') || href.startsWith('//')) return false;
  return !href.includes('\\') && !/\p{Cc}/u.test(href);
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** A control character (NUL, tab, line break, bell, DEL, the C1 block): a system notification would cut a text at a NUL, and shows the others as it pleases. */
const HAS_CONTROL = /\p{Cc}/u;
/** The same, but a line feed is allowed: a body may have several lines. */
const HAS_CONTROL_BUT_LINE_FEED = /[^\P{Cc}\n]/u;

const NOTICE_KEYS = ['id', 'title', 'body', 'href'];

/** The notice the page gave, checked and copied: exactly the four keys, a positive whole id, a title that is not empty and has no control character, a body with none but line feeds, and an `href` of the app. Anything else is `undefined`. */
export function parseNotice(payload: unknown): PageNotice | undefined {
  if (!isPlainRecord(payload)) return undefined;
  const keys = Object.keys(payload);
  if (keys.length !== NOTICE_KEYS.length || !NOTICE_KEYS.every((key) => keys.includes(key))) return undefined;
  const { id, title, body, href } = payload;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return undefined;
  if (typeof title !== 'string' || title.trim() === '' || !within(title, MAX_TITLE_CHARS) || HAS_CONTROL.test(title)) return undefined;
  if (typeof body !== 'string' || !within(body, MAX_BODY_CHARS) || HAS_CONTROL_BUT_LINE_FEED.test(body)) return undefined;
  if (!isAppPath(href)) return undefined;
  return { id, title, body, href };
}

/** The unread count the page gave: a whole number from 0 up, or `undefined`. */
export function parseUnread(payload: unknown): number | undefined {
  return typeof payload === 'number' && Number.isSafeInteger(payload) && payload >= 0 ? payload : undefined;
}

/** The activity text the page gave: a text of a bounded length (the empty one means no job is running), or `undefined`: a value that is not a text is no word at all. */
export function parseActivity(payload: unknown): string | undefined {
  return typeof payload === 'string' && payload.length <= MAX_ACTIVITY_INPUT_CHARS ? payload : undefined;
}
