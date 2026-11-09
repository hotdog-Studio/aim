import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { api, errorMessages } from '../../lib/api.ts';
import { Button } from '../ui/Button.tsx';
import { ERROR } from '../ui/text.ts';
import { OfCard } from './OfCard.tsx';

/** What the confirm says goes, and what stays. */
const PROMPT = "Removes this card's record, nickname, rules and import history. Its jobs stay in the Jobs list.";

/**
 * "Delete card": red text, then a plain inline confirm (the pattern of Forget history). Yes
 * removes the card's record from the worker and calls `onDone`; a refusal, such as the 409 while
 * the card is plugged in or an import of it is queued or running, shows inline and keeps the
 * confirm. The confirm takes the focus on Cancel, the safe choice; once it closes without a
 * delete, the focus goes back to Delete card. `name` is the card's, for the button's
 * screen-reader name.
 */
export function DeleteCard({ volumeId, name, onDone }: Readonly<{ volumeId: string; name: string; onDone(): void }>): ReactElement {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const opener = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  /** The confirm was open: once it closes, Delete card takes the focus back. */
  const wasConfirming = useRef(false);

  useEffect(() => {
    if (confirming) {
      wasConfirming.current = true;
      cancel.current?.focus();
    } else if (wasConfirming.current) {
      wasConfirming.current = false;
      opener.current?.focus();
    }
  }, [confirming]);

  async function remove(): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await api(`/api/volumes/${encodeURIComponent(volumeId)}`, { method: 'DELETE' });
      onDone();
    } catch (err) {
      setError(errorMessages(err).join(' '));
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <Button ref={opener} size="sm" variant="danger" onClick={() => setConfirming(true)}>
        Delete card
        <OfCard name={name} />
      </Button>
    );
  }
  return (
    <div className="space-y-1">
      <p>{PROMPT}</p>
      <div className="flex gap-1">
        <Button size="sm" variant="danger" loading={busy} onClick={() => void remove()}>
          Yes, delete
        </Button>
        <Button
          ref={cancel}
          size="sm"
          disabled={busy}
          onClick={() => {
            setConfirming(false);
            setError(undefined);
          }}
        >
          Cancel
        </Button>
      </div>
      {error && (
        <p role="alert" className={ERROR}>
          {error}
        </p>
      )}
    </div>
  );
}
