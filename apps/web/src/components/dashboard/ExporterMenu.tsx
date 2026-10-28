import NextLink from 'next/link.js';
import { useState } from 'react';
import type { ReactElement } from 'react';
import type { ExporterRef } from '../../lib/types.ts';
import { Button } from '../ui/Button.tsx';

const Link = NextLink.default; // see TopBar.tsx

export interface ExporterMenuProps {
  exporters: ExporterRef[];
  /** No argument: the enabled exporters, as the worker would choose. Otherwise the ids to use instead. */
  onImport(exporters?: string[]): void;
  busy?: boolean;
}

/**
 * `Import ▾` opens an inline panel (no popup): an Import button first, then one checkbox per
 * exporter, the enabled ones checked. Left as it is, Import sends no override.
 */
export function ExporterMenu({ exporters, onImport, busy = false }: Readonly<ExporterMenuProps>): ReactElement {
  const enabled = exporters.filter((e) => e.enabled).map((e) => e.id);
  const [open, setOpen] = useState(false);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set(enabled));

  function toggleOpen(): void {
    if (!open) setChecked(new Set(enabled)); // each opening starts from the default set
    setOpen(!open);
  }

  function toggle(id: string, on: boolean): void {
    const next = new Set(checked);
    if (on) next.add(id);
    else next.delete(id);
    setChecked(next);
  }

  function confirm(): void {
    const selected = exporters.filter((e) => checked.has(e.id)).map((e) => e.id);
    setOpen(false);
    const isDefault = selected.length === enabled.length && selected.every((id) => enabled.includes(id));
    if (isDefault) onImport();
    else onImport(selected);
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <Button size="sm" loading={busy} aria-expanded={open} onClick={toggleOpen}>
        Import ▾
      </Button>
      {open && (
        <div className="flex flex-col items-start gap-1 rounded-sm border border-zinc-300 p-2 dark:border-zinc-700">
          <Button size="sm" variant="primary" disabled={checked.size === 0} onClick={confirm}>
            Import
          </Button>
          {exporters.map((e) => (
            <label key={e.id} className="flex items-center gap-1.5">
              <input type="checkbox" checked={checked.has(e.id)} onChange={(ev) => toggle(e.id, ev.target.checked)} />
              <span>{e.name}</span>
              <span className="text-zinc-500">{e.type}</span>
            </label>
          ))}
          {exporters.length === 0 && (
            <p className="text-zinc-600 dark:text-zinc-400">
              No exporters yet. <Link href="/settings">Add one in Settings</Link>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
