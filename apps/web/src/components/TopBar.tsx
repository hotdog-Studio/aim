'use client';

import { usePathname } from 'next/navigation.js';
import { useEffect, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { ApiError, api, sessionExpired } from '../lib/api.ts';
import { useUnreadCount } from '../hooks/EventsProvider.tsx';
import { NOTIFICATIONS } from '../lib/notifications-ui.ts';
import { BellIcon, LogoutIcon } from './icons.tsx';
import { IconButton } from './ui/IconButton.tsx';
import { Link } from './ui/Link.ts';

type PillSection = 'dashboard' | 'jobs' | 'cards' | 'settings';

/** The top bar's places: the four pills, and the bell (which is not a pill, R328). */
export type Section = PillSection | 'notifications';

const SECTIONS: ReadonlyArray<{ id: PillSection; href: string; label: string }> = [
  { id: 'dashboard', href: '/', label: 'Dashboard' },
  { id: 'jobs', href: '/jobs', label: 'Jobs' },
  { id: 'cards', href: '/cards', label: 'Cards' },
  { id: 'settings', href: '/settings', label: 'Settings' },
];

/**
 * A top-bar link as a pill, which fills on hover; the current one stays filled, bold and blue. The
 * theme toggle's buttons wear the same, the pressed one as the current section.
 */
export function pillClass(current: boolean): string {
  const base = 'rounded-sm px-0.5 py-1 text-[12px] no-underline sm:px-2.5 sm:text-[14px] hover:bg-zinc-100 dark:hover:bg-zinc-800';
  return current
    ? `${base} bg-zinc-100 font-bold text-blue-700 dark:bg-zinc-800 dark:text-blue-400`
    : `${base} text-zinc-700 dark:text-zinc-300`;
}

/**
 * The unread count's pill (R328): white on red-600 (4.77:1), the only red in the bar. It is for
 * the eye (hidden from assistive technology): the link's name carries the count as text.
 */
export const UNREAD_PILL =
  'min-w-4 rounded-full bg-red-600 px-1 text-center font-mono text-[10px] leading-4 text-white';

/**
 * The bell: a link to the Notifications page, which is navigation, so a link and not a button. It
 * is named "Notifications, 3 unread" in text (the visible pill is hidden from assistive technology)
 * and carries the same words as its title. Outside a provider the count is 0 (R336).
 */
function Bell({ current }: Readonly<{ current: boolean }>): ReactElement {
  const unread = useUnreadCount();
  const name = unread > 0 ? `Notifications, ${unread} unread` : 'Notifications';
  return (
    <Link
      href={NOTIFICATIONS}
      title={name}
      aria-current={current ? 'page' : undefined}
      className={`${pillClass(current)} inline-flex min-h-6 min-w-6 items-center justify-center gap-1`}
    >
      <BellIcon />
      <span className="sr-only">{name}</span>
      {unread > 0 && (
        <span aria-hidden="true" className={UNREAD_PILL}>
          {unread > 99 ? '99+' : unread}
        </span>
      )}
    </Link>
  );
}

/** The section a path belongs to: `/` is the dashboard, `/jobs/12` is under jobs, `/notifications` is the bell's. */
export function sectionOf(pathname: string | null): Section | undefined {
  if (pathname === null) return undefined;
  if (pathname === '/') return 'dashboard';
  if (pathname === NOTIFICATIONS || pathname.startsWith(`${NOTIFICATIONS}/`)) return 'notifications';
  return SECTIONS.find((s) => s.href !== '/' && (pathname === s.href || pathname.startsWith(`${s.href}/`)))?.id;
}

/**
 * One authenticated API call per page: server components look the session up without
 * sliding its expiry, so this is what keeps a remembered user who only browses signed in.
 * A 401 means the session is gone; every other outcome is ignored.
 */
async function touchSession(): Promise<void> {
  if (await sessionExpired()) window.location.assign('/login');
}

/**
 * The line stays at the top of the window while the page scrolls (D160), at every width. The <header> around it is
 * `display: contents`, so the line's containing block is the page and not the header, which a sticky box never leaves.
 * Its own page-coloured background hides what scrolls under it; `z-5` puts it above the page's own positioned parts and
 * below the skip link and the toasts (`z-10`). globals.css keeps `scroll-padding-top` for it, so a focused control or a
 * `#` jump never ends under it; `useBarReserve` makes that room the bar's measured height.
 */
const BAR =
  'sticky top-0 z-5 flex items-center gap-x-1 border-b border-zinc-200 bg-white py-1.5 sm:gap-x-4 ' +
  'dark:border-zinc-800 dark:bg-zinc-950';

/** The root property holding the room the bar takes, in px: its height and a little to spare. globals.css falls back to 3.5 rem. */
const RESERVE = '--top-bar-reserve';
/** About what 3.5 rem (56 px) leaves over the normal bar's 49 px. */
const RESERVE_EXTRA_PX = 8;

/**
 * Sets `--top-bar-reserve` on the root to the bar's measured height, and again whenever it changes (a text-only zoom or
 * the user's text spacing makes it taller than any fixed room), so the page scrolls a target to just under the bar. It
 * is removed with the bar: globals.css's 3.5 rem holds before the first measure and without script, and a page with no
 * bar has neither.
 */
function useBarReserve(bar: { current: HTMLElement | null }): void {
  useEffect(() => {
    const el = bar.current;
    if (el === null) return undefined;
    const root = document.documentElement;
    const reserve = (): void =>
      root.style.setProperty(RESERVE, `${Math.ceil(el.getBoundingClientRect().height) + RESERVE_EXTRA_PX}px`);
    reserve();
    const watcher = new ResizeObserver(reserve);
    watcher.observe(el);
    return () => {
      watcher.disconnect();
      root.style.removeProperty(RESERVE);
    };
  }, [bar]);
}

/**
 * "AIM", the Dashboard, Jobs, Cards and Settings pills, the username, the bell and the Log out icon
 * button, on one slim line that never wraps: on a phone the username hides (Log out's title names
 * it), the pills tighten, and where they still do not fit the nav scrolls sideways inside the line,
 * so the bell and Log out stay beside it. `active` defaults to the section of the current URL. `children`
 * (the theme toggle) form a second row under the line, on the right, inside the same <header>
 * landmark and after Log out in the Tab order.
 */
export function TopBar({
  username,
  active,
  loginDisabled = false,
  children,
}: Readonly<{
  /** Null in the app window (design 6.4, D104): it is signed in with no user, so there is no name and no Log out. */
  username: string | null;
  active?: Section;
  /** No login (anonymous session): there is no user to name and nothing to log out of. */
  loginDisabled?: boolean;
  children?: ReactNode;
}>): ReactElement {
  const pathname = usePathname();
  const current = active ?? sectionOf(pathname);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const showUser = !loginDisabled && username !== null;
  const bar = useRef<HTMLDivElement>(null);
  useBarReserve(bar);

  // Keyed on the path: a client-side navigation keeps this layout mounted but is still a page view.
  useEffect(() => {
    void touchSession();
  }, [pathname]);

  async function logOut(): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await api('/api/auth/logout', { method: 'POST' });
      window.location.assign('/login');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Log out failed');
      setBusy(false);
    }
  }

  return (
    <header className="contents">
      <div ref={bar} data-top-bar className={BAR}>
        <span className="inline-flex shrink-0 items-center gap-1.5 font-bold">
          <svg
            aria-hidden="true"
            focusable="false"
            viewBox="0 0 24 24"
            className="size-4 fill-current text-blue-700 dark:text-blue-400"
          >
            {/* Pictogrammers Material Design Icons — camera-burst — Apache License 2.0; the same glyph as app/icon.svg. */}
            <path d="M1 5H3V19H1V5M5 5H7V19H5V5M22 5H10A1 1 0 0 0 9 6V18A1 1 0 0 0 10 19H22A1 1 0 0 0 23 18V6A1 1 0 0 0 22 5M11 17L13.5 13.85L15.29 16L17.79 12.78L21 17H11Z" />
          </svg>
          <span className="sr-only sm:not-sr-only">AIM</span>
        </span>
        {/* px-1 / -mx-1: room inside the scroller for the end pills' focus rings (it clips outlines), with no shift. */}
        <nav className="-mx-1 flex min-w-0 scroll-px-1 items-center gap-0 overflow-x-auto px-1 py-1 [scrollbar-width:none] sm:gap-1">
          {SECTIONS.map((s) => (
            <Link
              key={s.id}
              href={s.href}
              aria-current={s.id === current ? 'page' : undefined}
              // The browser scrolls a hidden pill into view but leaves a sliver of one as it is.
              onFocus={(e) => e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })}
              className={`${pillClass(s.id === current)} shrink-0`}
            >
              {s.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
          {showUser && <span className="hidden max-w-40 truncate text-zinc-600 sm:inline dark:text-zinc-400">{username}</span>}
          {showUser && error && (
            <span role="alert" title={error} className="min-w-0 max-w-24 truncate text-red-700 sm:max-w-64 dark:text-red-400">
              {error}
            </span>
          )}
          <Bell current={current === 'notifications'} />
          {showUser && (
            <IconButton label="Log out" title={`Log out ${username}`} loading={busy} onClick={() => void logOut()}>
              <LogoutIcon />
            </IconButton>
          )}
        </div>
      </div>
      {children !== undefined && <div className="flex justify-end py-1">{children}</div>}
    </header>
  );
}
