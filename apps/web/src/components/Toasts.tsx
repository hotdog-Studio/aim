'use client';

import { usePathname } from 'next/navigation.js';
import { useCallback, useEffect, useState } from 'react';
import type { FocusEvent, ReactElement } from 'react';
import type { NotificationLevel, NotificationView } from '@aim/core/notifications';
import { useEventFrames } from '../hooks/EventsProvider.tsx';
import { api } from '../lib/api.ts';
import { Badge } from './ui/Badge.tsx';
import type { Tone } from './ui/Badge.tsx';
import { Button } from './ui/Button.tsx';
import { Link } from './ui/Link.ts';

/** How many toasts show at once (R324); the rest collapse into one "N more" line. */
export const MAX_SHOWN = 3;
/** How long an info toast stays (R325); a warn or error toast stays until it is closed. */
export const INFO_HIDE_MS = 8_000;

const NOTIFICATIONS = '/notifications';

/** A level's badge: its word is the text, so the colour never carries it alone. */
const TONES: Record<NotificationLevel, Tone> = { info: 'info', warn: 'warn', error: 'fail' };

/** The stack's corner: fixed bottom right, newest on top, no wider than a 320 px screen less its gutter. */
export const REGION = 'fixed bottom-4 right-4 z-10 flex max-w-[20rem] flex-col gap-2';
/** One toast: bordered like the page's boxes, no shadow, no animation (R341). */
export const TOAST =
  '[overflow-wrap:anywhere] rounded-sm border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 ' +
  'dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100';

/** The link's words: where it goes (the Notifications page says the same). */
function linkLabel(href: string): string {
  if (href.startsWith('/jobs/')) return 'View job';
  if (href === '/cards') return 'View cards';
  return 'Open';
}

/**
 * Following a toast's link marks its entry read (R326). Fire and forget: the page it goes to does
 * not wait for it, and a failure only leaves the entry unread, which the bell shows.
 */
function markRead(id: number): void {
  api('/api/notifications/read', { method: 'POST', json: { ids: [id] }, keepalive: true }).catch(
    () => undefined,
  );
}

/**
 * One toast. An `info` toast hides itself after 8 s, the clock stopped while the pointer is over it
 * or the focus is inside it (WCAG 2.2.1) and started again from the full 8 s after. It never takes
 * the focus. An `error` is announced at once (`alert`), the others politely (`status`).
 */
function Toast({
  toast,
  onClose,
}: Readonly<{ toast: NotificationView; onClose: (id: number) => void }>): ReactElement {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const { id, level } = toast;
  const timed = level === 'info' && !hovered && !focused;
  useEffect(() => {
    if (!timed) return undefined;
    const timer = setTimeout(() => onClose(id), INFO_HIDE_MS);
    return () => clearTimeout(timer);
  }, [timed, id, onClose]);
  const content = (
    <>
      <div className="flex items-start gap-x-2">
        <div className="min-w-0 flex-1">
          <Badge tone={TONES[level]}>{level}</Badge> <span className="font-semibold">{toast.title}</span>
        </div>
        <Button size="sm" className="min-h-6 shrink-0" onClick={() => onClose(id)}>
          Close<span className="sr-only"> {toast.title}</span>
        </Button>
      </div>
      {toast.body && <p>{toast.body}</p>}
      {toast.href && (
        <p>
          <Link
            href={toast.href}
            onClick={() => {
              markRead(id);
              onClose(id);
            }}
          >
            {linkLabel(toast.href)}
            <span className="sr-only"> for {toast.title}</span>
          </Link>
        </p>
      )}
    </>
  );
  const shared = {
    'data-toast': '',
    onMouseEnter: () => setHovered(true),
    onMouseLeave: () => setHovered(false),
    onFocus: () => setFocused(true),
    onBlur: (e: FocusEvent<HTMLElement>) => {
      // Moving between the toast's own controls is not leaving it.
      if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
    },
  };
  // <output> is the native polite live region (role "status").
  return level === 'error' ? (
    <div {...shared} role="alert" className={TOAST}>
      {content}
    </div>
  ) : (
    <output {...shared} className={`block ${TOAST}`}>
      {content}
    </output>
  );
}

/**
 * The toast stack (R323–R326): a new entry from the tab's stream pops up, newest on top, at most
 * three with the rest as "N more" linking to the page. Only live `notification` frames raise one:
 * the entries already unread when the tab opened do not, a delivery's update of an entry (`update`)
 * is not a new entry, and the Notifications page, which lists the entry itself, shows none. The
 * region is always mounted and empty to start with, so the server and the first client render agree
 * and a toast arrives inside a region already there. Closing a toast only hides it; its entry stays
 * unread.
 */
export function Toasts(): ReactElement {
  const pathname = usePathname();
  const [toasts, setToasts] = useState<NotificationView[]>([]);
  useEventFrames((e) => {
    if (e.type !== 'notification' || e.update || pathname === NOTIFICATIONS) return;
    const entry = e.notification;
    setToasts((shown) => (shown.some((t) => t.id === entry.id) ? shown : [entry, ...shown]));
  });
  const close = useCallback((id: number) => setToasts((shown) => shown.filter((t) => t.id !== id)), []);
  const hidden = toasts.length - MAX_SHOWN;
  return (
    <div data-toasts="" className={REGION}>
      {toasts.slice(0, MAX_SHOWN).map((t) => (
        <Toast key={t.id} toast={t} onClose={close} />
      ))}
      {hidden > 0 && (
        <p data-toast-more="" className={TOAST}>
          <Link href={NOTIFICATIONS}>
            {hidden} more<span className="sr-only"> {hidden === 1 ? 'notification' : 'notifications'}</span>
          </Link>
        </p>
      )}
    </div>
  );
}
