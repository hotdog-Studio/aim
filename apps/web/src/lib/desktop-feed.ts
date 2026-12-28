// What the page tells the desktop app's shell: the unread count, each new notification, a device being plugged in, and what
// AIM is doing. It reads only the tab's one event stream (the `EventHub` the layout already has) and calls the bridge's four calls; it holds no
// state of the app and decides nothing the shell decides (whether a notification is shown, whether the window opens). No React: the
// subscription is the hub's own, so a hidden window's page, which does not render, still passes everything on.
import type { AimEvent, DeviceState, DeviceView, JobView, StateSnapshot } from '@aim/core/events';
import type { NotificationView } from '@aim/core/notifications';
import { NOTICE_LIMITS } from './desktop.ts';
import type { AimDesktop, PageNotice } from './desktop.ts';

/**
 * What the hub tells a subscriber (the shape of `StreamSignal` in `hooks/event-hub.ts`, written out here so this module imports nothing of the
 * browser: the shell's own type check compiles it, to pin the page's path check to the shell's, `web-mirror.test.ts`).
 */
export type FeedSignal =
  | { type: 'open'; reconnect: boolean }
  | { type: 'closed' }
  | { type: 'frame'; event: AimEvent }
  | { type: 'snapshot'; snapshot: StateSnapshot | undefined; applied: boolean };

/** What the feed reads of the tab's event hub (`EventHub` has all of it). */
export interface FeedSource {
  /** Unread notifications: the server's count until a frame says otherwise (what the tab's icon reads). */
  readonly unread: number;
  /** The worker's live state, once it has arrived on the stream; `undefined` before, and while the stream is down. */
  peek: () => { snapshot: StateSnapshot | undefined };
  subscribe: (listener: (signal: FeedSignal) => void) => () => void;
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

/** A title as one line of text: every control character becomes a space (the shell refuses a title that has one), runs of white space are one space. */
const asTitle = (text: string): string => text.replaceAll(/[\p{Cc}\s]+/gu, ' ').trim();
/** A body as text: line breaks are line feeds, any other control character becomes a space (the shell refuses all but the line feed). */
const asBody = (text: string): string => text.replaceAll(/\r\n?/g, '\n').replaceAll(/[^\P{Cc}\n]+/gu, ' ');

/** The entry as the bridge's `notify` takes it: its words cut to what the shell accepts, and a link of the app. */
export function noticeOf(entry: NotificationView): PageNotice {
  const title = asTitle(entry.title);
  return {
    id: entry.id,
    title: title === '' ? FALLBACK_TITLE : clip(title, NOTICE_LIMITS.title),
    body: clip(asBody(entry.body), NOTICE_LIMITS.body),
    href: appPath(entry.href),
  };
}

/**
 * The states in which AIM has accepted a device as something to import from: waiting for the user, importing, or finished. The worker emits a
 * new card as `detected` BEFORE it opens it and decides (`apps/worker/src/devices-gate.ts`, `admit`): afterwards the same row becomes
 * `not_camera`, `ignored` or `error`, so `detected` says nothing, and none of those three, nor `ejected`, is ever a plug-in.
 */
const ACCEPTED_STATES: ReadonlySet<DeviceState> = new Set(['waiting', 'importing', 'done']);

/**
 * Whether a device's frame shows AIM has accepted something a person plugs in. What its source `capabilities` declare says it, never its kind:
 * `removable` is a card or camera that is taken out ("Safe to remove", Unmount): a card reader, a USB or network camera, a phone, a Windows
 * volume. A drop folder, an upload and a network source (rclone) declare none, so they are never plugged in.
 */
export function attachable(device: DeviceView): boolean {
  return device.capabilities.removable && ACCEPTED_STATES.has(device.state);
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
 * A PLUG-IN begins when a device id appears that the page did not know (after it knows what was there: the first `state` frame, the first applied
 * answer of `/api/state`, or what the hub held at the start), or returns after `device_removed`. It COUNTS, once, at its first frame in `waiting`,
 * `importing` or `done`. The devices the page first received are known and never plug-ins, whatever they reach afterwards, and a later `state` frame
 * (the worker sends one on a health or pause change, and again after a reconnect) makes no known device a plug-in; a device that came while the
 * stream was down is known too. A card ejected and plugged in again leaves with `device_removed` first (`devices.ts`, `forget`), so it is a new plug-in.
 */
export function startDesktopFeed(source: FeedSource, bridge: AimDesktop): () => void {
  /** Where each device the page knows stands: `known` (there before, or already told), `plugging` (a plug-in that has not been accepted yet), `counted`. */
  const standing = new Map<string, 'known' | 'plugging' | 'counted'>();
  /** Whether the page knows what was there when it began: a device frame before that is not a plug-in. */
  let baselined = false;
  const passed = new Set<number>();
  let lastUnread: number | undefined;
  let lastActivity: string | undefined;

  /** One frame of a device. `announced`: it came as a `device` frame (the worker saying so now), not as part of a state. */
  const observe = (device: DeviceView, announced: boolean): void => {
    let now = standing.get(device.id);
    now ??= announced && baselined ? 'plugging' : 'known';
    if (now === 'plugging' && attachable(device)) {
      now = 'counted';
      attempt(() => bridge.deviceAttached());
    }
    standing.set(device.id, now);
  };

  /** A state (a frame, an answer, or what the hub held): devices not in it have left; the ones in it that the page did not know are known, not plug-ins. */
  const takeState = (devices: readonly DeviceView[]): void => {
    const present = new Set(devices.map((device) => device.id));
    for (const id of standing.keys()) if (!present.has(id)) standing.delete(id);
    for (const device of devices) observe(device, false);
    baselined = true;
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
        takeState(event.state.devices);
        return;
      case 'device':
        observe(event.device, true);
        return;
      case 'device_removed':
        standing.delete(event.id);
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

  const onSignal = (signal: FeedSignal): void => {
    if (signal.type === 'frame') onFrame(signal.event);
    else if (signal.type === 'snapshot' && signal.applied && signal.snapshot !== undefined) takeState(signal.snapshot.devices);
    syncUnread();
    syncActivity();
  };

  const held = source.peek().snapshot;
  if (held !== undefined) takeState(held.devices);
  syncUnread();
  syncActivity();
  const unsubscribe = source.subscribe(onSignal);
  // A feed that stops (the layout it lives in is gone, as for a page outside the app's own layout) says nothing runs, so the shell does not keep a line that nobody follows.
  return () => {
    unsubscribe();
    attempt(() => bridge.setActivity(''));
  };
}

/**
 * What the page does about the desktop app: starts the feed when there is both a bridge and the tab's event hub, and otherwise does nothing at
 * all - it does not subscribe, read the hub or call anything. A browser has no bridge (`aimDesktop()` is `undefined`), and a page outside the
 * layout's provider has no hub. Returns the function that stops the feed, or `undefined` when none was started.
 */
export function connectDesktop(source: FeedSource | undefined, bridge: AimDesktop | undefined): (() => void) | undefined {
  return source === undefined || bridge === undefined ? undefined : startDesktopFeed(source, bridge);
}
