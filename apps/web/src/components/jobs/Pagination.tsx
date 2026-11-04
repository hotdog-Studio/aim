import type { ReactElement } from 'react';
import { Link } from '../ui/Link.ts';

/**
 * The page numbers to show: all of them up to 10 pages; beyond that the first, the last and
 * the current ±2. Where pages are left out comes a gap, a string that doubles as its React
 * key; a gap of one page shows that page instead, since the marker would take the same room.
 */
function pageList(page: number, pages: number): Array<number | string> {
  if (pages <= 10) return Array.from({ length: pages }, (_, i) => i + 1);
  const shown = [1, ...Array.from({ length: 5 }, (_, i) => page - 2 + i), pages].filter((p) => p >= 1 && p <= pages);
  const list: Array<number | string> = [];
  let last = 0;
  for (const p of new Set(shown)) {
    if (p - last === 2) list.push(p - 1);
    else if (p - last > 2) list.push(`gap-after-${last}`);
    list.push(p);
    last = p;
  }
  return list;
}

/** Page links under a list, the current page bold, and which rows are showing. */
export function Pagination({
  page,
  per_page,
  total,
  href,
}: Readonly<{ page: number; per_page: number; total: number; href: (page: number) => string }>): ReactElement {
  const pages = Math.max(1, Math.ceil(total / per_page));
  const first = (page - 1) * per_page + 1;
  const last = Math.min(page * per_page, total);
  // A page past the end (an old link after jobs were deleted) shows nothing, and says so.
  const showing = first > last ? `Showing none of ${total}` : `Showing ${first}–${last} of ${total}`;
  return (
    <nav aria-label="Pages" className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <ul className="flex flex-wrap gap-2">
        {pageList(page, pages).map((p) =>
          typeof p === 'string' ? (
            <li key={p} aria-hidden="true" className="text-zinc-500 dark:text-zinc-400">
              …
            </li>
          ) : (
            <li key={p}>
              {p === page ? (
                <span aria-current="page" className="font-bold">
                  {p}
                </span>
              ) : (
                <Link href={href(p)}>{p}</Link>
              )}
            </li>
          ),
        )}
      </ul>
      <span className="text-zinc-600 dark:text-zinc-400">{showing}</span>
    </nav>
  );
}
