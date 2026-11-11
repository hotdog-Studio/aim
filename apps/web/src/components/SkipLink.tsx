import type { ReactElement } from 'react';

/** Hidden until it has the focus, then in the top left corner over the page, fixed so a scrolled page keeps it in view (SW-A-12). */
const SKIP_LINK =
  'sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-10 focus:rounded-sm focus:border ' +
  'focus:border-zinc-300 focus:bg-white focus:px-2 focus:py-1 dark:focus:border-zinc-700 dark:focus:bg-zinc-950';

/** The first thing Tab reaches on every page: a link to its `<main id="main">`. */
export function SkipLink(): ReactElement {
  return (
    <a href="#main" className={SKIP_LINK}>
      Skip to content
    </a>
  );
}
