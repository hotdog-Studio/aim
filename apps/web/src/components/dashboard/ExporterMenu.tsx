import { useState } from 'react';
import type { ReactElement } from 'react';
import type { ExporterRef } from '../../lib/types.ts';
import { Button } from '../ui/Button.tsx';
import { ExporterChecklist } from '../ui/ExporterChecklist.tsx';

export interface ExporterMenuProps {
  exporters: ExporterRef[];
  /** No argument: every enabled exporter, as the worker would choose. Otherwise the ids to narrow to. */
  onImport(exporters?: string[]): void;
  busy?: boolean;
  /** The id of text that explains what this Import does (the row of a card without camera folders): the button is described by it. */
  describedBy?: string;
}

/**
 * `Import ▾` opens an inline panel (no popup): an Import button first, then one checkbox per
 * enabled exporter, all checked. Unchecking narrows the import; left as it is, Import sends no
 * override. Disabled exporters are not offered: the worker never runs them, and an override
 * naming one is ignored. With none enabled, the panel points to Settings instead.
 */
export function ExporterMenu({ exporters, onImport, busy = false, describedBy }: Readonly<ExporterMenuProps>): ReactElement {
  const [open, setOpen] = useState(false);

  function confirm(ids: string[] | undefined): void {
    setOpen(false);
    if (ids === undefined) onImport();
    else onImport(ids);
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <Button size="sm" loading={busy} aria-expanded={open} aria-describedby={describedBy} onClick={() => setOpen(!open)}>
        Import ▾
      </Button>
      {/* Each opening starts from the full set. */}
      {open && <ExporterChecklist exporters={exporters} action="Import" actionFirst onConfirm={confirm} />}
    </div>
  );
}
