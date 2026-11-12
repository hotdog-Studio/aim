'use client';

import { usePathname } from 'next/navigation.js';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import type { NotificationView } from '@aim/core/notifications';
import { useEventFrames } from '../hooks/EventsProvider.tsx';
import { api } from '../lib/api.ts';
import { NOTIFICATIONS, TONES, linkLabel } from '../lib/notifications-ui.ts';
import { Badge } from './ui/Badge.tsx';
import { Button } from './ui/Button.tsx';
import { NotificationBody } from './notifications/NotificationBody.tsx';
import { Link } from './ui/Link.ts';

/** How many toasts show at once (R324); the rest collapse into one "N more" line. */
export const MAX_SHOWN = 3;
/** How many show on a short viewport (R484): one, so a persistent toast covers no more than it must. */
export const MAX_SHOWN_SHORT = 1;
/**
 * A viewport this high or lower is short (R484): the 640x400 reflow look and a phone held sideways
 * (about 360 to 430 px) are, with margin. A stack of three toasts is a large part of such a viewport,
 * a focused control cannot be scrolled clear of it, and a nested scroll container ignores the root's
 * scroll padding.
 */
export const SHORT_VIEWPORT = '(max-height: 480px)';
/** How long an info toast stays (R325); a warn or error toast stays until it is closed. */
export const INFO_HIDE_MS = 8_000;

/** The root attribute set while any toast shows; `globals.css` makes room below the page for the stack. */
const SHOWING = 'toastsShowing';
/** The root property holding that room, in px: the stack's height plus its offset from the corner and a gap. */
const RESERVE = '--toasts-reserve';
/** `bottom-4` (16 px) plus a 16 px gap above the last control. */
const RESERVE_EXTRA_PX = 32;

/** The stack's corner: fixed bottom right, no wider than a 320 px screen less its gutter. */
export const REGION = 'fixed bottom-4 right-4 z-10 max-w-[20rem]';
/** One toast: bordered like the page's boxes, no shadow, no animation (R341). */
export const TOAST =
  '[overflow-wrap:anywhere] rounded-sm border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 ' +
  'dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100';
/** A toast's place in its stack: the gap above it (no `gap` on the stack, so an empty group adds none). */
const STACKED = 'mt-2';

/**
 * Following a toast's link marks its entry read (R326). Fire and forget: the page it goes to does
 * not wait for it, and a failure only leaves the entry unread, which the bell shows.
 */
function markRead(id: number): void {
  api('/api/notifications/read', { method: 'POST', json: { ids: [id] }, keepalive: true }).catch(
    () => undefined,
  );
}

/** Calls back when the viewport crosses the short line, either way. */
function watchShortViewport(onChange: () => void): () => void {
  const query = window.matchMedia(SHORT_VIEWPORT);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

/**
 * Whether the viewport is short (R484), following a resize. The server and the first client render
 * say no, so they agree; the real answer follows at once after mount.
 */
function useShortViewport(): boolean {
  return useSyncExternalStore(
    watchShortViewport,
    () => window.matchMedia(SHORT_VIEWPORT).matches,
    () => false,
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

/** Marks the entry read when its link is followed, and hides the toast: a click, or a middle-click (a new tab, which sends no `click`). */
function followedLink(id: number, onClose: (id: number) => void): void {
  markRead(id);
  onClose(id);
}

/**
 * One toast. It tells the stack while the pointer is over it or the focus is inside it (`onHold`),
 * and the stack stops an `info` toast's clock meanwhile (WCAG 2.2.1). It never takes the focus. An
 * `error` is announced at once (`role="alert"`); the others sit in the stack's polite live region,
 * which announces them as they arrive.
 */
function Toast({
  toast,
  onClose,
  onDismiss,
  onHold,
}: Readonly<{
  toast: NotificationView;
  /** Hide it: its link was followed. */
  onClose: (id: number) => void;
  /** Its Close button was pressed: hide it and keep the keyboard's place. */
  onDismiss: (id: number, from: HTMLElement) => void;
  /** Whether the pointer or the focus is on it now. */
  onHold: (id: number, held: boolean) => void;
}>): ReactElement {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const { id, level } = toast;
  const held = hovered || focused;
  useEffect(() => {
    onHold(id, held);
    return () => onHold(id, false);
  }, [held, id, onHold]);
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
      {toast.body && (
        <p>
          <NotificationBody text={toast.body} />
        </p>
      )}
      {toast.href && (
        <p>
          <Link
            href={toast.href}
            onClick={() => followedLink(id, onClose)}
            onAuxClick={(e) => {
              if (e.button === 1) followedLink(id, onClose);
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
 * three (one on a short viewport, R484) with the rest as "N more" linking to the page. Only live `notification` frames raise one:
 * the entries already unread when the tab opened do not, a delivery's update of an entry (`update`)
 * is not a new entry, and the Notifications page, which lists the entry itself, shows none (the
 * ones on screen when the user gets there go, the "N more" line with them).
 *
 * An `info` toast hides after 8 s counted from its arrival, shown or collapsed into "N more" (a
 * collapsed one whose time runs out never shows, and leaves the count). The clock of a toast stops
 * while the pointer is over it or the focus is inside it and starts again from the full 8 s after
 * (WCAG 2.2.1, R449).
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
  /** The toasts the pointer is over or the focus is in: their clocks stand still. */
  const [held, setHeld] = useState<ReadonlySet<number>>(new Set());
  /** The running 8 s clock of each info toast, by id, from its arrival (or from the end of a pause). */
  const clocks = useRef(new Map<number, ReturnType<typeof setTimeout>>());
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
  const hold = useCallback((id: number, on: boolean) => {
    setHeld((was) => {
      if (was.has(id) === on) return was;
      const next = new Set(was);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  // One clock per running info toast, started when it arrives, so a toast collapsed into "N more"
  // is timed too. A clock stops when its toast is held or gone and starts anew, from 8 s, after.
  useEffect(() => {
    const running = new Set(toasts.filter((t) => t.level === 'info' && !held.has(t.id)).map((t) => t.id));
    for (const [id, clock] of clocks.current) {
      if (running.has(id)) continue;
      clearTimeout(clock);
      clocks.current.delete(id);
    }
    for (const id of running) {
      if (!clocks.current.has(id)) clocks.current.set(id, setTimeout(() => close(id), INFO_HIDE_MS));
    }
  }, [toasts, held, close]);
  useEffect(() => {
    const running = clocks.current;
    return () => {
      for (const clock of running.values()) clearTimeout(clock);
      running.clear();
    };
  }, []);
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

  const limit = useShortViewport() ? MAX_SHOWN_SHORT : MAX_SHOWN;
  const shown = toasts.slice(0, limit);
  const hidden = toasts.length - limit;
  const toast = (t: NotificationView): ReactElement => (
    <Toast key={t.id} toast={t} onClose={close} onDismiss={dismiss} onHold={hold} />
  );
  return (
    <div data-toasts="" ref={setRegion} className={REGION}>
      <div data-toasts-alerts="">{shown.filter((t) => t.level === 'error').map((t) => toast(t))}</div>
      <output data-toasts-polite="" aria-atomic="false" className="block">
        {shown.filter((t) => t.level !== 'error').map((t) => toast(t))}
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
