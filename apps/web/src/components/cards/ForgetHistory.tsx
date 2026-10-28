import { useState } from 'react';
import type { ReactElement } from 'react';
import { api, errorMessages } from '../../lib/api.ts';
import { Button } from '../ui/Button.tsx';

/**
 * "Forget history": red text, then a plain inline confirm saying what it means. Yes drops the
 * card's dedupe records (copies and job history stay) and calls `onDone`; a refusal, such as
 * the 409 while an import of this card is queued or running, shows inline and keeps the confirm.
 */
export function ForgetHistory({ volumeId, onDone }: Readonly<{ volumeId: string; onDone(): void }>): ReactElement {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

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
      <Button size="sm" variant="danger" onClick={() => setConfirming(true)}>
        Forget history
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
        <p role="alert" className="text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
