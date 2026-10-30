import { useState } from 'react';
import type { ReactElement } from 'react';
import { errorMessages } from '../../lib/api.ts';
import { Button } from '../ui/Button.tsx';
import { ERROR } from '../ui/text.ts';

/**
 * A destructive action: red text, then a plain inline confirm saying what it does. `onConfirm`
 * may be async; while it runs the buttons wait, and a failure shows inline with the confirm kept.
 */
export function ConfirmAction({
  label,
  prompt,
  confirm,
  onConfirm,
}: Readonly<{ label: string; prompt: string; confirm: string; onConfirm(): void | Promise<void> }>): ReactElement {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function run(): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await onConfirm();
      setConfirming(false);
    } catch (err) {
      setError(errorMessages(err).join(' '));
    } finally {
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <Button size="sm" variant="danger" onClick={() => setConfirming(true)}>
        {label}
      </Button>
    );
  }
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1">
        <span>{prompt}</span>
        <Button size="sm" variant="danger" loading={busy} onClick={() => void run()}>
          {confirm}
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
        <p role="alert" className={ERROR}>
          {error}
        </p>
      )}
    </div>
  );
}
