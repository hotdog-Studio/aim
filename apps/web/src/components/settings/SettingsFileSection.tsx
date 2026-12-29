'use client';

import { useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { HereIds } from '../../lib/settings-file-client.ts';
import { useServiceUp } from '../../hooks/useServiceUp.ts';
import { Button } from '../ui/Button.tsx';
import { MUTED, WARNING } from '../ui/text.ts';
import { LoadSettingsFile } from './LoadSettingsFile.tsx';
import { SaveSettingsFile } from './SaveSettingsFile.tsx';

type Window = 'save' | 'load';

/**
 * "Settings file": save this set-up to a file, or load one (made here or on another AIM) through a list. Both are held back while a
 * section of the page has unsaved changes (the file would not hold them, and a load would meet them) and while the import service cannot
 * be reached (a load is checked by it), each with the line that says why. A window's heading names it; closing it puts the focus back on
 * its button.
 */
export function SettingsFileSection({
  unsaved,
  tz,
  here,
  onLoaded,
}: Readonly<{
  /** Some section of the page holds changes that are not saved. */
  unsaved: boolean;
  tz: string;
  /** The destinations and transforms this machine has, which a card's rules may name. */
  here: HereIds;
  /** Runs when the stored settings changed under a load (it put its items in, or found they had changed meanwhile), so the page can read them again. */
  onLoaded(): void | Promise<void>;
}>): ReactElement {
  const id = useId();
  const up = useServiceUp();
  const [open, setOpen] = useState<Window>();
  const blocked = unsaved || !up;
  const why = `${id}-why`;
  const saveButton = useRef<HTMLButtonElement>(null);
  const loadButton = useRef<HTMLButtonElement>(null);
  const closed = (which: Window): void => {
    setOpen(undefined);
    // The browser gives the focus back when a modal closes; this holds it where the window came from if it did not.
    (which === 'save' ? saveButton : loadButton).current?.focus();
  };
  return (
    <section aria-labelledby={id} className="space-y-3 border-t border-zinc-200 pt-3 dark:border-zinc-800">
      <h2 id={id} className="font-semibold">
        Settings file
      </h2>
      <p className={MUTED}>Copy this set-up to another AIM: save it to a file here, then load that file there.</p>
      <div className="flex flex-wrap gap-2">
        <Button ref={saveButton} disabled={blocked} aria-describedby={blocked ? why : undefined} onClick={() => setOpen('save')}>
          Save to a file…
        </Button>
        <Button ref={loadButton} disabled={blocked} aria-describedby={blocked ? why : undefined} onClick={() => setOpen('load')}>
          Load from a file…
        </Button>
      </div>
      {blocked && (
        <div id={why} className={WARNING}>
          {unsaved && <p>Save or undo the changes above first</p>}
          {!up && <p>The import service is not reachable</p>}
        </div>
      )}
      <SaveSettingsFile open={open === 'save'} onClose={() => closed('save')} />
      <LoadSettingsFile open={open === 'load'} onClose={() => closed('load')} tz={tz} here={here} onLoaded={onLoaded} />
    </section>
  );
}
