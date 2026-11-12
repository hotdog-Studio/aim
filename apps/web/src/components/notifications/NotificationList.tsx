'use client';

import { useState } from 'react';
import type { ReactElement } from 'react';
import type { NotificationsQuery } from '@aim/core/events';
import type { NotificationView } from '@aim/core/notifications';
import { useEventFrames, useStreamReconnect } from '../../hooks/EventsProvider.tsx';
import { api, errorMessages } from '../../lib/api.ts';
import {
  emptyNotificationsText,
  markedRead,
  newestId,
  notificationsApiHref,
  resynced,
  withNotification,
} from '../../lib/notifications-query.ts';
import { Button } from '../ui/Button.tsx';
import { ERROR, MUTED } from '../ui/text.ts';
import { NotificationEntry } from './NotificationEntry.tsx';

type MarkBody = { ids: number[] } | { up_to: number; event?: NotificationsQuery['event'] };

/** `POST /api/notifications/read`: the answer's unread count reaches the bell through the `notifications_read` frame. */
const sendRead = (body: MarkBody): Promise<{ unread: number }> =>
  api('/api/notifications/read', { method: 'POST', json: body });

/**
 * The page's entries (server-rendered, newest first), kept live: a new entry from the tab's stream
 * goes on top of page 1 when it fits the filters (the oldest beyond the page size drops off the
 * bottom; the count line and pagination stay the server render's until a reload), and a delivery's
 * outcome updates the entry's deliveries. After the stream reconnects the list is fetched again,
 * since the frames of the gap are lost. "Mark read" and "Mark all read" grey entries here through
 * their own answers; another tab's marking changes the bell's count but not this list until the next
 * reconnect or reload. "Mark all read" sends the newest id shown (R319), and under an event filter
 * the event too, so only that event's entries are marked (C5-04, D11). The page keys this
 * component by its query, so a filter or page change starts from the new server list.
 */
export function NotificationList({
  items: initial,
  query,
  tz,
}: Readonly<{ items: NotificationView[]; query: NotificationsQuery; tz: string }>): ReactElement {
  const [items, setItems] = useState(initial);
  /** What is being marked, by entry id or 'all': a set, so one answer ending never clears another's busy state. */
  const [working, setWorking] = useState<ReadonlySet<number | 'all'>>(new Set());
  const [error, setError] = useState<string>();

  useEventFrames((event) => {
    if (event.type === 'notification')
      setItems((current) => withNotification(current, event, query));
  });

  // Frames sent while the stream was down are lost: fetch the page again (Task 127b). The answer replaces
  // the list; a failed fetch leaves it as it was, and the next reconnect or a reload tries again.
  useStreamReconnect(() => {
    // The ids held now: an entry the list gains before the answer comes is a live one, and stays.
    const askedWith = new Set(items.map((n) => n.id));
    api<{ items: NotificationView[] }>(notificationsApiHref(query), { automatic: true })
      .then((page) => setItems((current) => resynced(current, page.items, query, askedWith)))
      .catch(() => undefined);
  });

  /** Sends `body`; on success `apply` greys the entries. `key` is what shows busy meanwhile. */
  async function mark(
    key: number | 'all',
    body: MarkBody,
    apply: (list: NotificationView[]) => NotificationView[],
  ): Promise<void> {
    setWorking((busy) => new Set(busy).add(key));
    setError(undefined);
    try {
      await sendRead(body);
      setItems(apply);
    } catch (err) {
      setError(errorMessages(err)[0]);
    } finally {
      setWorking((busy) => {
        const rest = new Set(busy);
        rest.delete(key);
        return rest;
      });
    }
  }

  const newest = newestId(items);
  const anyUnread = items.some((n) => !n.read);
  return (
    <>
      {error && (
        <p role="alert" className={`mb-2 ${ERROR}`}>
          Not marked read: {error}
        </p>
      )}
      {anyUnread && newest !== undefined && (
        <div className="mb-2">
          <Button
            size="sm"
            loading={working.has('all')}
            onClick={() =>
              void mark(
                'all',
                { up_to: newest, ...(query.event === undefined ? {} : { event: query.event }) },
                (list) => markedRead(list, { upTo: newest }),
              )
            }
          >
            Mark all read
          </Button>
        </div>
      )}
      {items.length === 0 ? (
        <p className={MUTED}>{emptyNotificationsText(query)}</p>
      ) : (
        <ul className="space-y-1">
          {items.map((entry) => (
            <NotificationEntry
              key={entry.id}
              entry={entry}
              tz={tz}
              busy={working.has(entry.id)}
              onMarkRead={(id) =>
                void mark(id, { ids: [id] }, (list) => markedRead(list, { ids: [id] }))
              }
              onFollow={(id) => {
                // Following the link is reading it: send and go, whatever the answer.
                setItems((list) => markedRead(list, { ids: [id] }));
                sendRead({ ids: [id] }).catch(() => undefined);
              }}
            />
          ))}
        </ul>
      )}
    </>
  );
}
