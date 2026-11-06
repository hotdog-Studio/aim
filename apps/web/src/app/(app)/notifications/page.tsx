import type { Metadata } from 'next';
import { connection } from 'next/server.js';
import { Pagination } from '../../../components/jobs/Pagination.tsx';
import { NotificationFilters } from '../../../components/notifications/NotificationFilters.tsx';
import { NotificationList } from '../../../components/notifications/NotificationList.tsx';
import type { SearchParams } from '../../../lib/jobs-query.ts';
import {
  notificationsHref,
  notificationsQuery,
  showsNotificationPages,
} from '../../../lib/notifications-query.ts';
import { getDb } from '../../../server/db.ts';
import { timeZone } from '../../../server/env.ts';
import { listNotifications } from '../../../server/queries.ts';
import { requireSessionRSC } from '../../../server/session-rsc.ts';

export const metadata: Metadata = { title: 'Notifications' };

/**
 * Notifications (`/notifications`): what AIM kept (the events Settings' "AIM" row selects), newest
 * first, "Unread" or "All", 50 to a page. The list follows the tab's event stream, so a new entry
 * appears on page 1 without a reload.
 */
export default async function NotificationsPage({
  searchParams,
}: Readonly<{ searchParams: Promise<SearchParams> }>) {
  await connection(); // never prerendered: reads SQLite
  await requireSessionRSC();
  const query = notificationsQuery(await searchParams);
  const tz = timeZone(); // times show in TZ, as everywhere (R78)
  const { items, total, page, per_page } = listNotifications(getDb(), query);
  const noun = query.show === 'unread' ? 'unread notification' : 'notification';
  return (
    <>
      <h1 className="mb-2 font-semibold">Notifications</h1>
      <NotificationFilters query={query} />
      {total > 0 && (
        <p className="mb-1 text-zinc-600 dark:text-zinc-400">
          {total === 1 ? `1 ${noun}` : `${total} ${noun}s`}
        </p>
      )}
      <NotificationList
        key={`${query.show}|${query.event ?? ''}|${query.page}`}
        items={items}
        query={query}
        tz={tz}
      />
      {showsNotificationPages(query, total) && (
        <Pagination
          page={page}
          per_page={per_page}
          total={total}
          href={(p) => notificationsHref(query, { page: p })}
        />
      )}
    </>
  );
}
