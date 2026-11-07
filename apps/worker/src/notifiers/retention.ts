import { and, desc, inArray, isNull, lt, notInArray, or } from 'drizzle-orm';
import { notificationLog, notifications } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { NOTIFICATION_KEEP_DAYS, NOTIFICATION_KEEP_MAX } from '@aim/core/notifications';
import { DAY_MS } from '../timing.ts';

/**
 * Keeps the notifications page to `days` days and the newest `max` entries (R321): removes the
 * rest, read or not, oldest first, with their `notification_log` rows (R330: no foreign key, so
 * both are deleted here, in one transaction). The log rows no entry holds (an event the inbox did
 * not keep, an outcome that finished after its entry was pruned, a row from before migration
 * 0005) go once `days` days old by their own time. Returns how many entries went.
 */
export function pruneNotifications(
  db: Db,
  now: Date = new Date(),
  days = NOTIFICATION_KEEP_DAYS,
  max = NOTIFICATION_KEEP_MAX,
): number {
  const cutoff = new Date(now.getTime() - days * DAY_MS).toISOString();
  return db.transaction((tx) => {
    const newest = tx
      .select({ id: notifications.id })
      .from(notifications)
      .orderBy(desc(notifications.id))
      .limit(max);
    const doomed = or(lt(notifications.ts, cutoff), notInArray(notifications.id, newest));
    tx.delete(notificationLog)
      .where(
        inArray(
          notificationLog.notification_id,
          tx.select({ id: notifications.id }).from(notifications).where(doomed),
        ),
      )
      .run();
    tx.delete(notificationLog)
      .where(and(isNull(notificationLog.notification_id), lt(notificationLog.ts, cutoff)))
      .run();
    return tx.delete(notifications).where(doomed).run().changes;
  });
}
