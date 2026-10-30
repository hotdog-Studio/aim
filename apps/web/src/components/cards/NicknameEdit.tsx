import { useEffect, useRef, useState } from 'react';
import type { ReactElement, SubmitEvent } from 'react';
import { errorMessages } from '../../lib/api.ts';
import type { VolumeListItem } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';
import { ERROR, LINK_BUTTON } from '../ui/text.ts';

/**
 * The card's name (nickname, else label, else id) as its heading, with an Edit button (named
 * after the card) that swaps in an input, which takes the focus. Save hands `onSave` the
 * trimmed text, '' to clear the nickname; a refusal keeps the input open with the reason. Once
 * the input closes, Edit takes the focus back.
 */
export function NicknameEdit({
  volume,
  onSave,
}: Readonly<{
  volume: Pick<VolumeListItem, 'id' | 'label' | 'nickname'>;
  onSave(nickname: string): Promise<void>;
}>): ReactElement {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const edit = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  /** The input was open: once it closes, Edit takes the focus back. */
  const wasEditing = useRef(false);

  useEffect(() => {
    if (editing) {
      wasEditing.current = true;
      input.current?.focus();
    } else if (wasEditing.current) {
      wasEditing.current = false;
      edit.current?.focus();
    }
  }, [editing]);

  async function save(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await onSave(value.trim());
      setEditing(false);
    } catch (err) {
      setError(errorMessages(err, 'nickname').join(' '));
    } finally {
      setBusy(false);
    }
  }

  const name = volume.nickname ?? volume.label ?? volume.id;
  if (!editing) {
    return (
      <div className="flex items-baseline gap-2">
        <h2 className="font-semibold">{name}</h2>
        <button
          ref={edit}
          type="button"
          aria-label={`Edit nickname of ${name}`}
          className={LINK_BUTTON}
          onClick={() => {
            setValue(volume.nickname ?? '');
            setError(undefined);
            setEditing(true);
          }}
        >
          Edit
        </button>
      </div>
    );
  }
  return (
    <form onSubmit={(e) => void save(e)} className="flex flex-wrap items-center gap-1">
      <input
        ref={input}
        aria-label="Nickname"
        value={value}
        maxLength={80}
        placeholder={volume.label ?? volume.id}
        onChange={(e) => setValue(e.target.value)}
      />
      <Button type="submit" size="sm" variant="primary" loading={busy}>
        Save
      </Button>
      <Button size="sm" disabled={busy} onClick={() => setEditing(false)}>
        Cancel
      </Button>
      {error && (
        <span role="alert" className={ERROR}>
          {error}
        </span>
      )}
    </form>
  );
}
