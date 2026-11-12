import type { ReactElement, ReactNode } from 'react';
import { FOCUS_RING } from './focusRing.ts';
import { scrollRegion } from './scrollRegion.ts';

// Compact rows, hairline dividers, a sticky header, text left and `num` cells right in mono.
const TABLE =
  'w-full border-collapse ' +
  '[&_th]:sticky [&_th]:top-0 [&_th]:border-b [&_th]:border-zinc-300 [&_th]:bg-zinc-50 [&_th]:px-2 [&_th]:py-1 ' +
  '[&_th]:text-left [&_th]:font-semibold dark:[&_th]:border-zinc-700 dark:[&_th]:bg-zinc-900 ' +
  '[&_td]:border-b [&_td]:border-zinc-200 [&_td]:px-2 [&_td]:py-1 dark:[&_td]:border-zinc-800 ' +
  '[&_.num]:text-right [&_.num]:font-mono';

/**
 * Wide tables scroll sideways. The wrapper is the sticky header's scroll container
 * (overflow-x forces overflow-y off `visible`), so it is capped at 80vh and scrolls
 * vertically too: a long list keeps its header in view.
 * `className` goes on the <table>; mark numeric <th>/<td> cells with className="num".
 * A table with no link or button in it gets a `label`: its wrapper is then a region named so and
 * in the Tab order, so a keyboard can scroll it too (nothing inside could take the focus).
 * The wrapper is `relative`, so screen-reader-only text in a cell (absolutely placed) scrolls with
 * the table instead of widening the page when the table is wider than the screen.
 */
export function Table({
  children,
  className,
  label,
}: Readonly<{ children: ReactNode; className?: string; label?: string }>): ReactElement {
  // tabIndex 0 on purpose: the wrapper scrolls (overflow-auto, capped at 80vh), and a scrollable region
  // with nothing focusable in it is out of a keyboard's reach unless it is a Tab stop (WCAG 2.1.1; axe's
  // scrollable-region-focusable). It is a stop even while the content happens to fit: whether it scrolls
  // depends on the viewport and the font, which a render cannot know, and a stop that does nothing costs
  // less than rows no keyboard can reach. Only a table without a link or button gets a `label`, so only
  // that table is a stop (SettingsUsed, the one such table).
  const region = label === undefined ? {} : scrollRegion(label);
  const ring = label === undefined ? '' : ` ${FOCUS_RING}`;
  return (
    <div className={`relative max-h-[80vh] overflow-auto${ring}`} {...region}>
      <table className={className ? `${TABLE} ${className}` : TABLE}>{children}</table>
    </div>
  );
}
