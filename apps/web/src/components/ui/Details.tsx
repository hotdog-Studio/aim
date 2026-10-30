'use client';

import type { ReactElement, ReactNode } from 'react';

/**
 * "See details…": a native <details> that expands inline under its row (never a modal).
 * `onOpen` runs on every open, so the caller can fetch the detail then and cache it itself.
 * `summary` may carry screen-reader text naming the row, when several rows' summaries read alike.
 */
export function Details({
  summary = 'See details…',
  onOpen,
  children,
}: Readonly<{
  summary?: ReactNode;
  onOpen?: () => void;
  children: ReactNode;
}>): ReactElement {
  return (
    <details
      onToggle={(e) => {
        if (e.currentTarget.open) onOpen?.();
      }}
    >
      <summary className="cursor-pointer text-blue-700 select-none hover:underline dark:text-blue-400">
        {summary}
      </summary>
      <div className="mt-1 border-l border-zinc-300 pl-2 dark:border-zinc-700">{children}</div>
    </details>
  );
}
