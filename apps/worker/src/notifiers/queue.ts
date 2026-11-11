import { eq } from 'drizzle-orm';
import { notifications } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { HealthView } from '@aim/core/events';
import { DEFAULT_BODY, DEFAULT_TITLE, jobTokens, renderNotification } from '@aim/core/notifications';
import type { NotifyEvent, NotifyEventName } from '@aim/core/notifications';
import type { Notifier, NotifyMessage } from '@aim/core/plugins';
import type { AppSettings, NotifierInstance } from '@aim/core/settings';
import type { Bus } from '../bus.ts';
import { jobLogger } from '../context.ts';
import { invalidSettings, messageOf } from '../errors.ts';
import type { PluginRegistry } from '../plugins/registry.ts';
import { countUnread, insertNotification, insertPendingDelivery, notificationView, recordDelivery } from './inbox.ts';
import { pruneNotifications } from './retention.ts';

export interface NotifyQueueDeps {
  db: Db;
  bus: Bus;
  registry: PluginRegistry;
  settings: () => AppSettings;
  /** Worker log lines: what the queue could not keep, record or prune (it never fails a caller over them). */
  log: (line: string) => void;
  /** `AIM_PUBLIC_URL`, for `{job_url}`. */
  publicUrl?: string;
  /** Retries after the first attempt. Default 3. */
  retries?: number;
  /** Wait before each retry; the last entry repeats. Default [1000, 5000, 20000]. */
  backoffMs?: number[];
  /** One attempt's limit; a send still pending then is abandoned. Default 10000. */
  timeoutMs?: number;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (handle: Timer) => void;
}

type Timer = ReturnType<typeof setTimeout>;
type NotifierResult = HealthView['notifiers'][string];

/** A message for one instance, waiting for or in delivery. */
interface Delivery {
  readonly instance: NotifierInstance;
  readonly notifier: Notifier;
  readonly msg: NotifyMessage;
  /** Which `dispatch()` it came from: the later one's outcome is the instance's last result. */
  readonly seq: number;
  /** The kept entry it belongs to; unset when the inbox did not keep the event (or could not write it). */
  readonly notificationId?: number;
}

/** An instance's last result, and the `dispatch()` it answers. */
interface LastResult {
  readonly seq: number;
  readonly result: NotifierResult;
}

const DEFAULT_RETRIES = 3;
const DEFAULT_BACKOFF_MS = [1000, 5000, 20000];
const DEFAULT_TIMEOUT_MS = 10_000;

interface Templates {
  readonly title: string;
  readonly body: string;
}

/** The core default templates describe a finished job; these replace them for the other events. */
const EVENT_TEMPLATES: Partial<Record<NotifyEventName, Templates>> = {
  'system.error': { title: 'AIM: system error', body: '{message}' },
  'card.detected': { title: 'AIM: {card} detected', body: '' },
  'card.removable': { title: 'AIM: {card} safe to remove', body: '' },
};

/** The instance's templates for `event`; a field still at its core default gets the event's own text. */
function templatesFor(instance: NotifierInstance, event: NotifyEventName): Templates {
  const own = EVENT_TEMPLATES[event];
  if (own === undefined) return instance;
  return {
    title: instance.title === DEFAULT_TITLE ? own.title : instance.title,
    body: instance.body === DEFAULT_BODY ? own.body : instance.body,
  };
}

/** The notifier's `send`; a synchronous throw becomes a rejection like any other failure. */
async function sendOnce(d: Delivery): Promise<void> {
  await d.notifier.send(d.msg);
}

/**
 * Notifications go out from here, one at a time in dispatch order. Each send is retried with
 * backoff; its outcome is a `notification_log` row, a job log line when it failed for a job, and
 * the instance's `lastResults()` entry. Nothing here ever fails a job.
 */
export class NotifyQueue {
  private readonly deps: NotifyQueueDeps;
  private readonly retries: number;
  private readonly backoffMs: readonly number[];
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly clearTimer: (handle: Timer) => void;
  private readonly waiting: Delivery[] = [];
  private readonly results = new Map<string, LastResult>();
  private dispatched = 0;
  private idleWaiters: Array<() => void> = [];
  /** Ends the retry wait in progress, if any. */
  private readonly retryWakers = new Set<() => void>();
  private busy = false;
  private stopping = false;

  constructor(deps: NotifyQueueDeps) {
    this.deps = deps;
    this.retries = deps.retries ?? DEFAULT_RETRIES;
    this.backoffMs = deps.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = deps.now ?? (() => new Date());
    this.setTimer = deps.setTimer ?? setTimeout;
    this.clearTimer = deps.clearTimer ?? clearTimeout;
  }

