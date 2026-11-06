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

const iconLinks = (): HTMLLinkElement[] => [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];

/** Points every icon link at the unread icon, or at its own original; a link already there is left alone. */
function apply(unread: boolean): void {
  for (const link of iconLinks()) {
    const original = originalOf(link);
    if (original === null) continue;
    const want = unread ? UNREAD_ICON : original;
    // Compared first: our own change comes back through the observer and must end there.
    if (link.getAttribute('href') !== want) link.setAttribute('href', want);
  }
}

/**
 * The tab's icon: while anything is unread its `<link rel="icon">` points at the icon with the red
 * dot, and at the site icon again at zero. It changes the one link Next wrote from `app/icon.svg`
 * rather than rendering a second one (browsers pick between two as they please), and does it in an
 * effect, so the server's markup is untouched (no hydration mismatch, and nothing hand-placed in
 * <head>, R229). Next writes that link again whenever the metadata renders again (a page change, and
 * the `router.refresh()` after every job ends), with its original href or as a new element, so
 * while anything is unread a MutationObserver on <head> puts the red dot back at once; a link it has
 * not seen is a new original. At zero it restores and watches no more. The Badging API is not used
 * (R327). Renders nothing.
 */
export function TabIcon(): null {
  const unread = useUnreadCount() > 0;
  const pathname = usePathname();
  useEffect(() => {
    apply(unread);
    const watcher = unread ? new MutationObserver(() => apply(true)) : undefined;
    watcher?.observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
    return () => {
      watcher?.disconnect();
      for (const link of iconLinks()) {
        const original = link.dataset[ORIGINAL];
        if (original !== undefined && link.getAttribute('href') !== original) link.setAttribute('href', original);
      }
    };
  }, [unread, pathname]);
  return null;
}
