import { useEffect, useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { useDraftText } from '../../hooks/useDraftText.ts';
import { FIELD_ERROR, HINT, LINK_BUTTON, MUTED } from '../ui/text.ts';

/**
 * A path field in the desktop app (design 6.5): the text input, which still takes a typed value, and **Choose…**, which asks the
 * system's own dialog (`choose`, the bridge's picker) for a folder or a file. A path the user chose goes through `onChange` exactly as a
 * typed one does, so the save-time checks are the same; a cancel calls nothing, so the field is not made dirty. A dialog that fails to
 * open says so under the field and leaves the value as it was. The button is off while a dialog is open.
 */
export function ChooseField({
  label,
  value,
  onChange,
  error,
  help,
  note,
  choose,
  failure,
}: Readonly<{
  label: string;
  /** The field's text: the stored value, or its default while there is none. */
  value: string;
  /** An emptied input gives `undefined`, which removes the key so the default applies. */
  onChange(next: string | undefined): void;
  error?: string;
  help?: string;
  /** A sentence that belongs under the field (the OneDrive note, D119). */
  note?: string;
  /** Opens the dialog: the path the user chose, or `null` on a cancel. */
  choose(): Promise<string | null>;
  /** What is said when the dialog could not be opened. */
  failure: string;
}>): ReactElement {
  const id = useId();
  const draft = useDraftText(value);
  const [choosing, setChoosing] = useState(false);
  const [failed, setFailed] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const helpId = help ? `${id}-help` : undefined;
  const noteId = note ? `${id}-note` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const failedId = failed ? `${id}-failed` : undefined;

  async function open(): Promise<void> {
    setChoosing(true);
    setFailed(false);
    try {
      const chosen = await choose();
      if (live.current && typeof chosen === 'string' && chosen !== '') onChange(chosen);
    } catch {
      if (live.current) setFailed(true);
    } finally {
      if (live.current) setChoosing(false);
    }
  }

  return (
    <div>
      <div className="flex items-end gap-2">
        <label className="block min-w-0 flex-1">
          <span className={`mb-0.5 block ${MUTED}`}>{label}</span>
          <input
            className="w-full font-mono"
            value={draft.value}
            aria-describedby={[helpId, noteId, errorId, failedId].filter(Boolean).join(' ') || undefined}
            aria-invalid={errorId ? true : undefined}
            onFocus={draft.onFocus}
            onBlur={draft.onBlur}
            onChange={(e) => {
              draft.onType(e.target.value);
              onChange(e.target.value === '' ? undefined : e.target.value);
            }}
          />
        </label>
        <button type="button" className={`${LINK_BUTTON} py-1`} disabled={choosing} onClick={() => void open()}>
          Choose…
        </button>
      </div>
      {help && (
        <p id={helpId} className={`mt-0.5 ${HINT}`}>
          {help}
        </p>
      )}
      {note && (
        <p id={noteId} className={`mt-0.5 ${HINT}`}>
          {note}
        </p>
      )}
      {error && (
        <p id={errorId} className={FIELD_ERROR}>
          {error}
        </p>
      )}
      {failed && (
        <p id={failedId} role="alert" className={FIELD_ERROR}>
          {failure}
        </p>
      )}
    </div>
  );
}
