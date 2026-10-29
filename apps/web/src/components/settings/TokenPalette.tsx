import type { ReactElement } from 'react';
import { TOKEN_GROUPS } from '@aim/core/layout';

const GROUPS = [
  { heading: 'Date', tokens: TOKEN_GROUPS.date },
  { heading: 'Import', tokens: TOKEN_GROUPS.import },
  { heading: 'Source', tokens: TOKEN_GROUPS.source },
  { heading: 'File', tokens: TOKEN_GROUPS.file },
] as const;

const CHIP =
  'cursor-pointer rounded-sm border border-zinc-300 px-1 font-mono text-xs hover:bg-zinc-100 ' +
  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 ' +
  'dark:border-zinc-700 dark:hover:bg-zinc-800';

/** The template tokens by group (core's `TOKEN_GROUPS`), each a chip; `onInsert` gets the bare token name. */
export function TokenPalette({ onInsert }: Readonly<{ onInsert(token: string): void }>): ReactElement {
  return (
    <div className="space-y-1">
      <p className="text-xs text-zinc-500">Click a token to insert it at the cursor.</p>
      {GROUPS.map(({ heading, tokens }) => (
        <div key={heading} role="group" aria-label={heading} className="flex flex-wrap items-baseline gap-1">
          <span className="w-14 shrink-0 text-xs text-zinc-500">{heading}</span>
          {tokens.map((token) => (
            <button key={token} type="button" className={CHIP} onClick={() => onInsert(token)}>
              {`{${token}}`}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
