'use client';

import { usePathname } from 'next/navigation.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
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

/** The root attribute set while any toast shows; `globals.css` makes room below the page for the stack. */
const SHOWING = 'toastsShowing';
/** The root property holding that room, in px: the stack's height plus its offset from the corner and a gap. */
const RESERVE = '--toasts-reserve';
/** `bottom-4` (16 px) plus a 16 px gap above the last control. */
const RESERVE_EXTRA_PX = 32;

/** A level's badge: its word is the text, so the colour never carries it alone. */
const TONES: Record<NotificationLevel, Tone> = { info: 'info', warn: 'warn', error: 'fail' };

/** The stack's corner: fixed bottom right, no wider than a 320 px screen less its gutter. */
export const REGION = 'fixed bottom-4 right-4 z-10 max-w-[20rem]';
/** One toast: bordered like the page's boxes, no shadow, no animation (R341). */
export const TOAST =
  '[overflow-wrap:anywhere] rounded-sm border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 ' +
  'dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100';
/** A toast's place in its stack: the gap above it (no `gap` on the stack, so an empty group adds none). */
const STACKED = 'mt-2';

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

/** Gives a plain element the focus for now: focusable by script only, and not by Tab, once it leaves. */
function focusForNow(el: HTMLElement): void {
  if (!el.hasAttribute('tabindex')) {
    el.tabIndex = -1;
    el.addEventListener('blur', () => el.removeAttribute('tabindex'), { once: true });
  }
  el.focus({ preventScroll: true });
}

/**
 * One toast. An `info` toast hides itself after 8 s, the clock stopped while the pointer is over it
 * or the focus is inside it (WCAG 2.2.1) and started again from the full 8 s after. It never takes
 * the focus. An `error` is announced at once (`role="alert"`); the others sit in the stack's polite
 * live region, which announces them as they arrive.
 */
function Toast({
  toast,
  onClose,
  onDismiss,
}: Readonly<{
  toast: NotificationView;
  /** Hide it: the clock ran out, or its link was followed. */
  onClose: (id: number) => void;
  /** Its Close button was pressed: hide it and keep the keyboard's place. */
  onDismiss: (id: number, from: HTMLElement) => void;
}>): ReactElement {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const { id, level } = toast;
  const timed = level === 'info' && !hovered && !focused;
  useEffect(() => {
    if (!timed) return undefined;
    const timer = setTimeout(() => onClose(id), INFO_HIDE_MS);
    return () => clearTimeout(timer);
  }, [timed, id, onClose]);
  return (
    <div
      data-toast=""
      role={level === 'error' ? 'alert' : undefined}
      className={`${TOAST} ${STACKED}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        // Moving between the toast's own controls is not leaving it.
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
    >
      <div className="flex items-start gap-x-2">
        <div className="min-w-0 flex-1">
          <Badge tone={TONES[level]}>{level}</Badge> <span className="font-semibold">{toast.title}</span>
        </div>
        <Button
          size="sm"
          className="min-h-6 shrink-0"
          onClick={(e) => onDismiss(id, e.currentTarget)}
        >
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
    </div>
  );
}

/**
 * While toasts show, the page can scroll its last control clear of the stack (WCAG 2.4.11): the
 * root gets an attribute and the stack's height as `--toasts-reserve`, and `globals.css` turns them
 * into `scroll-padding-bottom` on the root (focus scrolls to above the stack) and the same room under
 * the page. Both go when the last toast does.
 */
function useScrollRoom(region: HTMLElement | null, showing: boolean): void {
  useEffect(() => {
    if (!showing || region === null) return undefined;
    const root = document.documentElement;
    const reserve = (): void =>
      root.style.setProperty(RESERVE, `${Math.ceil(region.getBoundingClientRect().height) + RESERVE_EXTRA_PX}px`);
    root.dataset[SHOWING] = '';
    reserve();
    const watcher = new ResizeObserver(reserve);
    watcher.observe(region);
    return () => {
      watcher.disconnect();
      delete root.dataset[SHOWING];
      root.style.removeProperty(RESERVE);
    };
  }, [region, showing]);
}

/**
 * The toast stack (R323–R326): a new entry from the tab's stream pops up, newest on top, at most
 * three with the rest as "N more" linking to the page. Only live `notification` frames raise one:
 * the entries already unread when the tab opened do not, a delivery's update of an entry (`update`)
 * is not a new entry, and the Notifications page, which lists the entry itself, shows none (the
 * ones on screen when the user gets there go, the "N more" line with them).
 *
 * The stack is mounted from the start and empty, so the server and the first client render agree,
 * and its polite live region (an `<output>`) is there before a toast is added to it: info and warn
 * toasts and the "N more" line live in it, error toasts sit above it as `role="alert"`. Closing a
 * toast only hides it (its entry stays unread) and moves the focus to the next toast's Close, else
 * the last one's, else the page's main (WCAG 2.4.3).
 */
export function Toasts(): ReactElement {
  const pathname = usePathname();
  const [toasts, setToasts] = useState<NotificationView[]>([]);
  const [region, setRegion] = useState<HTMLDivElement | null>(null);
  /** Where the focus goes once the closed toast is gone: the closed toast's place in the stack. */
  const refocusAt = useRef<number>(undefined);
  useEventFrames((e) => {
    if (e.type !== 'notification' || e.update || pathname === NOTIFICATIONS) return;
    const entry = e.notification;
    setToasts((shown) => (shown.some((t) => t.id === entry.id) ? shown : [entry, ...shown]));
  });
  // Going to the Notifications page ends the toasts on screen too (the list shows their entries).
  useEffect(() => {
    if (pathname === NOTIFICATIONS) setToasts([]);
  }, [pathname]);
  useScrollRoom(region, toasts.length > 0);
  const close = useCallback((id: number) => setToasts((shown) => shown.filter((t) => t.id !== id)), []);
  const dismiss = useCallback(
    (id: number, from: HTMLElement) => {
      const all = [...(from.closest('[data-toasts]')?.querySelectorAll('[data-toast]') ?? [])];
      refocusAt.current = all.indexOf(from.closest('[data-toast]') as Element);
      close(id);
    },
    [close],
  );
  useEffect(() => {
    const at = refocusAt.current;
    if (at === undefined || region === null) return;
    refocusAt.current = undefined;
    const closes = region.querySelectorAll<HTMLElement>('[data-toast] button');
    const next = closes[Math.min(at, closes.length - 1)];
    if (next) next.focus();
    else focusForNow(document.getElementById('main') ?? region);
  }, [toasts, region]);

  const shown = toasts.slice(0, MAX_SHOWN);
  const hidden = toasts.length - MAX_SHOWN;
  const toast = (t: NotificationView): ReactElement => (
    <Toast key={t.id} toast={t} onClose={close} onDismiss={dismiss} />
  );
  return (
    <div data-toasts="" ref={setRegion} className={REGION}>
      <div data-toasts-alerts="">{shown.filter((t) => t.level === 'error').map(toast)}</div>
      <output data-toasts-polite="" aria-atomic="false" className="block">
        {shown.filter((t) => t.level !== 'error').map(toast)}
        {hidden > 0 && (
          <p data-toast-more="" className={`${TOAST} ${STACKED}`}>
            <Link href={NOTIFICATIONS}>
              {hidden} more<span className="sr-only"> {hidden === 1 ? 'notification' : 'notifications'}</span>
            </Link>
          </p>
        )}
      </output>
    </div>
  );
}
