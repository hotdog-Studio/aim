import type { AimEvent, StateSnapshot } from '@aim/core/events';
import { AUTOMATIC_HEADER, sessionExpired } from '../lib/api.ts';
import { applyEvent, emptyState, parseFrame } from './applyEvent.ts';

const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 10_000;
/** Three of the worker's 15 s pings: a stream that has said nothing for this long is taken as lost, however it looks to the browser. */
export const STREAM_SILENCE_MS = 45_000;
/**
 * After the stream drops, the check of the session waits this long (design 6.7). In the desktop app the supervisor tells the shell that the web ended, and the shell
 * stops sending anything to the port, within a few milliseconds of the web's end; a second gives it that time before the page sends a request to a port that may have
 * changed hands. A browser sees no other difference: the check, and the reconnect after it, come a second later.
 */
export const SESSION_CHECK_DELAY_MS = 1000;

/** What the hub tells a subscriber, in the order it happens. */
export type StreamSignal =
  /** The stream opened; `reconnect` is false for the hub's first open and true for every later one (a drop came before it). */
  | { type: 'open'; reconnect: boolean }
  | { type: 'closed' }
  | { type: 'frame'; event: AimEvent }
  /** An open's `/api/state` answer was dealt with: `applied` is false when it was not used (a `state` frame came first, or it failed). */
  | { type: 'snapshot'; snapshot: StateSnapshot | undefined; applied: boolean };

export interface SubscribeOptions {
  /** Runs when the stream failed because the session is gone; true when it dealt with that. Default: the hub goes to /login. */
  onUnauthorized?: () => boolean;
}

interface Subscriber extends SubscribeOptions {
  listener: (signal: StreamSignal) => void;
}

/** Where the hub sends the tab when the session is gone; an object so a spec can observe the navigation without leaving the page. */
export const navigation = { toLogin: (): void => window.location.assign('/login') };

/**
 * `GET /api/state`; undefined when it fails or answers non-2xx. Marked automatic: the hub asks on every
 * open, and no person is behind it, so it must not slide the session (the owner's D60).
 */
