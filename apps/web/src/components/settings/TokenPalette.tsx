import type { ReactElement } from 'react';
import { TOKEN_GROUPS } from '@aim/core/layout';
import { HINT } from '../ui/text.ts';

const GROUPS = [
  { heading: 'Date', tokens: TOKEN_GROUPS.date },
  { heading: 'Import', tokens: TOKEN_GROUPS.import },
  { heading: 'Source', tokens: TOKEN_GROUPS.source },
  { heading: 'File', tokens: TOKEN_GROUPS.file },
] as const;

/** At least 24 px tall: four pixels apart, the rows of chips are each other's neighbours (WCAG 2.5.8). */
const CHIP =
  'min-h-6 cursor-pointer rounded-sm border border-zinc-300 px-1 font-mono text-xs hover:bg-zinc-100 ' +
  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 ' +
  'dark:border-zinc-700 dark:hover:bg-zinc-800';

/** The template tokens by group (core's `TOKEN_GROUPS`), each a chip; `onInsert` gets the bare token name. */
export function TokenPalette({ onInsert }: Readonly<{ onInsert(token: string): void }>): ReactElement {
  return (
    <div className="space-y-1">
      <p className={HINT}>Click a token to insert it at the cursor.</p>
      {GROUPS.map(({ heading, tokens }) => (
        // Borderless; the floated legend sits in the row as a flex item instead of on the border.
        <fieldset key={heading} className="flex min-w-0 flex-wrap items-baseline gap-1">
          <legend className={`float-left w-14 shrink-0 ${HINT}`}>{heading}</legend>
          {tokens.map((token) => (
            <button key={token} type="button" className={CHIP} onClick={() => onInsert(token)}>
              {`{${token}}`}
            </button>
          ))}
        </fieldset>
      ))}
    </div>
  );
}
