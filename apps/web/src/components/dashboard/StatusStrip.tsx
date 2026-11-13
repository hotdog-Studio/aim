import type { ReactElement, ReactNode } from 'react';
import type { HealthView } from '@aim/core/events';
import { formatBytes } from '../../lib/format.ts';
import { TOOLS_ANCHOR, missingCount } from '../../lib/tools.ts';
import { Badge } from '../ui/Badge.tsx';
import { Link } from '../ui/Link.ts';

export interface StatusStripProps {
  health: HealthView;
  autoImport: boolean;
  /** A change of the toggle is being saved: it stays disabled until the save ends. */
  autoImportSaving?: boolean;
  onToggleAutoImport(v: boolean): void;
  serviceOk: boolean;
}

/** A root's badge: free space and whether it is mounted, or that its folder is not there yet (SW-A-16). */
function rootText(root: HealthView['roots'][string]): ReactNode {
  if (root.exists === false) return 'folder not created yet';
  return (
    <>
      <span data-volatile>{formatBytes(root.free_bytes)}</span>
      {` free${root.mounted ? '' : ' · not mounted'}`}
    </>
  );
}

/**
 * One wrapping line: the import service, each Immich instance, the free space of each
 * destination root, a warning while the stored settings needed repairs (SW-A-01: an instance
 * the worker dropped is not in use; the title and the Settings page say which), "N tools missing"
 * while an enabled feature needs a tool that is not installed (Task 190; nothing when none does), and the
 * auto-import toggle on the right.
 */
export function StatusStrip({
  health,
  autoImport,
  autoImportSaving = false,
  onToggleAutoImport,
  serviceOk,
}: Readonly<StatusStripProps>): ReactElement {
  const immich = Object.entries(health.immich);
  const roots = Object.entries(health.roots);
  // A frame from a worker that predates the field has none (R888); the type says it is always there.
  const repairs: readonly string[] = (health as { settings_repairs?: string[] }).settings_repairs ?? [];
  const missing = missingCount((health as { tools?: HealthView['tools'] }).tools ?? []);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-zinc-200 pb-2 dark:border-zinc-800">
      <span>
        Service <Badge tone={serviceOk ? 'ok' : 'fail'}>{serviceOk ? 'ok' : 'down'}</Badge>
      </span>
      {immich.map(([id, check]) => (
        <span key={id} title={check.message}>
          {immich.length > 1 ? `Immich (${id})` : 'Immich'}{' '}
          <Badge tone={check.ok ? 'ok' : 'fail'}>{check.ok ? 'reachable' : 'unreachable'}</Badge>
        </span>
      ))}
      {roots.map(([id, root]) => (
        <span key={id}>
          <span className="font-mono">{root.path}</span>{' '}
          <Badge tone={root.mounted ? 'muted' : 'warn'}>{rootText(root)}</Badge>
        </span>
      ))}
      {repairs.length > 0 && (
        <span title={repairs.join('\n')}>
          <Badge tone="warn">Settings repaired</Badge> <Link href="/settings">see Settings</Link>
        </span>
      )}
      {missing > 0 && (
        <span>
          <Badge tone="warn">{`${missing} ${missing === 1 ? 'tool' : 'tools'} missing`}</Badge> <Link href={`/settings#${TOOLS_ANCHOR}`}>see Settings</Link>
        </span>
      )}
      <label className="ml-auto flex items-center gap-1.5">
        <input
          type="checkbox"
          checked={autoImport}
          disabled={autoImportSaving}
          onChange={(e) => onToggleAutoImport(e.target.checked)}
        />
        <span>Auto-import</span>
      </label>
    </div>
  );
}
