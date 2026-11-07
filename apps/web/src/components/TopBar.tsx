'use client';

import { usePathname } from 'next/navigation.js';
import { useEffect, useState } from 'react';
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
  const base = 'rounded-sm px-2.5 py-1 no-underline hover:bg-zinc-100 dark:hover:bg-zinc-800';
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
      className={`${pillClass(current)} inline-flex min-h-6 items-center gap-1`}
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
 * "AIM", the Dashboard, Jobs, Cards and Settings pills, the username, the bell and the Log out icon
 * button, on one slim line that wraps on narrow screens. `active` defaults to the section of the current URL. `children`
 * (the theme toggle) form a second row under the line, on the right, inside the same <header>
 * landmark and after Log out in the Tab order.
 */
export function TopBar({
  username,
  active,
  loginDisabled = false,
  children,
}: Readonly<{
  username: string;
  active?: Section;
  /** No login (anonymous session): there is no user to name and nothing to log out of. */
  loginDisabled?: boolean;
  children?: ReactNode;
}>): ReactElement {
  const pathname = usePathname();
  const current = active ?? sectionOf(pathname);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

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
    <header>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-zinc-200 py-2.5 dark:border-zinc-800">
        <span className="inline-flex items-center gap-1.5 font-bold">
          <svg
            aria-hidden="true"
            focusable="false"
            viewBox="0 -960 960 960"
            className="size-4 fill-current text-blue-700 dark:text-blue-400"
          >
            {/* Material Symbols "image_arrow_up" (outlined), Google, Apache License 2.0 — the same glyph as app/icon.svg. */}
            <path d="M480-480ZM200-120q-33 0-56.5-23.5T120-200v-560q0-33 23.5-56.5T200-840h320v80H200v560h560v-280h80v280q0 33-23.5 56.5T760-120H200Zm40-160h480L570-480 450-320l-90-120-120 160Zm480-280v-167l-64 63-56-56 160-160 160 160-56 56-64-63v167h-80Z" />
          </svg>
          AIM
        </span>
        <nav className="flex flex-wrap items-center gap-1">
          {SECTIONS.map((s) => (
            <Link
              key={s.id}
              href={s.href}
              aria-current={s.id === current ? 'page' : undefined}
              className={pillClass(s.id === current)}
            >
              {s.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          {!loginDisabled && <span className="text-zinc-600 dark:text-zinc-400">{username}</span>}
          {!loginDisabled && error && (
            <span role="alert" className="text-red-700 dark:text-red-400">
              {error}
            </span>
          )}
          <Bell current={current === 'notifications'} />
          {!loginDisabled && (
            <IconButton label="Log out" loading={busy} onClick={() => void logOut()}>
              <LogoutIcon />
            </IconButton>
          )}
        </div>
      </div>
      {children !== undefined && <div className="flex justify-end py-1">{children}</div>}
    </header>
  );
}
