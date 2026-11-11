import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { migrateDb, notificationLog, notifications, openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { NotifyEvent } from '@aim/core/notifications';
import { AppSettingsSchema } from '@aim/core/settings';
import {
  countUnread,
  insertNotification,
  insertPendingDelivery,
  markRead,
  notificationView,
  recordDelivery,
} from './inbox.ts';

const AT = '2026-11-06T10:00:00.000Z';
const LATER = '2026-11-06T10:05:00.000Z';

let db: Db;

beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
});

afterEach(() => {
  db.sqlite.close();
});

const entry = { ts: AT, event: 'job.finished', level: 'info', title: 'Card A imported', body: '' };
const logRows = () => db.select().from(notificationLog).all();

/** `n` kept entries, ids 1..n, all unread. */
function keep(n: number): void {
  db.insert(notifications)
    .values(Array.from({ length: n }, () => entry))
    .run();
}

describe('countUnread', () => {
  it('counts the kept entries not yet read', () => {
    expect(countUnread(db)).toBe(0);
    db.insert(notifications)
      .values([entry, { ...entry, read_at: LATER }, { ...entry, event: 'system.error', level: 'error' }])
      .run();
    expect(countUnread(db)).toBe(2);
  });
});

describe('insertNotification', () => {
  it('keeps a system error with its message, no job and no card', () => {
    const id = insertNotification(db, { name: 'system.error', at: AT, message: 'Only 3.2 GB free on /import' });
    expect(db.select().from(notifications).all()).toEqual([
      {
        id,
        ts: AT,
        event: 'system.error',
        level: 'error',
        title: 'System error',
        body: 'Only 3.2 GB free on /import',
        job_id: null,
        volume_id: null,
        read_at: null,
      },
    ]);
  });

  it('keeps the job and the card of a job event; without a card row it takes the job’s volume id', () => {
    const job = { id: 7, volume_id: 'v9', status: 'failed', files_done: 0, files_failed: 1 };
    const withCard = insertNotification(db, {
      name: 'job.problem',
      at: AT,
      message: 'Device removed',
      job,
      volume: { id: 'v1', label: 'CARD', nickname: 'Card A' },
    } as unknown as NotifyEvent);
    const withoutCard = insertNotification(db, { name: 'job.problem', at: AT, message: 'interrupted', job } as unknown as NotifyEvent);
    const rows = db.select().from(notifications).all();
    expect(rows.map((r) => [r.id, r.job_id, r.volume_id, r.level])).toEqual([
      [withCard, 7, 'v1', 'error'],
      [withoutCard, 7, 'v9', 'error'],
    ]);
    expect(rows[0]?.title).toBe('Card A import failed');
  });

  it('keeps a card event with its volume and no job', () => {
    insertNotification(db, { name: 'card.detected', at: AT, volume: { id: 'v1', label: 'CARD', nickname: null } } as unknown as NotifyEvent);
    expect(db.select().from(notifications).get()).toMatchObject({
      event: 'card.detected',
      level: 'info',
      title: 'CARD detected',
      job_id: null,
      volume_id: 'v1',
    });
  });
});

describe('a delivery’s rows', () => {
  const pending = { notificationId: 1, entryTs: AT, notifierId: 'phone', event: 'job.finished' as const, jobId: 7, ts: AT };

  it('starts pending (ok null) and is updated in place by its outcome, once', () => {
    insertPendingDelivery(db, pending);
    expect(logRows()).toEqual([
      { ts: AT, notifier_id: 'phone', event: 'job.finished', job_id: 7, ok: null, error: null, notification_id: 1 },
    ]);

    keep(1);
    recordDelivery(db, { ...pending, ts: LATER }, 'ntfy answered 500');
    expect(logRows()).toEqual([
      { ts: LATER, notifier_id: 'phone', event: 'job.finished', job_id: 7, ok: 0, error: 'ntfy answered 500', notification_id: 1 },
    ]);

    // Only a pending row is updated: a second outcome for the same pair adds its own row.
    recordDelivery(db, { ...pending, ts: LATER }, undefined);
    expect(logRows().map((r) => [r.ok, r.notification_id])).toEqual([
      [0, 1],
      [1, 1],
    ]);
  });

  it('inserts the outcome when there is no pending row, with the id of an entry that is still there', () => {
    keep(1);
    recordDelivery(db, pending, undefined);
    expect(logRows()).toEqual([
      { ts: AT, notifier_id: 'phone', event: 'job.finished', job_id: 7, ok: 1, error: null, notification_id: 1 },
    ]);
  });

  it('inserts the outcome of an entry the prune already removed with no id at all (no orphan)', () => {
    recordDelivery(db, pending, 'boom');
    expect(logRows()).toEqual([
      { ts: AT, notifier_id: 'phone', event: 'job.finished', job_id: 7, ok: 0, error: 'boom', notification_id: null },
    ]);
  });

  it('does not attach the late outcome of a pruned entry to a new entry that reused its id', () => {
    // Entry 1 was pruned (a rowid is reused once the newest entry goes); entry 1 is now another event.
    db.insert(notifications).values({ ...entry, ts: LATER }).run();
    insertPendingDelivery(db, { notificationId: 1, notifierId: 'phone', event: 'job.finished', jobId: 8, ts: LATER });

    recordDelivery(db, pending, 'late failure');

    expect(logRows()).toEqual([
      { ts: LATER, notifier_id: 'phone', event: 'job.finished', job_id: 8, ok: null, error: null, notification_id: 1 },
      { ts: AT, notifier_id: 'phone', event: 'job.finished', job_id: 7, ok: 0, error: 'late failure', notification_id: null },
    ]);
  });

  it('inserts a delivery of an event the inbox did not keep with no id', () => {
    recordDelivery(db, { notifierId: 'phone', event: 'card.detected', jobId: null, ts: AT }, undefined);
    expect(logRows()).toEqual([
      { ts: AT, notifier_id: 'phone', event: 'card.detected', job_id: null, ok: 1, error: null, notification_id: null },
    ]);
  });
});

