import type { ReactElement } from 'react';
import { splitDuration } from '../../lib/notifications-ui.ts';

/**
 * A notification's body as the page shows it, its duration in a span of its own (`data-volatile`): the duration is how fast the run
 * was, which no two runs share. The text is the worker's, unchanged, and reads the same.
 */
export function NotificationBody({ text }: Readonly<{ text: string }>): ReactElement {
  return (
    <>
      {splitDuration(text).map((part, i) =>
        part.duration ? (
          <span key={`${i}:${part.text}`} data-volatile>
            {part.text}
          </span>
        ) : (
          part.text
        ),
      )}
    </>
  );
}
