import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { errorMessages } from '../../lib/api.ts';
import { Button } from '../ui/Button.tsx';
import { ERROR } from '../ui/text.ts';
import { OfCard } from './OfCard.tsx';

export interface InlineConfirmProps {
  /** The danger button's words ("Forget history"); the card's name follows for screen readers. */
  label: string;
  /** The card's name, for the button's screen-reader name. */
  name: string;
  /** What the confirm says it does. */
  prompt: string;
  /** The confirming button ("Yes, forget"). */
  confirm: string;
  /** The request; a rejection shows inline and keeps the confirm open. */
  action(): Promise<void>;
  /** Called once `action` has resolved, after the confirm has closed. */
  onDone(): void;
}

/**
 * A danger button, then a plain inline confirm (no dialog) saying what it means. Yes runs
 * `action` and, when it resolves, closes the confirm and calls `onDone`; a refusal, such as a 409,
 * shows in a `role=alert` line and keeps the confirm. The confirm takes the focus on Cancel, the
 * safe choice; once it closes, the focus goes back to the button that opened it. Forget history
 * and Delete card are this with their own words and request.
 */
export function InlineConfirm({ label, name, prompt, confirm, action, onDone }: Readonly<InlineConfirmProps>): ReactElement {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const opener = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  /** The confirm was open: once it closes, the opener takes the focus back. */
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

  async function run(): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await action();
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
        {label}
        <OfCard name={name} />
      </Button>
    );
  }
  return (
    <div className="space-y-1">
      <p>{prompt}</p>
      <div className="flex gap-1">
        <Button size="sm" variant="danger" loading={busy} onClick={() => void run()}>
          {confirm}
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
