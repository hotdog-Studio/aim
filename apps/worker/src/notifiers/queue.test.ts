import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { jobLog, jobs, migrateDb, notificationLog, openDb, volumes } from '@aim/core/db';
import type { Db, JobRow, VolumeRow } from '@aim/core/db';
import type { AimEvent } from '@aim/core/events';
import type { NotifyEvent, NotifyEventName } from '@aim/core/notifications';
import type { NotifierType, NotifyMessage } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import { Bus } from '../bus.ts';
import { PluginRegistry } from '../plugins/registry.ts';
import { NotifyQueue } from './queue.ts';
import type { NotifyQueueDeps } from './queue.ts';

const T0 = Date.parse('2026-10-29T10:00:00.000Z');
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

let db: Db;
let bus: Bus;
let busEvents: AimEvent[];
let registry: PluginRegistry;
let settings: AppSettings;
/** Every `send` the recording notifier got, with the fake clock's offset from T0. */
let sends: Array<{ instance: string; msg: NotifyMessage; at: number }>;
let sendImpl: (msg: NotifyMessage) => Promise<void>;

const recordingType: NotifierType = {
  pluginKind: 'notifier',
  typeId: 'rec',
  displayName: 'Recorder',
  config: z.object({ topic: z.string().default('aim') }),
  create: (instance) => ({
    validate: async () => [],
    test: async () => ({ ok: true, message: 'ok' }),
    send: (msg) => {
      sends.push({ instance, msg, at: Date.now() - T0 });
      return sendImpl(msg);
    },
  }),
};

const throwingType: NotifierType = {
  pluginKind: 'notifier',
  typeId: 'bad',
  displayName: 'Bad',
  config: z.object({}),
  create: () => {
    throw new Error('cannot build the client');
  },
};

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  db = openDb(':memory:');
  migrateDb(db);
  bus = new Bus();
  busEvents = [];
  bus.on((e) => busEvents.push(e));
  registry = new PluginRegistry();
  registry.register(recordingType);
  registry.register(throwingType);
  sends = [];
  sendImpl = async () => {};
});

afterEach(() => {
  vi.useRealTimers();
  if (db.sqlite.open) db.sqlite.close();
});

function queueWith(notifiers: unknown[], extra: Partial<NotifyQueueDeps> = {}): NotifyQueue {
  settings = AppSettingsSchema.parse({ notifiers });
  return new NotifyQueue({ db, bus, registry, settings: () => settings, publicUrl: 'https://aim.local/', ...extra });
}

const phone = (extra: Record<string, unknown> = {}) => ({ id: 'phone', type: 'rec', name: 'Phone', ...extra });

/** The volume row of card "Card A" (label CARD). */
function cardA(): VolumeRow {
  db.insert(volumes).values({ id: 'v1', label: 'CARD', nickname: 'Card A' }).onConflictDoNothing().run();
  const volume = db.select().from(volumes).where(eq(volumes.id, 'v1')).get();
  if (volume === undefined) throw new Error('volume v1 was not stored');
  return volume;
}

/** A finished job of card "Card A" (12 files, 6.4 GB in 4 min 12 s), as the importer would send it. */
function jobEvent(name: NotifyEventName, status: string): NotifyEvent {
  const volume = cardA();
  const row = db
    .insert(jobs)
    .values({
      volume_id: 'v1',
      trigger: 'auto',
      status,
      files_done: 12,
      files_failed: status === 'success' ? 0 : 2,
      bytes_done: 6_400_000_000,
      started_at: '2026-10-29T09:00:00.000Z',
      finished_at: '2026-10-29T09:04:12.000Z',
      settings_snapshot: '{"secret":"x"}',
    })
    .returning()
    .get();
  const job: Partial<JobRow> = { ...row };
  delete job.settings_snapshot;
  return { name, at: iso(0), job: job as Omit<JobRow, 'settings_snapshot'>, volume };
}

const logRows = () => db.select().from(notificationLog).all();
const jobLogLines = () => db.select().from(jobLog).all().map((r) => `${r.job_id} ${r.level}: ${r.line}`);