describe('notificationView', () => {
  const notifiers = AppSettingsSchema.parse({
    notifiers: [
      { id: 'phone', type: 'ntfy', name: 'Phone' },
      { id: 'mail', type: 'smtp', name: 'Mail' },
    ],
  }).notifiers;

  it('is the entry with its deliveries in the order they were queued: pending, sent and failed', () => {
    const id = insertNotification(db, {
      name: 'job.finished',
      at: AT,
      job: { id: 7, volume_id: 'v1', status: 'success', files_done: 3, files_failed: 0, bytes_done: 30 },
    } as unknown as NotifyEvent);
    for (const notifierId of ['phone', 'mail', 'gone']) {
      insertPendingDelivery(db, { notificationId: id, notifierId, event: 'job.finished' as const, jobId: 7, ts: AT });
    }
    recordDelivery(db, { notificationId: id, entryTs: AT, notifierId: 'phone', event: 'job.finished' as const, jobId: 7, ts: LATER }, undefined);
    recordDelivery(db, { notificationId: id, entryTs: AT, notifierId: 'gone', event: 'job.finished' as const, jobId: 7, ts: LATER }, 'down');

    expect(notificationView(db, id, notifiers)).toEqual({
      id,
      ts: AT,
      event: 'job.finished',
      level: 'info',
      title: 'v1 imported',
      body: '3 files (30 B).',
      href: '/jobs/7',
      read: false,
      deliveries: [
        { notifier_id: 'phone', name: 'Phone', type: 'ntfy', ok: true, ts: LATER },
        { notifier_id: 'mail', name: 'Mail', type: 'smtp', ok: null, ts: AT },
        // An instance deleted since shows its id, and has no type to show.
        { notifier_id: 'gone', name: 'gone', type: 'unknown', ok: false, error: 'down', ts: LATER },
      ],
    });
  });

  it('marks a read entry read, has no link for a system error and no deliveries without a log row', () => {
    db.insert(notifications).values({ ...entry, event: 'system.error', level: 'error', read_at: LATER }).run();
    expect(notificationView(db, 1, notifiers)).toMatchObject({ read: true, href: undefined, deliveries: [] });
  });

  it('shows a log row without a notifier or a time as it is', () => {
    keep(1);
    db.insert(notificationLog).values({ ok: 0, notification_id: 1 }).run();
    expect(notificationView(db, 1, notifiers)?.deliveries).toEqual([{ notifier_id: '', name: '', type: 'unknown', ok: false }]);
  });

  it('is undefined for an entry that is gone', () => {
    expect(notificationView(db, 99, notifiers)).toBeUndefined();
  });
});

describe('markRead', () => {
  const readAt = () => db.select({ id: notifications.id, read_at: notifications.read_at }).from(notifications).all();

  it('marks the listed ids and answers how many are still unread', () => {
    keep(4);
    expect(markRead(db, { ids: [1, 3] }, new Date(LATER))).toEqual({ unread: 2 });
    expect(readAt()).toEqual([
      { id: 1, read_at: LATER },
      { id: 2, read_at: null },
      { id: 3, read_at: LATER },
      { id: 4, read_at: null },
    ]);
  });

  it('marks everything up to an id and leaves a newer entry unread', () => {
    keep(4);
    expect(markRead(db, { up_to: 3 }, new Date(LATER))).toEqual({ unread: 1 });
    expect(readAt().map((r) => r.read_at)).toEqual([LATER, LATER, LATER, null]);
  });

  it('with an event marks only that event up to the id and leaves the other events unread (C5-04, D11)', () => {
    db.insert(notifications)
      .values([
        { ...entry, event: 'job.problem' },
        { ...entry, event: 'card.removable' },
        { ...entry, event: 'job.finished' },
        { ...entry, event: 'job.problem' },
        { ...entry, event: 'job.problem' },
      ])
      .run();
    expect(markRead(db, { up_to: 4, event: 'job.problem' }, new Date(LATER))).toEqual({ unread: 3 });
    expect(readAt().map((r) => r.read_at)).toEqual([LATER, null, null, LATER, null]);
  });

  it('touches unread entries only: an entry read earlier keeps its time', () => {
    keep(2);
    markRead(db, { ids: [1] }, new Date(AT));
    expect(markRead(db, { up_to: 2 }, new Date(LATER))).toEqual({ unread: 0 });
    expect(readAt().map((r) => r.read_at)).toEqual([AT, LATER]);
  });

  it('ignores ids that are not there', () => {
    keep(1);
    expect(markRead(db, { ids: [50, 51] }, new Date(LATER))).toEqual({ unread: 1 });
  });

  it('takes a list too long for SQLite’s variable limit', () => {
    keep(3);
    const ids = Array.from({ length: 40_000 }, (_, i) => i + 1);
    expect(markRead(db, { ids }, new Date(LATER))).toEqual({ unread: 0 });
    expect(db.select().from(notifications).where(eq(notifications.read_at, LATER)).all()).toHaveLength(3);
  });
});
