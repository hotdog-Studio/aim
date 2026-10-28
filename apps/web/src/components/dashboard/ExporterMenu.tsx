import NextLink from 'next/link.js';
import { useState } from 'react';
import type { ReactElement } from 'react';
import type { ExporterRef } from '../../lib/types.ts';
import { Button } from '../ui/Button.tsx';

const Link = NextLink.default; // see TopBar.tsx

export interface ExporterMenuProps {
  exporters: ExporterRef[];
  /** No argument: every enabled exporter, as the worker would choose. Otherwise the ids to narrow to. */
  onImport(exporters?: string[]): void;
  busy?: boolean;
}

/**
 * `Import ▾` opens an inline panel (no popup): an Import button first, then one checkbox per
 * enabled exporter, all checked. Unchecking narrows the import; left as it is, Import sends no
 * override. Disabled exporters are not offered: the worker never runs them, and an override
 * naming one is ignored. With none enabled, the panel points to Settings instead.
 */
export function ExporterMenu({ exporters, onImport, busy = false }: Readonly<ExporterMenuProps>): ReactElement {
  const enabled = exporters.filter((e) => e.enabled);
  const [open, setOpen] = useState(false);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());

  function toggleOpen(): void {
    if (!open) setChecked(new Set(enabled.map((e) => e.id))); // each opening starts from the full set
    setOpen(!open);
  }

  function toggle(id: string, on: boolean): void {
    const next = new Set(checked);
    if (on) next.add(id);
    else next.delete(id);
    setChecked(next);
  }

  function confirm(): void {
    const selected = enabled.filter((e) => checked.has(e.id)).map((e) => e.id);
    setOpen(false);
    if (selected.length === enabled.length) onImport();
    else onImport(selected);
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <Button size="sm" loading={busy} aria-expanded={open} onClick={toggleOpen}>
        Import ▾
      </Button>
      {open && (
        <div className="flex flex-col items-start gap-1 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
          {enabled.length === 0 ? (
            <p className="text-zinc-600 dark:text-zinc-400">
              No exporter is enabled. <Link href="/settings">Enable one in Settings</Link>
            </p>
          ) : (
            <>
              <Button size="sm" variant="primary" disabled={checked.size === 0} onClick={confirm}>
                Import
              </Button>
              {enabled.map((e) => (
                <label key={e.id} className="flex items-center gap-1.5">
                  <input type="checkbox" checked={checked.has(e.id)} onChange={(ev) => toggle(e.id, ev.target.checked)} />
                  <span>{e.name}</span>
                  <span className="text-zinc-500">{e.type}</span>
                </label>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
