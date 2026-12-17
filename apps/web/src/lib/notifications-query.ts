import { NotificationsQuerySchema } from '@aim/core/events';
import type { AimEvent, NotificationsQuery } from '@aim/core/events';
import type { NotificationView } from '@aim/core/notifications';
import type { SearchParams } from './jobs-query.ts';
import { NOTIFICATIONS } from './notifications-ui.ts';

/** The page always shows this many entries; the JSON API keeps its own `per_page`. */
export const NOTIFICATIONS_PER_PAGE = 50;

/**
 * The `/notifications` page's query from its search params, as `catalogueQuery` does for jobs: a
 * repeated key counts once (its first value), empty values are dropped (the event filter form sends
 * '' for "Any"), and input the schema rejects shows the default first page, not an error.
 */
export function notificationsQuery(params: SearchParams): NotificationsQuery {
  const flat: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (key !== 'per_page' && first) flat[key] = first;
  }
  const parsed = NotificationsQuerySchema.safeParse(flat);
  return {
    ...(parsed.success ? parsed.data : NotificationsQuerySchema.parse({})),
    per_page: NOTIFICATIONS_PER_PAGE,
  };
}

/** The page's URL under `query`'s event filter, with `show` and `page` changed as given. */
export function notificationsHref(
  query: NotificationsQuery,
  change: { show?: NotificationsQuery['show']; page?: number } = {},
): string {
  const params = new URLSearchParams({ show: change.show ?? query.show });
  if (query.event !== undefined) params.set('event', query.event);
  const page = change.page ?? (change.show === undefined ? query.page : 1);
  if (page > 1) params.set('page', String(page));
  return `${NOTIFICATIONS}?${params.toString()}`;
}

/** What an empty list says: the filter in force, else whether anything is kept at all. */
export function emptyNotificationsText(query: NotificationsQuery): string {
  if (query.event !== undefined) return 'No matching notifications';
  return query.show === 'unread' ? 'No unread notifications' : 'No notifications yet';
}

/** Whether the page links: more than one page, or a page past the first (a stale link past the end then has a way back). */
export function showsNotificationPages(
  { page, per_page }: NotificationsQuery,
  total: number,
): boolean {
  return total > per_page || page > 1;
}

type NotificationFrame = Extract<AimEvent, { type: 'notification' }>;

/**
 * `items` after a `notification` frame (the page's live view). A new entry (`update: false`) goes
 * to the top of page 1 when it fits the filters in force: the event filter, and on "Unread" only an
 * unread entry; one already listed is not added twice. A delivery's outcome (`update: true`) swaps
 * that entry's deliveries and nothing else, so an entry marked read here stays read. An entry the
 * list does not hold is left alone. The list stays at the page size: an added entry pushes the
 * oldest off the bottom, while the page's count line and pagination stay the server's until a
 * reload (R431 amended).
 */
export function withNotification(
  items: readonly NotificationView[],
  frame: NotificationFrame,
  query: NotificationsQuery,
): NotificationView[] {
  const { notification } = frame;
  if (frame.update) {
    return items.map((n) =>
      n.id === notification.id ? { ...n, deliveries: notification.deliveries } : n,
    );
  }
  const fits =
    query.page === 1 &&
    (query.event === undefined || query.event === notification.event) &&
    (query.show === 'all' || !notification.read);
  if (!fits || items.some((n) => n.id === notification.id)) return [...items];
  return [notification, ...items].slice(0, query.per_page);
}

/** `GET /api/notifications` for the page `query` shows: what an open page fetches to resync its list. */
export function notificationsApiHref({ show, event, page, per_page }: NotificationsQuery): string {
  const params = new URLSearchParams({ show });
  if (event !== undefined) params.set('event', event);
  params.set('page', String(page));
  params.set('per_page', String(per_page));
  return `/api/notifications?${params.toString()}`;
}

/**
 * The list after a reconnect (Task 127b): `fetched`, the page the server holds now, replaces it. On page 1
 * the entries that arrived live while the request was in flight (`items` holds them, `askedWith`, the
 * ids held when it was sent, does not, and the answer lacks them: a frame can outrun the answer)
 * stay on top. Everything else `items` held is replaced, so an empty answer empties the list. The
 * result stops at the page size.
 *
 * `opened` holds the ids this visit marked read on opening (the page reads what it shows and leaves
 * it looking as it did): the entries of it that `items` still shows unread stay, and look unread,
 * although the server now answers them read (or, on Unread, leaves them out), so the list does not
 * change under the reader. The result is then newest first.
 */
export function resynced(
  items: readonly NotificationView[],
  fetched: readonly NotificationView[],
  query: NotificationsQuery,
  askedWith: ReadonlySet<number>,
  opened: ReadonlySet<number> = new Set(),
): NotificationView[] {
  const answered = new Set(fetched.map((n) => n.id));
  const kept = new Map(items.filter((n) => opened.has(n.id) && !n.read).map((n) => [n.id, n]));
  const arrived =
    query.page === 1
      ? items.filter((n) => !askedWith.has(n.id) && !answered.has(n.id) && !kept.has(n.id))
      : [];
  if (kept.size === 0) return [...arrived, ...fetched].slice(0, query.per_page);
  const asOpened = fetched.map((n) => (kept.has(n.id) ? { ...n, read: false } : n));
  const missing = [...kept.values()].filter((n) => !answered.has(n.id));
  return [...arrived, ...asOpened, ...missing]
    .toSorted((a, b) => b.id - a.id)
    .slice(0, query.per_page);
}

/** `items` with the entries `ids` (or, with `upTo`, every entry up to that id) marked read. */
export function markedRead(
  items: readonly NotificationView[],
  which: { ids: readonly number[] } | { upTo: number },
): NotificationView[] {
  const hit = (id: number): boolean =>
    'upTo' in which ? id <= which.upTo : which.ids.includes(id);
  return items.map((n) => (hit(n.id) && !n.read ? { ...n, read: true } : n));
}

/** The newest (highest) id among `items`; undefined for none. */
export function newestId(items: readonly NotificationView[]): number | undefined {
  return items.reduce<number | undefined>(
    (max, n) => (max === undefined || n.id > max ? n.id : max),
    undefined,
  );
}
