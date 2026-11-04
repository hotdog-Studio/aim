import type { ReactElement, ReactNode } from 'react';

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
  const region = label === undefined ? {} : { role: 'region', 'aria-label': label, tabIndex: 0 };
  return (
    <div className="relative max-h-[80vh] overflow-auto" {...region}>
      <table className={className ? `${TABLE} ${className}` : TABLE}>{children}</table>
    </div>
  );
}
