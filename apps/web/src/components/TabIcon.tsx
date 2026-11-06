'use client';

import { usePathname } from 'next/navigation.js';
import { useEffect } from 'react';
import { useUnreadCount } from '../hooks/EventsProvider.tsx';

/** The site icon with a red dot (`public/icon-unread.svg`, R327). */
export const UNREAD_ICON = '/icon-unread.svg';

/** Where the icon link keeps the href Next wrote, with its `?hash`: the one to go back to. */
const ORIGINAL = 'aimOriginalHref';

/** The link's own href, remembered once on the element: a rewritten link is a new original. */
function originalOf(link: HTMLLinkElement): string | null {
  const href = link.getAttribute('href');
  if (href !== null && href !== UNREAD_ICON) link.dataset[ORIGINAL] = href;
  return link.dataset[ORIGINAL] ?? null;
}

/**
 * The tab's icon: while anything is unread its `<link rel="icon">` points at the icon with the red
 * dot, and at the site icon again at zero. It changes the one link Next wrote from `app/icon.svg`
 * rather than rendering a second one (browsers pick between two as they please), and does it in an
 * effect, so the server's markup is untouched (no hydration mismatch, and nothing hand-placed in
 * <head>, R229). It runs again when the page changes, in case Next wrote the metadata again. The
 * Badging API is not used (R327). Renders nothing.
 */
export function TabIcon(): null {
  const unread = useUnreadCount() > 0;
  const pathname = usePathname();
  useEffect(() => {
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];
    for (const link of links) {
      const original = originalOf(link);
      if (original === null) continue;
      link.setAttribute('href', unread ? UNREAD_ICON : original);
    }
    return () => {
      for (const link of links) {
        const original = link.dataset[ORIGINAL];
        if (original !== undefined) link.setAttribute('href', original);
      }
    };
  }, [unread, pathname]);
  return null;
}
