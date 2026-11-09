import type { ReactElement } from 'react';
import { api } from '../../lib/api.ts';
import { InlineConfirm } from './InlineConfirm.tsx';

/**
 * "Forget history": red text, then a plain inline confirm saying what it means. Yes drops the
 * card's dedupe records (copies and job history stay) and calls `onDone`; a refusal, such as
 * the 409 while an import of this card is queued or running, shows inline and keeps the confirm
 * (see InlineConfirm for the focus). `name` is the card's, for the button's screen-reader name.
 */
export function ForgetHistory({ volumeId, name, onDone }: Readonly<{ volumeId: string; name: string; onDone(): void }>): ReactElement {
  return (
    <InlineConfirm
      label="Forget history"
      name={name}
      prompt="This re-imports every file on the next insert."
      confirm="Yes, forget"
      action={async () => {
        await api(`/api/volumes/${encodeURIComponent(volumeId)}/history`, { method: 'DELETE' });
      }}
      onDone={onDone}
    />
  );
}
