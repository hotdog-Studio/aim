'use client';

import { useEffect, useId, useRef } from 'react';
import type { ReactElement, ReactNode } from 'react';

/**
 * A native `<dialog>`, opened as a modal while `open` and named by its heading. Escape closes it (and `onClose` runs, as it does for
 * anything that closes it from outside). While `locked` it cannot be closed: Escape is refused, and a close that gets through anyway
 * opens it again. Its content is there only while it is open, so a window opened again starts clean and nothing typed in it outlives it.
 */
export function SettingsDialog({
  title,
  open,
  onClose,
  children,
  locked = false,
}: Readonly<{ title: string; open: boolean; onClose(): void; children: ReactNode; locked?: boolean }>): ReactElement {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={headingId}
      onCancel={(e) => {
        if (locked) e.preventDefault();
      }}
      // Closing it from the code fires this too, once `open` is already false: only a close the person made is news.
      onClose={() => {
        if (!open) return;
        if (locked) ref.current?.showModal();
        else onClose();
      }}
      className="m-auto max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-sm border border-zinc-300 bg-white p-4 text-zinc-900 backdrop:bg-black/40 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
    >
      {open && (
        <div className="space-y-3">
          <h3 id={headingId} className="font-semibold">
            {title}
          </h3>
          {children}
        </div>
      )}
    </dialog>
  );
}