  /**
   * Keeps `ev` on the notifications page when `inbox_events` holds it, then queues it for every
   * enabled instance that picked it; returns at once and never throws. The entry and the
   * deliveries' pending rows are written here, not behind the queue, and the page hears of them
   * once they all exist (R329). A failed write only costs the entry its id.
   */
  dispatch(ev: NotifyEvent): void {
    const seq = ++this.dispatched;
    try {
      const app = this.deps.settings();
      const notificationId = app.general.inbox_events.includes(ev.name) ? this.keep(ev) : undefined;
      for (const instance of app.notifiers) {
        if (instance.enabled && instance.events.includes(ev.name)) this.enqueue(instance, ev, seq, notificationId);
      }
      if (notificationId !== undefined) this.announce(notificationId, app.notifiers, false);
    } catch (e) {
      // Unreadable settings keep nothing and send nothing; the caller (an import, a card) carries on regardless.
      this.deps.log(`notifications: ${ev.name} was not kept or sent: ${messageOf(e)}`);
    }
    this.pump();
  }

  /**
   * Per instance id, the outcome of the newest message that has one: an instance that cannot be
   * built fails a message at once, and a message dispatched before it but still queued or in
   * delivery then never replaces that. Instances no longer in the settings are dropped here.
   */
  lastResults(): HealthView['notifiers'] {
    this.forgetDeleted();
    return Object.fromEntries([...this.results].map(([id, last]) => [id, last.result]));
  }

  /** Messages queued plus the one in delivery. */
  pending(): number {
    return this.waiting.length + (this.busy ? 1 : 0);
  }

  /** Resolves once nothing is queued or in delivery. */
  drain(): Promise<void> {
    if (this.pending() === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /**
   * The worker is stopping (R116): from now on a failed attempt is final, with no backoff and no
   * retry, and a retry wait in progress ends at once with its last failure; so every message
   * left gets at most one attempt (one timeout) and the shutdown's drain bound holds.
   */
  shuttingDown(): void {
    this.stopping = true;
    // Each wake deletes only itself, which a Set's iteration allows; the rest are still visited.
    for (const wake of this.retryWakers) wake();
  }

  /** Drops the results of instances deleted from the settings; unreadable settings keep them all. */
  private forgetDeleted(): void {
    let ids: Set<string>;
    try {
      ids = new Set(this.deps.settings().notifiers.map((n) => n.id));
    } catch {
      return;
    }
    for (const id of this.results.keys()) {
      if (!ids.has(id)) this.results.delete(id);
    }
  }

  /**
   * Writes `ev`'s entry and applies the limits; its id, or undefined when the entry could not be written or the prune removed it at
   * once (its `ts` is the event's `at`, which the prune judges against the queue's clock: R419).
   */
  private keep(ev: NotifyEvent): number | undefined {
    let id: number;
    try {
      id = insertNotification(this.deps.db, ev);
    } catch (e) {
      this.deps.log(`notifications: could not keep ${ev.name} on the notifications page: ${messageOf(e)}`);
      return undefined;
    }
    try {
      pruneNotifications(this.deps.db, this.now());
    } catch (e) {
      // A failed prune leaves the entry (and its id) in place.
      this.deps.log(`notifications: could not prune old notifications: ${messageOf(e)}`);
    }
    return this.stillKept(id) ? id : undefined;
  }

  /** Whether entry `id` is on the page. A check that cannot be made counts as kept: the entry was written, and only the prune fails. */
  private stillKept(id: number): boolean {
    try {
      return this.deps.db.select({ id: notifications.id }).from(notifications).where(eq(notifications.id, id)).get() !== undefined;
    } catch {
      return true;
    }
  }

  /** The `notification` frame for entry `id`: a new entry, or (`update`) a delivery's outcome. */
  private announce(id: number, notifiers: readonly NotifierInstance[], update: boolean): void {
    const notification = notificationView(this.deps.db, id, notifiers);
    if (notification !== undefined) this.deps.bus.emit({ type: 'notification', notification, unread: countUnread(this.deps.db), update });
  }

  /** The instances now in the settings, for the names on a frame; none when they cannot be read. */
  private instances(): NotifierInstance[] {
    try {
      return this.deps.settings().notifiers;
    } catch {
      return [];
    }
  }

  /**
   * An instance that cannot be built is a failed delivery of its own, recorded now and left to the
   * entry's first frame to announce; the others are unaffected.
   */
  private enqueue(instance: NotifierInstance, ev: NotifyEvent, seq: number, notificationId: number | undefined): void {
    const notifier = this.notifierFor(instance);
    if (typeof notifier === 'string') {
      this.record(instance, ev, seq, notifier, notificationId, false);
      return;
    }
    if (notificationId !== undefined) this.markPending(instance, ev, notificationId);
    const tokens = jobTokens(ev, this.deps.publicUrl);
    const { title, body } = templatesFor(instance, ev.name);
    this.waiting.push({
      instance,
      notifier,
      seq,
      notificationId,
      msg: {
        event: ev,
        title: renderNotification(title, tokens),
        body: renderNotification(body, tokens),
        url: tokens.job_url || undefined,
        priority: ev.name === 'job.problem' ? 'high' : 'default',
      },
    });
  }

  /** The delivery's row, `ok` null until it has an outcome; one that cannot be written is inserted with its outcome instead. */
  private markPending(instance: NotifierInstance, ev: NotifyEvent, notificationId: number): void {
    try {
      insertPendingDelivery(this.deps.db, {
        notificationId,
        notifierId: instance.id,
        event: ev.name,
        jobId: ev.job?.id ?? null,
        ts: this.now().toISOString(),
      });
    } catch (e) {
      // record() inserts the row when the outcome is known.
      this.deps.log(`notifications: could not write the pending delivery to "${instance.name}": ${messageOf(e)}`);
    }
  }

  /** The instance's notifier, or why there is none. */
  private notifierFor(instance: NotifierInstance): Notifier | string {
    const type = this.deps.registry.notifiers.get(instance.type);
    if (type === undefined) return `Unknown notifier type "${instance.type}"`;
    try {
      const parsed = type.config.safeParse(instance.config);
      if (!parsed.success) return invalidSettings(parsed.error.issues);
      return type.create(instance.id, parsed.data);
    } catch (e) {
      return messageOf(e);
    }
  }

  /** Starts the next delivery unless one is running; wakes `drain()` once there is none. */
  private pump(): void {
    if (this.busy) return;
    const next = this.waiting.shift();
    if (next === undefined) {
      this.wakeIdle();
      return;
    }
    this.busy = true;
    const done = (): void => {
      this.busy = false;
      this.pump();
    };
    this.deliver(next).then(done, done);
  }

  private wakeIdle(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private async deliver(d: Delivery): Promise<void> {
    const error = await this.sendWithRetries(d, 0);
    this.record(d.instance, d.msg.event, d.seq, error, d.notificationId);
  }

  /** Resolves to the last attempt's error, or undefined once one attempt succeeded. */
  private async sendWithRetries(d: Delivery, attempt: number): Promise<string | undefined> {
    try {
      await this.attempt(d);
      return undefined;
    } catch (e) {
      if (attempt >= this.retries || this.stopping) return messageOf(e);
      await this.backoff(attempt);
      if (this.stopping) return messageOf(e);
      return this.sendWithRetries(d, attempt + 1);
    }
  }

  /** The wait before retry `attempt + 1`; `shuttingDown()` ends it early. */
  private backoff(attempt: number): Promise<void> {
    const wait = this.backoffMs[Math.min(attempt, this.backoffMs.length - 1)] ?? 0;
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        this.clearTimer(handle);
        this.retryWakers.delete(wake);
        resolve();
      };
      const handle = this.timer(wake, wait);
      this.retryWakers.add(wake);
    });
  }

