import { useState } from 'react';

/**
 * The text of a controlled input whose stored value is derived from what is typed (a number,
 * a list of lines, a key removed when emptied). While the input has focus it shows exactly what
 * was typed, so an emptied field does not snap back to its default and a new line stays; on
 * blur it shows `shown` again, the stored value as text. With `clearOnFocus` the input starts
 * empty when focused (a secret's mask is not edited, it is replaced).
 */
export function useDraftText(
  shown: string,
  clearOnFocus = false,
): { value: string; onFocus(): void; onBlur(): void; onType(text: string): void } {
  const [draft, setDraft] = useState<string | null>(null);
  return {
    value: draft ?? shown,
    onFocus: () => setDraft(clearOnFocus ? '' : shown),
    onBlur: () => setDraft(null),
    onType: (text) => setDraft(text),
  };
}