async function fetchSnapshot(): Promise<StateSnapshot | undefined> {
  try {
    const r = await fetch('/api/state', { credentials: 'same-origin', headers: { [AUTOMATIC_HEADER]: '1' } });
    return r.ok ? ((await r.json()) as StateSnapshot) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One `EventSource('/api/events')` and what it carries: the connect, backoff and resync logic that
 * `useEvents` once ran for itself (R322). The `EventsProvider` owns one for the tab; a `useEvents`
 * outside a provider owns a private one. Each open also fetches `/api/state`; that snapshot is
 * applied only if no `state` frame has arrived since the open (the worker's stream starts with
 * one, which is fresher). A dropped stream is retried with a backoff of 1 s doubling to 10 s,
 * unless `/api/state` then answers 401: the session is gone, so the subscribers' `onUnauthorized`
 * run, or the hub goes to /login.
 *
 * The hub folds every frame into its own snapshot (`unread` included), so a consumer that mounts
 * later (the page changed, the provider stayed) can start from the live state instead of its
 * server render, and `unread` is right for a tab no consumer is mounted in.
 */
export class EventHub {
  private snapshot: StateSnapshot;
  /** Whether `snapshot` is the worker's: a `state` frame or an applied `/api/state` answer has arrived on this connection. */
  private synced = false;
  private connected = false;
  /** Whether the stream has opened or failed at least once: from then on `connected` is the live truth, not a default. */
  private reached = false;
  /** Whether the stream has opened at least once: the next open is then a reconnect. */
  private opened = false;
  private readonly subscribers = new Set<Subscriber>();

  constructor(initialUnread = 0) {
    this.snapshot = { ...emptyState, unread_notifications: initialUnread };
  }

  /** Unread notifications: the server's count until a frame says otherwise. */
  get unread(): number {
    return this.snapshot.unread_notifications;
  }

  /** The stream's flag and, once the worker's state has arrived on it, the live snapshot. */
  peek(): { connected: boolean; reached: boolean; snapshot: StateSnapshot | undefined } {
    return { connected: this.connected, reached: this.reached, snapshot: this.synced ? this.snapshot : undefined };
  }

  /** Stable, so `useSyncExternalStore` can take it. Returns the unsubscribe. */
  readonly subscribe = (
    listener: (signal: StreamSignal) => void,
    options: SubscribeOptions = {},
  ): (() => void) => {
    const subscriber: Subscriber = { ...options, listener };
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  };

  private emit(signal: StreamSignal): void {
    for (const { listener } of this.subscribers) listener(signal);
  }

  private setConnected(connected: boolean): void {
    this.connected = connected;
    this.reached = true;
    if (!connected) this.synced = false;
    if (connected) {
      this.emit({ type: 'open', reconnect: this.opened });
      this.opened = true;
    } else {
      this.emit({ type: 'closed' });
    }
  }

  private sessionGone(): void {
    let handled = false;
    for (const { onUnauthorized } of this.subscribers)
      handled = (onUnauthorized?.() ?? false) || handled;
    if (!handled) navigation.toLogin();
  }

  /** Opens the stream; the returned function closes it (and may be followed by another `start`). */
  start(): () => void {
    let cancelled = false;
    let es: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let backoff = BACKOFF_START_MS;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    // The current open, and whether a state frame has arrived since it.
    let current: { stateFrame: boolean; countFrame: boolean } | undefined;

    /** Runs on every sign of life (a connect, an open, any frame); 45 s without one is a lost stream, as an error is. */
    const heard = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(onError, STREAM_SILENCE_MS);
    };
    const onOpen = () => {
      heard();
      const open = { stateFrame: false, countFrame: false };
      current = open;
      backoff = BACKOFF_START_MS;
      this.setConnected(true);
      fetchSnapshot()
        .then((snapshot) => {
          if (cancelled) return;
          const applied = snapshot !== undefined && current === open && !open.stateFrame;
          if (!applied) return this.emit({ type: 'snapshot', snapshot, applied });
          // A count frame since the open is newer than the answer's count.
          const taken = open.countFrame
            ? { ...snapshot, unread_notifications: this.unread }
            : snapshot;
          this.snapshot = taken;
          this.synced = true;
          this.emit({ type: 'snapshot', snapshot: taken, applied });
        })
        .catch(() => undefined);
    };
    const onMessage = (m: MessageEvent<string>) => {
      heard(); // any frame, a ping or one this UI skips, shows the stream is alive
      const event = parseFrame(m.data);
      if (!event || event.type === 'ping') return;
      if (event.type === 'state') {
        if (current) current.stateFrame = true;
        this.synced = true;
      } else if (
        current &&
        (event.type === 'notification' || event.type === 'notifications_read')
      ) {
        current.countFrame = true;
      }
      this.snapshot = applyEvent(this.snapshot, event);
      this.emit({ type: 'frame', event });
    };
    const reconnectLater = () => {
      const delay = backoff;
      backoff = Math.min(delay * 2, BACKOFF_MAX_MS);
      timer = setTimeout(connect, delay);
    };
    const onError = () => {
      clearTimeout(watchdog);
      es?.close();
      this.setConnected(false);
      // An EventSource cannot see the status code, so ask whether the session is what failed, after a second (`SESSION_CHECK_DELAY_MS`).
      clearTimeout(timer);
      timer = setTimeout(checkSession, SESSION_CHECK_DELAY_MS);
    };
    const checkSession = () => {
      sessionExpired({ automatic: true })
        .then((expired) => {
          if (cancelled) return;
          if (expired) this.sessionGone();
          else reconnectLater();
        })
        .catch(() => undefined);
    };
    function connect() {
      heard(); // a connection that never opens is as lost as one that opens and goes quiet
      es = new EventSource('/api/events');
      es.onopen = onOpen;
      es.onmessage = onMessage;
      es.onerror = onError;
    }

    connect();
    return () => {
      cancelled = true;
      es?.close();
      clearTimeout(timer);
      clearTimeout(watchdog);
      this.connected = false;
      this.synced = false;
    };
  }
}