  /**
   * One `send`, raced against the timeout. A send that loses is abandoned and settles on its own:
   * `Promise.race` keeps a handler on it, so its late failure is never an unhandled rejection.
   */
  private async attempt(d: Delivery): Promise<void> {
    const sending = sendOnce(d);
    let timer: Timer | undefined;
    const timeout = new Promise<never>((_, reject) => {
      const error = new Error(`Timed out after ${this.timeoutMs / 1000} s`);
      timer = this.timer(() => reject(error), this.timeoutMs);
    });
    try {
      await Promise.race([sending, timeout]);
    } finally {
      if (timer !== undefined) this.clearTimer(timer);
    }
  }

  /** A timer that never keeps the process alive on its own. */
  private timer(fn: () => void, ms: number): Timer {
    const handle = this.setTimer(fn, ms);
    handle.unref?.();
    return handle;
  }

  /**
   * The final outcome of message `seq` to one instance; it is the instance's last result unless a
   * later message already has one. It ends the delivery's row and, unless `announce` is off (the
   * entry's first frame is still to come), tells the page. A database that cannot be written is
   * logged and otherwise ignored.
   */
  private record(
    instance: NotifierInstance,
    ev: NotifyEvent,
    seq: number,
    error: string | undefined,
    notificationId: number | undefined,
    announce = true,
  ): void {
    const at = this.now().toISOString();
    if ((this.results.get(instance.id)?.seq ?? 0) < seq) {
      this.results.set(instance.id, { seq, result: error === undefined ? { ok: true, at } : { ok: false, error, at } });
    }
    const jobId = ev.job?.id ?? null;
    const { db, bus } = this.deps;
    const entry = notificationId === undefined ? {} : { notificationId, entryTs: ev.at };
    try {
      recordDelivery(db, { ...entry, notifierId: instance.id, event: ev.name, jobId, ts: at }, error);
      if (error !== undefined && jobId !== null) {
        const log = jobLogger(db, bus, jobId, this.now);
        log('warn', `Notification "${instance.name}" failed: ${error}`);
      }
      if (announce && notificationId !== undefined) this.announce(notificationId, this.instances(), true);
    } catch (e) {
      // The outcome stays in lastResults(); the queue keeps going.
      this.deps.log(`notifications: could not record the delivery to "${instance.name}": ${messageOf(e)}`);
    }
  }
}
