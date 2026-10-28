import type { ReactElement, ReactNode } from 'react';

export type Tone = 'ok' | 'warn' | 'fail' | 'muted' | 'info';

// Status colour lives only on badges: text plus a 1px border of the same hue.
const TONES: Record<Tone, string> = {
  ok: 'text-green-700 border-green-700/40 dark:text-green-400 dark:border-green-400/40',
  warn: 'text-amber-700 border-amber-700/40 dark:text-amber-400 dark:border-amber-400/40',
  fail: 'text-red-700 border-red-700/40 dark:text-red-400 dark:border-red-400/40',
  muted: 'text-zinc-500 border-zinc-500/40 dark:text-zinc-400 dark:border-zinc-400/40',
  info: 'text-blue-700 border-blue-700/40 dark:text-blue-400 dark:border-blue-400/40',
};

export function Badge({ tone, children }: Readonly<{ tone: Tone; children: ReactNode }>): ReactElement {
  return (
    <span
      data-tone={tone}
      className={`inline-block rounded-sm border px-1 text-xs leading-4 whitespace-nowrap ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}
