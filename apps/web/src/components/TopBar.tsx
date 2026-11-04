'use client';

import { usePathname } from 'next/navigation.js';
import { useEffect, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { ApiError, api, sessionExpired } from '../lib/api.ts';
import { Button } from './ui/Button.tsx';
import { Link } from './ui/Link.ts';

export type Section = 'dashboard' | 'jobs' | 'cards' | 'settings';

const SECTIONS: ReadonlyArray<{ id: Section; href: string; label: string }> = [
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

/** The section a path belongs to: `/` is the dashboard, `/jobs/12` is under jobs. */
export function sectionOf(pathname: string | null): Section | undefined {
  if (pathname === null) return undefined;
  if (pathname === '/') return 'dashboard';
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
 * "AIM", the Dashboard, Jobs, Cards and Settings pills, the username and Log out, on one slim line
 * that wraps on narrow screens. `active` defaults to the section of the current URL. `children`
 * (the theme toggle) form a second row under the line, on the right, inside the same <header>
 * landmark and after Log out in the Tab order.
 */
export function TopBar({
  username,
  active,
  children,
}: Readonly<{ username: string; active?: Section; children?: ReactNode }>): ReactElement {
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
          <span aria-hidden="true" className="inline-block size-2.5 rounded-sm bg-blue-600 dark:bg-blue-400" />AIM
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
        <div className="ml-auto flex items-baseline gap-2">
          <span className="text-zinc-600 dark:text-zinc-400">{username}</span>
          {error && (
            <span role="alert" className="text-red-700 dark:text-red-400">
              {error}
            </span>
          )}
          <Button size="sm" loading={busy} onClick={() => void logOut()}>
            Log out
          </Button>
        </div>
      </div>
      {children !== undefined && <div className="flex justify-end py-1">{children}</div>}
    </header>
  );
}
