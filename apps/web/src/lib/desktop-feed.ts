// What the page tells the desktop app's shell (design 6.6, D109): the unread count, each new notification, a device being plugged in, and what
// AIM is doing. It reads only the tab's one event stream (the `EventHub` the layout already has) and calls the bridge's four calls; it holds no
// state of the app and decides nothing the shell decides (whether a notification is shown, whether the window opens). No React: the
// subscription is the hub's own, so a hidden window's page, which does not render, still passes everything on.
import type { AimEvent, DeviceState, DeviceView, JobView, StateSnapshot } from '@aim/core/events';
import type { NotificationView } from '@aim/core/notifications';
import type { StreamSignal } from '../hooks/event-hub.ts';
import { NOTICE_LIMITS } from './desktop.ts';
import type { AimDesktop, PageNotice } from './desktop.ts';

/** What the feed reads of the tab's event hub (`EventHub` has all of it). */
export interface FeedSource {
  /** Unread notifications: the server's count until a frame says otherwise (what the tab's icon reads). */
  readonly unread: number;
  /** The worker's live state, once it has arrived on the stream; `undefined` before, and while the stream is down. */
  peek: () => { snapshot: StateSnapshot | undefined };
  subscribe: (listener: (signal: StreamSignal) => void) => () => void;
}

/** Where a notification goes when its entry has no link, or one that is not a path of the app: the page that lists them. */
const NOTIFICATIONS_PATH = '/notifications';
/** What a notification is titled when its entry has no title: the system shows none without one. */
const FALLBACK_TITLE = 'AIM';
/** How many notification ids the feed remembers, so one frame heard twice is passed once. */
const MAX_REMEMBERED = 200;

