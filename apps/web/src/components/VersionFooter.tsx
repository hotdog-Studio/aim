import type { ReactElement } from 'react';
import { versionLabel } from '../lib/version.ts';
import { HINT } from './ui/text.ts';

/**
 * A small, muted `v<version>` at the foot of every signed-in page (G-002, docs/versioning.md): the
 * running build, for a bug report. Nothing for a local build, whose version is "dev" or absent.
 */
export function VersionFooter({ version }: Readonly<{ version: string | undefined }>): ReactElement | null {
  const label = versionLabel(version);
  if (label === undefined) return null;
  return (
    <footer className={`border-t border-zinc-200 py-3 font-mono dark:border-zinc-800 ${HINT}`}>
      {label}
    </footer>
  );
}
