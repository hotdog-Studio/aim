import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { api, errorMessages } from '../../lib/api.ts';
import { Button } from '../ui/Button.tsx';
import { ERROR } from '../ui/text.ts';
import { OfCard } from './OfCard.tsx';

/**
 * "Forget history": red text, then a plain inline confirm saying what it means. Yes drops the
 * card's dedupe records (copies and job history stay) and calls `onDone`; a refusal, such as
 * the 409 while an import of this card is queued or running, shows inline and keeps the confirm.
 * The confirm takes the focus on Cancel, the safe choice; once it closes, the focus goes back to
 * Forget history. `name` is the card's, for the button's screen-reader name.
 */
export function ForgetHistory({ volumeId, name, onDone }: Readonly<{ volumeId: string; name: string; onDone(): void }>): ReactElement {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const opener = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  /** The confirm was open: once it closes, Forget history takes the focus back. */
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

  async function forget(): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await api(`/api/volumes/${encodeURIComponent(volumeId)}/history`, { method: 'DELETE' });
      setConfirming(false);
      onDone();
    } catch (err) {
      setError(errorMessages(err).join(' '));
    } finally {
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <Button ref={opener} size="sm" variant="danger" onClick={() => setConfirming(true)}>
        Forget history
        <OfCard name={name} />
      </Button>
    );
  }
  return (
    <div className="space-y-1">
      <p>This re-imports every file on the next insert.</p>
      <div className="flex gap-1">
        <Button size="sm" variant="danger" loading={busy} onClick={() => void forget()}>
          Yes, forget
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
