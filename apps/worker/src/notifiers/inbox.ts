import { count, isNull } from 'drizzle-orm';
import { notifications } from '@aim/core/db';
import type { Db } from '@aim/core/db';

/** How many kept notifications are unread: the snapshot's `unread_notifications`. */
export function countUnread(db: Db): number {
  return db.select({ n: count() }).from(notifications).where(isNull(notifications.read_at)).get()?.n ?? 0;
}
