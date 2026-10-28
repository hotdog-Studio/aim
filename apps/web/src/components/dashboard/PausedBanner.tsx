import NextLink from 'next/link.js';
import type { ReactElement } from 'react';

const Link = NextLink.default; // see TopBar.tsx

/** Shown while no exporter is enabled: auto-import never starts until one is. */
export function PausedBanner(): ReactElement {
  return (
    <p role="status" className="rounded-sm border border-amber-700/40 px-2 py-1 dark:border-amber-400/40">
      No exporters enabled. Imports are paused. <Link href="/settings">Settings</Link>
    </p>
  );
}
