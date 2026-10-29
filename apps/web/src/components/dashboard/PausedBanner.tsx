import type { ReactElement } from 'react';
import { Link } from '../ui/Link.ts';

/** Shown while no exporter is enabled: auto-import never starts until one is. */
export function PausedBanner(): ReactElement {
  return (
    <output className="block rounded-sm border border-amber-700/40 px-2 py-1 dark:border-amber-400/40">
      No exporters enabled. Imports are paused. <Link href="/settings">Settings</Link>
    </output>
  );
}
