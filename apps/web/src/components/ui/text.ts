// The text styles the UI repeats, each defined once.

/** An error or a refusal, in a sentence of its own. */
export const ERROR = 'text-red-700 dark:text-red-400';

/** A field's error, under its control. */
export const FIELD_ERROR = `mt-0.5 text-xs ${ERROR}`;

/** Secondary text: a label, a note, a value of less weight. */
export const MUTED = 'text-zinc-600 dark:text-zinc-400';

/** A small hint: a field's help, what an empty list means. */
export const HINT = 'text-xs text-zinc-500 dark:text-zinc-400';

/** A warning that does not stop anything (amber). */
export const WARNING = 'text-amber-700 dark:text-amber-400';

/** A button that reads as a link: an inline action in a line of text. */
export const LINK_BUTTON = 'cursor-pointer text-blue-700 hover:underline dark:text-blue-400';
