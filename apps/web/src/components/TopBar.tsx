'use client';

import NextLink from 'next/link.js';
import { usePathname } from 'next/navigation.js';
import { Fragment, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { ApiError, api } from '../lib/api.ts';
import { Button } from './ui/Button.tsx';

// Under nodenext the default import is typed as the CJS module object; Next's compiled
// module.exports is the component with `.default` pointing back at itself, so this is Link everywhere.
const Link = NextLink.default;

export type Section = 'dashboard' | 'jobs' | 'cards' | 'settings';

const SECTIONS: ReadonlyArray<{ id: Section; href: string; label: string }> = [
  { id: 'dashboard', href: '/', label: 'Dashboard' },
  { id: 'jobs', href: '/jobs', label: 'Jobs' },
  { id: 'cards', href: '/cards', label: 'Cards' },
  { id: 'settings', href: '/settings', label: 'Settings' },
];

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
  try {
    const res = await fetch('/api/state', { credentials: 'same-origin' });
    if (res.status === 401) window.location.assign('/login');
  } catch {
    // Offline or restarting: the next page load tries again.
  }
}

/**
 * "AIM" · Dashboard · Jobs · Cards · Settings · username · Log out, on one line that wraps
 * on narrow screens. `active` defaults to the section of the current URL.
 */
export function TopBar({ username, active }: Readonly<{ username: string; active?: Section }>): ReactElement {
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
    <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-zinc-200 py-2 dark:border-zinc-800">
      <span className="font-bold">AIM</span>
      <nav className="flex flex-wrap items-baseline gap-x-1.5">
        {SECTIONS.map((s, i) => (
          <Fragment key={s.id}>
            {i > 0 && (
              <span aria-hidden="true" className="text-zinc-400">
                ·
              </span>
            )}
            <Link
              href={s.href}
              aria-current={s.id === current ? 'page' : undefined}
              className={s.id === current ? 'font-bold no-underline' : 'no-underline hover:underline'}
            >
              {s.label}
            </Link>
          </Fragment>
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
    </header>
  );
}
