import { migrateDb, notificationLog, notifications, openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { pruneNotifications } from './retention.ts';

const NOW = new Date('2026-10-25T10:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

function memoryDb(): Db {
  const db = openDb(':memory:');
  migrateDb(db);
  return db;
}

describe('pruneNotifications (R321)', () => {
  const entry = (ts: string) => ({
    ts,
    event: 'job.finished',
    level: 'info',
    title: 'Card A imported',
    body: '',
  });
  const add = (db: Db, ts: string, read_at: string | null = null) =>
    db
      .insert(notifications)
      .values({ ...entry(ts), read_at })
      .returning({ id: notifications.id })
      .get().id;
  const logFor = (db: Db, notificationId: number | null, ts = daysAgo(1)) =>
    db
      .insert(notificationLog)
      .values({
        ts,
        notifier_id: 'phone',
        event: 'job.finished',
        ok: 1,
        notification_id: notificationId,
      })
      .run();
  const ids = (db: Db) =>
    db
      .select({ id: notifications.id })
      .from(notifications)
      .all()
      .map((r) => r.id);
  const logIds = (db: Db) =>
    db
      .select()
      .from(notificationLog)
      .all()
      .map((r) => r.notification_id);

  it('keeps an 89-day entry and removes a 91-day one, read or not, with its log rows', () => {
    const db = memoryDb();
    const old = add(db, daysAgo(91));
    const oldRead = add(db, daysAgo(120), daysAgo(100));
    const recent = add(db, daysAgo(89));
    for (const id of [old, oldRead, recent]) logFor(db, id);
    logFor(db, null);

    expect(pruneNotifications(db, NOW)).toBe(2);
    expect(ids(db)).toEqual([recent]);
    expect(logIds(db)).toEqual([recent, null]);
    expect(pruneNotifications(db, NOW)).toBe(0);
  });

  it('keeps the newest 1,000: the 1,001st entry removes the oldest, unread or not, with its log rows', () => {
    const db = memoryDb();
    const first = add(db, daysAgo(1));
    logFor(db, first);
    db.insert(notifications)
      .values(Array.from({ length: 999 }, () => entry(daysAgo(1))))
      .run();
    expect(pruneNotifications(db, NOW)).toBe(0);
    expect(ids(db)).toHaveLength(1000);

    add(db, daysAgo(0));
    expect(pruneNotifications(db, NOW)).toBe(1);
    expect(ids(db)).toHaveLength(1000);
    expect(ids(db)[0]).toBe(first + 1);
    expect(db.select().from(notificationLog).all()).toEqual([]);
  });

  it('takes its limits as arguments, the age first and the count too', () => {
    const db = memoryDb();
    const [a, b, c, d] = [
      add(db, daysAgo(10)),
      add(db, daysAgo(3)),
      add(db, daysAgo(2)),
      add(db, daysAgo(1)),
    ];
    expect(pruneNotifications(db, NOW, 5, 100)).toBe(1);
    expect(ids(db)).toEqual([b, c, d]);
    expect(pruneNotifications(db, NOW, 5, 2)).toBe(1);
    expect(ids(db)).toEqual([c, d]);
    expect(a).toBeLessThan(b);
  });

  it('removes entries and log rows together or not at all', () => {
    const db = memoryDb();
    const old = add(db, daysAgo(91));
    logFor(db, old);
    db.sqlite.exec(
      "create trigger no_delete before delete on notifications begin select raise(abort, 'locked'); end",
    );
    expect(() => pruneNotifications(db, NOW)).toThrow(/locked/);
    expect(db.select().from(notificationLog).all()).toHaveLength(1);
  });

  it('removes the log rows no entry holds once they are 90 days old by their own time, and keeps the newer ones (item 33)', () => {
    const db = memoryDb();
    const kept = add(db, daysAgo(1));
    logFor(db, null, daysAgo(91));
    logFor(db, null, daysAgo(89));
    logFor(db, kept, daysAgo(120));

    pruneNotifications(db, NOW);

    // The row of a kept entry goes with its entry alone, whatever its own time says.
    expect(
      db
        .select({ id: notificationLog.notification_id, ts: notificationLog.ts })
        .from(notificationLog)
        .all(),
    ).toEqual([
      { id: null, ts: daysAgo(89) },
      { id: kept, ts: daysAgo(120) },
    ]);
  });

  it('leaves a log row with no time at all alone: it cannot be told old', () => {
    const db = memoryDb();
    db.insert(notificationLog).values({ notifier_id: 'phone', event: 'job.finished', ok: 1 }).run();
    pruneNotifications(db, NOW);
    expect(db.select().from(notificationLog).all()).toHaveLength(1);
  });
});