describe('NotifyQueue', () => {
  it('sends only the events an enabled instance picked; job.problem is high priority', async () => {
    const q = queueWith([
      phone({ events: ['job.problem'] }),
      { id: 'off', type: 'rec', name: 'Off', enabled: false, events: ['job.finished', 'job.problem'] },
    ]);
    q.dispatch(jobEvent('job.finished', 'success'));
    const problem = jobEvent('job.problem', 'partial');
    q.dispatch(problem);
    await q.drain();

    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      instance: 'phone',
      msg: {
        event: problem,
        title: 'AIM: Card A imported',
        body: '12 files (6.4 GB) in 4 min 12 s. 2 failed.',
        url: `https://aim.local/jobs/${problem.job?.id}`,
        priority: 'high',
      },
    });
    expect(logRows()).toEqual([
      { ts: iso(0), notifier_id: 'phone', event: 'job.problem', job_id: problem.job?.id, ok: 1, error: null, notification_id: null },
    ]);
    expect(q.lastResults()).toEqual({ phone: { ok: true, at: iso(0) } });
  });

  it('renders the instance templates; a finished job is default priority', async () => {
    const q = queueWith([phone({ events: ['job.finished'], title: '{card} {status}', body: 'Job {job}: {message}' })], {
      publicUrl: undefined,
    });
    const ev = { ...jobEvent('job.finished', 'success'), message: 'all good' };
    q.dispatch(ev);
    await q.drain();
    expect(sends.map((s) => s.msg)).toEqual([
      { event: ev, title: 'Card A success', body: `Job ${ev.job?.id}: all good`, url: undefined, priority: 'default' },
    ]);
  });

  it('delivers one message at a time, in order', async () => {
    let release: () => void = () => {};
    sendImpl = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const q = queueWith([phone({ events: ['job.finished', 'card.removable'] })]);
    q.dispatch(jobEvent('job.finished', 'success'));
    q.dispatch({ name: 'card.removable', at: iso(0) });
    expect(q.pending()).toBe(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(sends.map((s) => s.msg.event.name)).toEqual(['job.finished']);

    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends.map((s) => s.msg.event.name)).toEqual(['job.finished', 'card.removable']);
    expect(q.pending()).toBe(1);
    release();
    await q.drain();
    expect(q.pending()).toBe(0);
  });

  it('retries a send that rejects twice: attempts at 0 s, +1 s and +5 s, then an ok row', async () => {
    let calls = 0;
    sendImpl = async () => {
      calls++;
      if (calls <= 2) throw new Error(`down ${calls}`);
    };
    const q = queueWith([phone({ events: ['job.finished'] })]);
    const ev = jobEvent('job.finished', 'success');
    q.dispatch(ev);
    await vi.advanceTimersByTimeAsync(6_000);
    await q.drain();

    expect(sends.map((s) => s.at)).toEqual([0, 1_000, 6_000]);
    expect(logRows()).toEqual([
      { ts: iso(6_000), notifier_id: 'phone', event: 'job.finished', job_id: ev.job?.id, ok: 1, error: null, notification_id: null },
    ]);
    expect(q.lastResults()).toEqual({ phone: { ok: true, at: iso(6_000) } });
    expect(jobLogLines()).toEqual([]);
  });

  it('gives up after 3 retries: an ok 0 row, lastResults failed and a job log warning', async () => {
    sendImpl = async () => {
      throw new Error('ntfy answered 500');
    };
    const q = queueWith([phone({ events: ['job.problem'] })]);
    const ev = jobEvent('job.problem', 'failed');
    q.dispatch(ev);
    await vi.runAllTimersAsync();
    await q.drain();

    expect(sends.map((s) => s.at)).toEqual([0, 1_000, 6_000, 26_000]);
    expect(logRows()).toEqual([
      {
        ts: iso(26_000),
        notifier_id: 'phone',
        event: 'job.problem',
        job_id: ev.job?.id,
        ok: 0,
        error: 'ntfy answered 500',
        notification_id: null,
      },
    ]);
    expect(q.lastResults()).toEqual({ phone: { ok: false, error: 'ntfy answered 500', at: iso(26_000) } });
    expect(q.lastResults().phone?.ok).toBe(false);
    const line = 'Notification "Phone" failed: ntfy answered 500';
    expect(jobLogLines()).toEqual([`${ev.job?.id} warn: ${line}`]);
    expect(busEvents).toContainEqual(expect.objectContaining({ type: 'log', job_id: ev.job?.id, level: 'warn', line }));
  });

  it('once shutting down, a failed attempt is final: an ok 0 row after one attempt, no backoff (R116)', async () => {
    sendImpl = async () => {
      throw new Error('ntfy answered 500');
    };
    const q = queueWith([phone({ events: ['job.problem'] })]);
    q.shuttingDown();
    const ev = jobEvent('job.problem', 'failed');
    q.dispatch(ev);
    await q.drain();

    expect(sends.map((s) => s.at)).toEqual([0]);
    expect(logRows()).toEqual([
      { ts: iso(0), notifier_id: 'phone', event: 'job.problem', job_id: ev.job?.id, ok: 0, error: 'ntfy answered 500', notification_id: null },
    ]);
  });

  it('shuttingDown() ends a retry wait at once with the last attempt failed (R116)', async () => {
    sendImpl = async () => {
      throw new Error('offline');
    };
    const q = queueWith([phone({ events: ['card.detected'] })]);
    q.dispatch({ name: 'card.detected', at: iso(0) });
    await vi.advanceTimersByTimeAsync(0);
    expect(sends).toHaveLength(1);
    expect(q.pending()).toBe(1);

    q.shuttingDown();
    await q.drain();
    expect(sends).toHaveLength(1);
    expect(logRows()).toMatchObject([{ ts: iso(0), ok: 0, error: 'offline' }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('abandons a send that has not settled after 10 s; its late rejection goes nowhere', async () => {
    sendImpl = () =>
      new Promise<void>((_, reject) => {
        setTimeout(() => reject(new Error('late')), 15_000);
      });
    const q = queueWith([phone({ events: ['job.finished'] })], { retries: 0 });
    q.dispatch(jobEvent('job.finished', 'success'));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(q.pending()).toBe(1);
    expect(logRows()).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(q.pending()).toBe(0);
    expect(logRows()).toMatchObject([{ ok: 0, error: 'Timed out after 10 s' }]);
    await vi.advanceTimersByTimeAsync(10_000); // the abandoned send rejects now, unobserved
    expect(logRows()).toHaveLength(1);
  });

  it('counts a send that throws synchronously as a failed attempt', async () => {
    sendImpl = () => {
      throw new Error('sync boom');
    };
    const q = queueWith([phone({ events: ['job.finished'] })], { retries: 0 });
    q.dispatch(jobEvent('job.finished', 'success'));
    await q.drain();
    expect(q.lastResults().phone).toMatchObject({ ok: false, error: 'sync boom' });
  });

  it('returns synchronously and never throws when an instance cannot be built; the others still send', async () => {
    const q = queueWith([
      { id: 'broken', type: 'bad', name: 'Broken' },
      { id: 'ghost', type: 'nope', name: 'Ghost' },
      { id: 'strict', type: 'rec', name: 'Strict', config: { topic: 5 } },
      phone(),
    ]);
    const ev = jobEvent('job.finished', 'success');
    expect(() => q.dispatch(ev)).not.toThrow();
    // Nothing awaited yet: the failures are already recorded and the good instance is queued.
    expect(q.pending()).toBe(1);
    expect(q.lastResults()).toEqual({
      broken: { ok: false, error: 'cannot build the client', at: iso(0) },
      ghost: { ok: false, error: 'Unknown notifier type "nope"', at: iso(0) },
      strict: { ok: false, error: expect.stringMatching(/^Invalid settings: topic: /), at: iso(0) },
    });

    await q.drain();
    expect(sends.map((s) => s.instance)).toEqual(['phone']);
    expect(logRows().map((r) => [r.notifier_id, r.ok])).toEqual([
      ['broken', 0],
      ['ghost', 0],
      ['strict', 0],
      ['phone', 1],
    ]);
    expect(jobLogLines()).toEqual([
      `${ev.job?.id} warn: Notification "Broken" failed: cannot build the client`,
      `${ev.job?.id} warn: Notification "Ghost" failed: Unknown notifier type "nope"`,
      expect.stringContaining('warn: Notification "Strict" failed: Invalid settings: topic: '),
    ]);
  });

  it('logs a system error without a job: job_id null and no job log line', async () => {
    sendImpl = async () => {
      throw new Error('offline');
    };
    const q = queueWith([phone({ title: 'AIM {event}', body: '{message}' })], { retries: 0 });
    q.dispatch({ name: 'system.error', at: iso(0), message: 'Plugin /config/plugins/x.mjs: boom' });
    await q.drain();
    expect(sends.map((s) => [s.msg.title, s.msg.body, s.msg.url, s.msg.priority])).toEqual([
      ['AIM system.error', 'Plugin /config/plugins/x.mjs: boom', undefined, 'default'],
    ]);
    expect(logRows()).toEqual([
      { ts: iso(0), notifier_id: 'phone', event: 'system.error', job_id: null, ok: 0, error: 'offline', notification_id: null },
    ]);
    expect(jobLogLines()).toEqual([]);
    expect(busEvents.filter((e) => e.type === 'log')).toEqual([]);
  });

  it('gives system and card events their own text while an instance keeps the default templates', async () => {
    const q = queueWith([phone({ events: ['job.finished', 'system.error', 'card.detected', 'card.removable'] })]);
    const volume = cardA();
    q.dispatch({ name: 'system.error', at: iso(0), message: 'Only 3.2 GB free on /import' });
    q.dispatch({ name: 'card.detected', at: iso(0), volume });
    q.dispatch({ name: 'card.removable', at: iso(0), volume });
    q.dispatch(jobEvent('job.finished', 'success'));
    await q.drain();
    expect(sends.map((s) => [s.msg.event.name, s.msg.title, s.msg.body])).toEqual([
      ['system.error', 'AIM: system error', 'Only 3.2 GB free on /import'],
      ['card.detected', 'AIM: Card A detected', ''],
      ['card.removable', 'AIM: Card A safe to remove', ''],
      ['job.finished', 'AIM: Card A imported', '12 files (6.4 GB) in 4 min 12 s. 0 failed.'],
    ]);
  });

  it('renders an edited template as written for every event; a field left at its default still gets the event text', async () => {
    const both = ['system.error', 'card.removable'];
    const q = queueWith([
      phone({ events: both, title: 'AIM {event}' }),
      { id: 'mail', type: 'rec', name: 'Mail', events: both, title: 'AIM {event}', body: '{card}: {message}' },
    ]);
    q.dispatch({ name: 'system.error', at: iso(0), message: 'boom' });
    q.dispatch({ name: 'card.removable', at: iso(0), volume: cardA() });
    await q.drain();
    expect(sends.map((s) => [s.instance, s.msg.title, s.msg.body])).toEqual([
      ['phone', 'AIM system.error', 'boom'],
      ['mail', 'AIM system.error', ': boom'],
      ['phone', 'AIM card.removable', ''],
      ['mail', 'AIM card.removable', 'Card A: '],
    ]);
  });

  it('keeps delivering when the database cannot be written: the message after a failed record still goes out', async () => {
    const q = queueWith([phone({ events: ['card.detected', 'card.removable'] })]);
    db.sqlite.close();
    q.dispatch({ name: 'card.detected', at: iso(0) });
    q.dispatch({ name: 'card.removable', at: iso(0) });
    await q.drain();
    expect(sends.map((s) => s.msg.event.name)).toEqual(['card.detected', 'card.removable']);
    expect(q.lastResults()).toEqual({ phone: { ok: true, at: iso(0) } });
  });

  it('repeats the last backoff entry for the retries beyond it', async () => {
    sendImpl = async () => {
      throw new Error('down');
    };
    const q = queueWith([phone({ events: ['card.detected'] })], { retries: 4, backoffMs: [1000, 5000] });
    q.dispatch({ name: 'card.detected', at: iso(0) });
    await vi.runAllTimersAsync();
    await q.drain();
    expect(sends.map((s) => s.at)).toEqual([0, 1_000, 6_000, 11_000, 16_000]);
    expect(logRows()).toMatchObject([{ ts: iso(16_000), ok: 0, error: 'down' }]);
  });

  it('holds a message dispatched during a backoff sleep behind the retried one, then sends it in order', async () => {
    let calls = 0;
    sendImpl = async () => {
      calls++;
      if (calls === 1) throw new Error('down');
    };
    const q = queueWith([phone({ events: ['card.detected', 'card.removable'] })]);
    q.dispatch({ name: 'card.detected', at: iso(0) });
    await vi.advanceTimersByTimeAsync(500);
    q.dispatch({ name: 'card.removable', at: iso(500) });
    expect(q.pending()).toBe(2);

    await vi.advanceTimersByTimeAsync(499);
    const sent = () => sends.map((s) => [s.msg.event.name, s.at]);
    expect(sent()).toEqual([['card.detected', 0]]);
    await vi.advanceTimersByTimeAsync(1);
    await q.drain();
    expect(sent()).toEqual([
      ['card.detected', 0],
      ['card.detected', 1_000],
      ['card.removable', 1_000],
    ]);
    expect(logRows().map((r) => [r.event, r.ok, r.ts])).toEqual([
      ['card.detected', 1, iso(1_000)],
      ['card.removable', 1, iso(1_000)],
    ]);
  });

  it('lastResults() holds the newest message per instance: an older delivery ending later never replaces it', async () => {
    let release: () => void = () => {};
    sendImpl = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const q = queueWith([phone({ events: ['card.detected'] })]);
    q.dispatch({ name: 'card.detected', at: iso(0) });
    await vi.advanceTimersByTimeAsync(0);
    expect(sends).toHaveLength(1);

    // The instance breaks while that message is still out: the next one fails at once.
    settings = AppSettingsSchema.parse({ notifiers: [phone({ events: ['card.detected'], config: { topic: 5 } })] });
    q.dispatch({ name: 'card.detected', at: iso(0) });
    const broken = { ok: false, error: expect.stringMatching(/^Invalid settings: topic: /), at: iso(0) };
    expect(q.lastResults()).toEqual({ phone: broken });

    await vi.advanceTimersByTimeAsync(1_000);
    release();
    await q.drain();
    expect(logRows().map((r) => [r.ok, r.ts])).toEqual([
      [0, iso(0)],
      [1, iso(1_000)],
    ]);
    expect(q.lastResults()).toEqual({ phone: broken });
  });

  it('lastResults() forgets an instance deleted from the settings, even one whose delivery ends afterwards', async () => {
    let release: () => void = () => {};
    sendImpl = (msg) =>
      msg.event.name === 'card.removable'
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : Promise.resolve();
    const mail = { id: 'mail', type: 'rec', name: 'Mail', events: ['card.removable'] };
    const q = queueWith([phone({ events: ['card.detected'] }), mail]);
    q.dispatch({ name: 'card.detected', at: iso(0) });
    q.dispatch({ name: 'card.removable', at: iso(0) });
    await vi.advanceTimersByTimeAsync(0);
    expect(q.lastResults()).toEqual({ phone: { ok: true, at: iso(0) } });

    settings = AppSettingsSchema.parse({ notifiers: [phone({ events: ['card.detected'] })] });
    release();
    await q.drain();
    expect(logRows().map((r) => r.notifier_id)).toEqual(['phone', 'mail']);
    expect(q.lastResults()).toEqual({ phone: { ok: true, at: iso(0) } });
  });

  it('lastResults() keeps every outcome while the settings cannot be read', async () => {
    let readable = true;
    settings = AppSettingsSchema.parse({ notifiers: [phone({ events: ['card.detected'] })] });
    const q = new NotifyQueue({
      db,
      bus,
      registry,
      settings: () => {
        if (!readable) throw new Error('settings row unreadable');
        return settings;
      },
    });
    q.dispatch({ name: 'card.detected', at: iso(0) });
    await q.drain();
    readable = false;
    expect(q.lastResults()).toEqual({ phone: { ok: true, at: iso(0) } });
  });

  it('clears its timers through the injected clearTimer: the attempt timeout and an ended retry wait', async () => {
    sendImpl = async () => {
      throw new Error('down');
    };
    const handles: Array<ReturnType<typeof setTimeout>> = [];
    const cleared: Array<ReturnType<typeof setTimeout>> = [];
    const q = queueWith([phone({ events: ['card.detected'] })], {
      setTimer: (fn, ms) => {
        const handle = setTimeout(fn, ms);
        handles.push(handle);
        return handle;
      },
      clearTimer: (handle) => {
        cleared.push(handle);
        clearTimeout(handle);
      },
    });
    q.dispatch({ name: 'card.detected', at: iso(0) });
    await vi.advanceTimersByTimeAsync(0);
    // The first attempt's timeout, then the first retry wait.
    expect(handles).toHaveLength(2);
    expect(cleared).toEqual([handles[0]]);

    q.shuttingDown();
    await q.drain();
    expect(cleared).toEqual(handles);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends nothing and never throws when the settings cannot be read', async () => {
    const q = new NotifyQueue({
      db,
      bus,
      registry,
      settings: () => {
        throw new Error('settings row unreadable');
      },
    });
    expect(() => q.dispatch({ name: 'system.error', at: iso(0) })).not.toThrow();
    await q.drain();
    expect(sends).toEqual([]);
  });
});
