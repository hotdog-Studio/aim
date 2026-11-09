import type { ReactElement } from 'react';
import { api } from '../../lib/api.ts';
import { InlineConfirm } from './InlineConfirm.tsx';

/** What the confirm says goes, and what stays. */
const PROMPT = "Removes this card's record, nickname, rules and import history. Its jobs stay in the Jobs list.";

/**
 * "Delete card": red text, then the inline confirm. Yes removes the card's record from the
 * worker and calls `onDone`; a refusal (409 while the card is plugged in or an import of it is
 * queued or running) shows inline and keeps the confirm (see InlineConfirm). `name` is the card's,
 * for the button's screen-reader name.
 */
export function DeleteCard({ volumeId, name, onDone }: Readonly<{ volumeId: string; name: string; onDone(): void }>): ReactElement {
  return (
    <InlineConfirm
      label="Delete card"
      name={name}
      prompt={PROMPT}
      confirm="Yes, delete"
      action={async () => {
        await api(`/api/volumes/${encodeURIComponent(volumeId)}`, { method: 'DELETE' });
      }}
      onDone={onDone}
    />
  );
}
