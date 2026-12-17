'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { NotificationsQuery } from '@aim/core/events';
import type { NotificationView } from '@aim/core/notifications';
import { useEventFrames, useStreamReconnect, useUnreadCount } from '../../hooks/EventsProvider.tsx';
import { api, errorMessages } from '../../lib/api.ts';
import { aimDesktop } from '../../lib/desktop.ts';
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
const sendRead = (body: MarkBody, automatic = false): Promise<{ unread: number }> =>
  api('/api/notifications/read', { method: 'POST', json: body, automatic });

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
 *
 * Opening the page reads what it shows: every unread entry in the list is marked read (the entries
 * of other pages and the ones an event filter hides are not on it, so they stay unread), as soon as
 * the document is visible, and an entry that arrives live while it is visible the same. The entries
 * keep the look they had (they are not greyed and the Unread list does not empty under the reader,
 * also not after a reconnect); they lose their "Mark read", and "Mark all read" stays for what is
 * still unread. A mark that is refused changes nothing the person sees: the entry stays unread
 * with its button. A page nobody has open marks nothing: this is an effect of the browser (a
 * server render or a prefetch never runs it), and a hidden tab or window waits until it is seen.
 * The mark for an entry that arrives live is an automatic request (it must not slide a browser's
 * session, D60); the ones on opening and on becoming seen are the person's.
 *
 * "Mark all read" shows while the list holds an unread entry, and on page 1 without an event filter
 * also while the bell counts any unread (what it sends covers every entry up to the newest one shown,
 * so there it is everything unread); it goes when the count reaches 0.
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
  /** The ids the page marked read on opening: shown as they were, and no more offered "Mark read". */
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set());
  /** The ids sent on opening and not refused: one entry is sent once however often the list changes. */
  const sentOnOpen = useRef(new Set<number>());
  /** `opened`, as of now: an answer that comes later reads it here, not the render that asked. */
  const openedNow = useRef<ReadonlySet<number>>(opened);
  /** Whether the effect below has run: a run after the first follows a change of the list (a live entry), which no person caused. */
  const listed = useRef(false);
  const unreadCount = useUnreadCount();

  useEffect(() => {
    const readWhatIsSeen = (automatic: boolean): void => {
      if (document.visibilityState !== 'visible') return;
      // In the app the window is made with background throttling off, so one hidden to the tray very likely still says `visible`: there "seen" also needs the focus (the shell's own meaning of in front).
      if (aimDesktop() !== undefined && !document.hasFocus()) return;
      const ids = items.filter((n) => !n.read && !sentOnOpen.current.has(n.id)).map((n) => n.id);
      if (ids.length === 0) return;
      for (const id of ids) sentOnOpen.current.add(id);
      sendRead({ ids }, automatic)
        .then(() => {
          openedNow.current = new Set([...openedNow.current, ...ids]);
          setOpened(openedNow.current);
        })
        .catch(() => {
          for (const id of ids) sentOnOpen.current.delete(id);
        });
    };
    readWhatIsSeen(listed.current);
    listed.current = true;
    const becameSeen = (): void => readWhatIsSeen(false);
    document.addEventListener('visibilitychange', becameSeen);
    globalThis.addEventListener('focus', becameSeen);
    return () => {
      document.removeEventListener('visibilitychange', becameSeen);
      globalThis.removeEventListener('focus', becameSeen);
    };
  }, [items]);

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
      .then((page) => setItems((current) => resynced(current, page.items, query, askedWith, openedNow.current)))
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
  const anyUnread = items.some((n) => !n.read && !opened.has(n.id));
  const countsAll = query.page === 1 && query.event === undefined;
  const offersMarkAll = anyUnread || (countsAll && unreadCount > 0);
  return (
    <>
      {error && (
        <p role="alert" className={`mb-2 ${ERROR}`}>
          Not marked read: {error}
        </p>
      )}
      {offersMarkAll && newest !== undefined && (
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
              readOnOpen={opened.has(entry.id)}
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
