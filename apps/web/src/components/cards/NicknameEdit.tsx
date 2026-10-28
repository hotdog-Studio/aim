import { useState } from 'react';
import type { ReactElement, SubmitEvent } from 'react';
import { errorMessages } from '../../lib/api.ts';
import type { VolumeListItem } from '../../server/queries.ts';
import { Button } from '../ui/Button.tsx';

const LINK_BUTTON = 'cursor-pointer text-blue-700 hover:underline dark:text-blue-400';

/**
 * The card's name (nickname, else label, else id) as its heading, with an Edit button that
 * swaps in an input. Save hands `onSave` the trimmed text, '' to clear the nickname; a
 * refusal keeps the input open with the reason.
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

  if (!editing) {
    return (
      <div className="flex items-baseline gap-2">
        <h2 className="font-semibold">{volume.nickname ?? volume.label ?? volume.id}</h2>
        <button
          type="button"
          aria-label="Edit nickname"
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
        aria-label="Nickname"
        value={value}
        maxLength={80}
        placeholder={volume.label ?? volume.id}
        autoFocus
        onChange={(e) => setValue(e.target.value)}
      />
      <Button type="submit" size="sm" variant="primary" loading={busy}>
        Save
      </Button>
      <Button size="sm" disabled={busy} onClick={() => setEditing(false)}>
        Cancel
      </Button>
      {error && (
        <span role="alert" className="text-red-700 dark:text-red-400">
          {error}
        </span>
      )}
    </form>
  );
}
