import { notificationLog } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { HealthView } from '@aim/core/events';
import { DEFAULT_BODY, DEFAULT_TITLE, jobTokens, renderNotification } from '@aim/core/notifications';
import type { NotifyEvent, NotifyEventName } from '@aim/core/notifications';
import type { Notifier, NotifyMessage } from '@aim/core/plugins';
import type { AppSettings, NotifierInstance } from '@aim/core/settings';
import type { Bus } from '../bus.ts';
import { jobLogger } from '../context.ts';
import { messageOf } from '../errors.ts';
import type { PluginRegistry } from '../plugins/registry.ts';

export interface NotifyQueueDeps {
  db: Db;
  bus: Bus;
  registry: PluginRegistry;
  settings: () => AppSettings;
  /** `AIM_PUBLIC_URL`, for `{job_url}`. */
  publicUrl?: string;
  /** Retries after the first attempt. Default 3. */
  retries?: number;
  /** Wait before each retry; the last entry repeats. Default [1000, 5000, 20000]. */
  backoffMs?: number[];
  /** One attempt's limit; a send still pending then is abandoned. Default 10000. */
  timeoutMs?: number;
  now?: () => Date;
  setTimer?: typeof setTimeout;
}

type NotifierResult = HealthView['notifiers'][string];

/** A message for one instance, waiting for or in delivery. */
interface Delivery {
  readonly instance: NotifierInstance;
  readonly notifier: Notifier;
  readonly msg: NotifyMessage;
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
  private readonly setTimer: typeof setTimeout;
  private readonly waiting: Delivery[] = [];
  private readonly results = new Map<string, NotifierResult>();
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
  }

  /** Queues `ev` for every enabled instance that picked it; returns at once and never throws. */
  dispatch(ev: NotifyEvent): void {
    try {
      for (const instance of this.deps.settings().notifiers) {
        if (instance.enabled && instance.events.includes(ev.name)) this.enqueue(instance, ev);
      }
    } catch {
      // Unreadable settings send nothing; the caller (an import, a card) carries on regardless.
    }
    this.pump();
  }

  /** The last delivery outcome per instance id. */
  lastResults(): HealthView['notifiers'] {
    return Object.fromEntries(this.results);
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

  /** An instance that cannot be built is a failed delivery of its own; the others are unaffected. */
  private enqueue(instance: NotifierInstance, ev: NotifyEvent): void {
    const notifier = this.notifierFor(instance);
    if (typeof notifier === 'string') {
      this.record(instance, ev, notifier);
      return;
    }
    const tokens = jobTokens(ev, this.deps.publicUrl);
    const { title, body } = templatesFor(instance, ev.name);
    this.waiting.push({
      instance,
      notifier,
      msg: {
        event: ev,
        title: renderNotification(title, tokens),
        body: renderNotification(body, tokens),
        url: tokens.job_url || undefined,
        priority: ev.name === 'job.problem' ? 'high' : 'default',
      },
    });
  }

  /** The instance's notifier, or why there is none. */
  private notifierFor(instance: NotifierInstance): Notifier | string {
    const type = this.deps.registry.notifiers.get(instance.type);
    if (type === undefined) return `Unknown notifier type "${instance.type}"`;
    try {
      const parsed = type.config.safeParse(instance.config);
      if (!parsed.success) {
        const issues = parsed.error.issues.map(
          (i) => `${i.path.map(String).join('.') || 'config'}: ${i.message}`,
        );
        return `Invalid settings: ${issues.join('; ')}`;
      }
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
    this.record(d.instance, d.msg.event, error);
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
        clearTimeout(handle);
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      const error = new Error(`Timed out after ${this.timeoutMs / 1000} s`);
      timer = this.timer(() => reject(error), this.timeoutMs);
    });
    try {
      await Promise.race([sending, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A timer that never keeps the process alive on its own. */
  private timer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const handle = this.setTimer(fn, ms);
    handle.unref?.();
    return handle;
  }

  /** The final outcome of one message to one instance; a database that cannot be written is ignored. */
  private record(instance: NotifierInstance, ev: NotifyEvent, error: string | undefined): void {
    const at = this.now().toISOString();
    this.results.set(instance.id, error === undefined ? { ok: true, at } : { ok: false, error, at });
    const jobId = ev.job?.id ?? null;
    const { db, bus } = this.deps;
    try {
      db.insert(notificationLog)
        .values({
          ts: at,
          notifier_id: instance.id,
          event: ev.name,
          job_id: jobId,
          ok: error === undefined ? 1 : 0,
          error: error ?? null,
        })
        .run();
      if (error !== undefined && jobId !== null) {
        const log = jobLogger(db, bus, jobId, this.now);
        log('warn', `Notification "${instance.name}" failed: ${error}`);
      }
    } catch {
      // The outcome stays in lastResults(); the queue keeps going.
    }
  }
}
