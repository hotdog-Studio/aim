import type { ReactElement } from 'react';

/**
 * ` of <card>` after a control's own words, for screen readers only: the row shows the card's
 * name already, but a list of every row's controls (Forget history, History…) needs it to tell
 * them apart.
 */
export function OfCard({ name }: Readonly<{ name: string }>): ReactElement {
  return <span className="sr-only">{` of ${name}`}</span>;
}
