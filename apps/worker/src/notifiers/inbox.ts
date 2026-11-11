import { and, asc, count, eq, isNull, lte, sql } from 'drizzle-orm';
import { notificationLog, notifications } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { MarkReadBody } from '@aim/core/events';
import { inAppText, notificationHref, notificationLevel } from '@aim/core/notifications';
import type { NotificationDelivery, NotificationView, NotifyEvent, NotifyEventName } from '@aim/core/notifications';
import type { NotifierInstance } from '@aim/core/settings';

/** How many kept notifications are unread: the snapshot's `unread_notifications`. */
export function countUnread(db: Db): number {
  return db.select({ n: count() }).from(notifications).where(isNull(notifications.read_at)).get()?.n ?? 0;
}

/** Keeps `ev` as a new unread entry (R316) and returns its id. */
export function insertNotification(db: Db, ev: NotifyEvent): number {
  const { title, body } = inAppText(ev);
  return db
    .insert(notifications)
    .values({
      ts: ev.at,
      event: ev.name,
      level: notificationLevel(ev),
      title,
      body,
      job_id: ev.job?.id ?? null,
      volume_id: ev.volume?.id ?? ev.job?.volume_id ?? null,
      read_at: null,
    })
    .returning({ id: notifications.id })
    .get().id;
}

/** One instance's delivery of an event: the `notification_log` row, which an entry's deliveries share. */
export interface DeliveryKey {
  /** The kept entry it belongs to; unset when the inbox did not keep the event. */
  notificationId?: number;
  notifierId: string;
  event: NotifyEventName;
  jobId: number | null;
  ts: string;
}

/** The row of a delivery just queued: `ok` is null until it has an outcome (R329). */
export function insertPendingDelivery(db: Db, d: DeliveryKey & { notificationId: number }): void {
  db.insert(notificationLog)
    .values({ ts: d.ts, notifier_id: d.notifierId, event: d.event, job_id: d.jobId, ok: null, error: null, notification_id: d.notificationId })
    .run();
}

/**
 * A delivery's outcome: with an entry, the entry's id and its `ts` (the event's `at`, which
 * `insertNotification` stores), so an outcome that comes after its entry was pruned cannot be
 * taken for the entry that reused its id.
 */
export type DeliveryOutcome = Omit<DeliveryKey, 'notificationId'> &
  ({ notificationId: number; entryTs: string } | { notificationId?: undefined; entryTs?: undefined });

/**
 * The outcome of a delivery: it ends the pending row when there is one, else (an instance that
 * could not be built, a pending row that could not be written, or an event the inbox did not keep)
 * it is a row of its own. The id is stored only while its entry (the same id and `ts`) still
 * exists, so a delivery that outlives the prune leaves no orphan (R330: there is no foreign key
 * to refuse one) and never lands on a later entry that took the id (rowids are reused).
 */
export function recordDelivery(db: Db, d: DeliveryOutcome, error: string | undefined): void {
  const ok = error === undefined ? 1 : 0;
  if (d.notificationId !== undefined) {
    const ended = db
      .update(notificationLog)
      .set({ ts: d.ts, ok, error: error ?? null })
      .where(
        and(
          eq(notificationLog.notification_id, d.notificationId),
          eq(notificationLog.notifier_id, d.notifierId),
          isNull(notificationLog.ok),
          sql`exists (select 1 from notifications where id = ${d.notificationId} and ts = ${d.entryTs})`,
        ),
      )
      .run();
    if (ended.changes > 0) return;
  }
  const entry =
    d.notificationId === undefined
      ? null
      : sql<number | null>`(select id from notifications where id = ${d.notificationId} and ts = ${d.entryTs})`;
  db.insert(notificationLog)
    .values({ ts: d.ts, notifier_id: d.notifierId, event: d.event, job_id: d.jobId, ok, error: error ?? null, notification_id: entry })
    .run();
}

/**
 * Entry `id` as the page and the bus frames show it, with its deliveries in the order they were
 * queued; undefined once it is gone. An instance deleted since shows its id and no type.
 */
export function notificationView(db: Db, id: number, notifiers: readonly NotifierInstance[]): NotificationView | undefined {
  const row = db.select().from(notifications).where(eq(notifications.id, id)).get();
  if (row === undefined) return undefined;
  const log = db
    .select()
    .from(notificationLog)
    .where(eq(notificationLog.notification_id, id))
    .orderBy(asc(sql`rowid`))
    .all();
  const deliveries = log.map((l): NotificationDelivery => {
    const instance = notifiers.find((n) => n.id === l.notifier_id);
    const notifierId = l.notifier_id ?? '';
    return {
      notifier_id: notifierId,
      name: instance?.name ?? notifierId,
      type: instance?.type ?? 'unknown',
      ok: l.ok === null ? null : l.ok === 1,
      ...(l.error === null ? {} : { error: l.error }),
      ...(l.ts === null ? {} : { ts: l.ts }),
    };
  });
  return {
    id: row.id,
    ts: row.ts,
    event: row.event as NotifyEventName,
    level: row.level as NotificationView['level'],
    title: row.title,
    body: row.body,
    href: notificationHref(row),
    read: row.read_at !== null,
    deliveries,
  };
}

/**
 * Marks unread entries read: the listed `ids`, or everything up to `up_to` (R319), of one event only
 * when `event` is given (C5-04, D11). An entry read already keeps its time. The ids go in as one JSON parameter, so a long list meets no SQLite
 * variable limit. Answers how many are unread now.
 */
export function markRead(db: Db, body: MarkReadBody, now: Date): { unread: number } {
  const eventFilter = 'ids' in body || body.event === undefined ? undefined : eq(notifications.event, body.event);
  const chosen =
    'ids' in body
      ? sql`${notifications.id} in (select value from json_each(${JSON.stringify(body.ids)}))`
      : and(lte(notifications.id, body.up_to), eventFilter);
  db.update(notifications)
    .set({ read_at: now.toISOString() })
    .where(and(isNull(notifications.read_at), chosen))
    .run();
  return { unread: countUnread(db) };
}