/** `text` cut to at most `max` characters (an emoji is one), ending in an ellipsis when it was cut. */
function clip(text: string, max: number): string {
  const characters = [...text];
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join('')}…`;
}

/** `href` when it is a path of the app (the shell's `isAppPath`: one leading slash, no backslash, no control character, at most 500 characters), else the notifications page. */
export function appPath(href: string | undefined): string {
  const usable =
    href !== undefined &&
    href.length > 0 &&
    href.length <= NOTICE_LIMITS.href &&
    href.startsWith('/') &&
    !href.startsWith('//') &&
    !href.includes('\\') &&
    !/\p{Cc}/u.test(href);
  return usable ? href : NOTIFICATIONS_PATH;
}

/** The entry as the bridge's `notify` takes it: its words cut to what the shell accepts, and a link of the app. */
export function noticeOf(entry: NotificationView): PageNotice {
  return {
    id: entry.id,
    title: entry.title.trim() === '' ? FALLBACK_TITLE : clip(entry.title, NOTICE_LIMITS.title),
    body: clip(entry.body, NOTICE_LIMITS.body),
    href: appPath(entry.href),
  };
}

/**
 * The states of a device that AIM will or can import from: a card or camera just found, waiting, importing, finished, or one it could not read
 * (the card's row says why). A stick found not to be a camera card, an ignored device and an ejected one never count (the Cards page words them
 * as nothing to import).
 */
const ATTACHED_STATES: ReadonlySet<DeviceState> = new Set(['detected', 'waiting', 'importing', 'done', 'error']);

/**
 * Whether a device is something a person plugs in that AIM can import from. What its source `capabilities` declare says it, never its kind:
 * `removable` is a card or camera that is taken out ("Safe to remove", Unmount) - a card reader, a USB or network camera, a phone, a Windows
 * volume. A drop folder, an upload and a network source (rclone) declare none, so they are never plugged in.
 */
export function attachable(device: DeviceView): boolean {
  return device.capabilities.removable && ATTACHED_STATES.has(device.state);
}

/** What AIM is doing, in the words of the tray menu's second line: the empty text means no job is running. */
export function activityOf(jobs: readonly JobView[]): string {
  const running = jobs.filter((job) => job.status === 'running');
  const [only] = running;
  if (only === undefined) return '';
  if (running.length > 1) return `${running.length} imports running`;
  return only.files_total > 0 ? `Importing ${only.files_done} of ${only.files_total}` : 'Importing…';
}

/** Does `act`, and says nothing when it fails: the bridge is the shell's, and a page must go on without it. */
function attempt(act: () => void): void {
  try {
    act();
  } catch {
    // Nothing to tell: the shell is gone or refused, and the page does not depend on it.
  }
}

/**
 * Passes the four things to `bridge` from now on, and what the hub already holds: the unread count (once, and whenever it changes), each new
 * notification (`update: false`, once per id), a device that was plugged in, and the activity text (whenever it changes). Returns the function that
 * stops it. Call it only when there is a bridge: without one the page does nothing at all.
 *
 * A device counts as plugged in when it is not in the state the page first received (the stream's first `state` frame, or the first answer of
 * `/api/state`) and is not in a state the stream gave again after a reconnect, and its row is new: its id has not been seen, has been removed
 * (`device_removed`), or its row stood as `ejected` and is listed again (the same card plugged in again).
 */
export function startDesktopFeed(source: FeedSource, bridge: AimDesktop): () => void {
  /** The last state of every device the page knows, by id. */
  const states = new Map<string, DeviceState>();
  /** Whether the page knows what was there when it began: a device before that is not counted. */
  let baselined = false;
  const passed = new Set<number>();
  let lastUnread: number | undefined;
  let lastActivity: string | undefined;

  const baseline = (devices: readonly DeviceView[]): void => {
    states.clear();
    for (const device of devices) states.set(device.id, device.state);
    baselined = true;
  };

  const onDevice = (device: DeviceView): void => {
    const before = states.get(device.id);
    states.set(device.id, device.state);
    const arrived = before === undefined || before === 'ejected';
    if (baselined && arrived && attachable(device)) attempt(() => bridge.deviceAttached());
  };

  const onNotification = (entry: NotificationView): void => {
    if (passed.has(entry.id)) return;
    passed.add(entry.id);
    if (passed.size > MAX_REMEMBERED) {
      const [oldest] = passed;
      if (oldest !== undefined) passed.delete(oldest);
    }
    attempt(() => bridge.notify(noticeOf(entry)));
  };

  const onFrame = (event: AimEvent): void => {
    switch (event.type) {
      case 'state':
        baseline(event.state.devices);
        return;
      case 'device':
        onDevice(event.device);
        return;
      case 'device_removed':
        states.delete(event.id);
        return;
      case 'notification':
        if (!event.update) onNotification(event.notification);
        return;
      default:
    }
  };

  /** The count, once at the start and whenever it differs from the last one passed. */
  const syncUnread = (): void => {
    const count = source.unread;
    if (count === lastUnread) return;
    lastUnread = count;
    attempt(() => bridge.setUnread(count));
  };

  /** The activity text from the worker's state, when there is one; the first text is passed even when empty, so a text the shell kept from an earlier page is cleared. */
  const syncActivity = (): void => {
    const known = source.peek().snapshot;
    if (known === undefined) return;
    const text = activityOf(known.jobs);
    if (text === lastActivity) return;
    lastActivity = text;
    attempt(() => bridge.setActivity(text));
  };

  const onSignal = (signal: StreamSignal): void => {
    if (signal.type === 'frame') onFrame(signal.event);
    else if (signal.type === 'snapshot' && signal.applied && signal.snapshot !== undefined) baseline(signal.snapshot.devices);
    syncUnread();
    syncActivity();
  };

  const held = source.peek().snapshot;
  if (held !== undefined) baseline(held.devices);
  syncUnread();
  syncActivity();
  return source.subscribe(onSignal);
}

/**
 * What the page does about the desktop app: starts the feed when there is both a bridge and the tab's event hub, and otherwise does nothing at
 * all - it does not subscribe, read the hub or call anything. A browser has no bridge (`aimDesktop()` is `undefined`), and a page outside the
 * layout's provider has no hub. Returns the function that stops the feed, or `undefined` when none was started.
 */
export function connectDesktop(source: FeedSource | undefined, bridge: AimDesktop | undefined): (() => void) | undefined {
  return source === undefined || bridge === undefined ? undefined : startDesktopFeed(source, bridge);
}
