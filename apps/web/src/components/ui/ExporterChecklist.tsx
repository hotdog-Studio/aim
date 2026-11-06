import { useState } from 'react';
import type { ReactElement } from 'react';
import type { ExporterRef } from '../../lib/types.ts';
import { Button } from './Button.tsx';
import { Link } from './Link.ts';
import { MUTED } from './text.ts';

const BOX = 'flex flex-col items-start gap-1 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700';

export interface ExporterChecklistProps {
  /** Every exporter; only the enabled ones are offered (the worker never runs a disabled one). */
  exporters: ExporterRef[];
  /** The ids checked as the list opens; every enabled exporter when undefined. */
  initial?: readonly string[];
  /** The action button's label. */
  action: string;
  /** The action button above the boxes (Import ▾) rather than under them (the upload panel's Apply). */
  actionFirst?: boolean;
  /** The checked exporters' ids, or undefined when every enabled one is checked (no override). */
  onConfirm(ids: string[] | undefined): void;
  /** More classes for the box (a margin). */
  className?: string;
}

/**
 * The exporter checkboxes Import ▾ and the upload panel's "change" open inline (R295): one box per
 * enabled exporter, checked from `initial` each time the list is mounted, and the action button,
 * disabled while no box it shows is checked. An id of `initial` that is not enabled (any more: the
 * upload engine keeps its choice across pages) is neither checked nor sent. With none enabled, it
 * points to Settings instead.
 */
export function ExporterChecklist({
  exporters,
  initial,
  action,
  actionFirst = false,
  onConfirm,
  className,
}: Readonly<ExporterChecklistProps>): ReactElement {
  const enabled = exporters.filter((e) => e.enabled);
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => {
    const ids = enabled.map((e) => e.id);
    return new Set(initial === undefined ? ids : initial.filter((id) => ids.includes(id)));
  });
  // The enabled ones only: an exporter disabled while the list is open leaves its box and the count.
  const chosen = enabled.filter((e) => checked.has(e.id)).map((e) => e.id);

  function toggle(id: string, on: boolean): void {
    const next = new Set(checked);
    if (on) next.add(id);
    else next.delete(id);
    setChecked(next);
  }

  const button = (
    <Button
      size="sm"
      variant="primary"
      disabled={chosen.length === 0}
      onClick={() => onConfirm(chosen.length === enabled.length ? undefined : chosen)}
    >
      {action}
    </Button>
  );
  return (
    <div className={[className, BOX].filter(Boolean).join(' ')}>
      {enabled.length === 0 ? (
        <p className={MUTED}>
          No exporter is enabled. <Link href="/settings">Enable one in Settings</Link>
        </p>
      ) : (
        <>
          {actionFirst && button}
          {enabled.map((e) => (
            <label key={e.id} className="flex items-center gap-1.5">
              <input type="checkbox" checked={checked.has(e.id)} onChange={(ev) => toggle(e.id, ev.target.checked)} />
              <span>{e.name}</span>
              <span className="text-zinc-500 dark:text-zinc-400">{e.type}</span>
            </label>
          ))}
          {!actionFirst && button}
        </>
      )}
    </div>
  );
}
