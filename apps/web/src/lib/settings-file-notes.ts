// The words a settings file load says in the same way on the server and in the page: what a card's rules no longer use, a row that
// cannot come in, and the key the general settings go by. The server says them in its list and in what it reports after a load; the page
// says them as the ticks change. One place, so a note never changes its words on the first tick.

import type { RemovingAfterImport } from '@aim/core/settings-file';

/** The key the general settings go by among the file's items: in the refusal of an apply, and in the page's reading of it. */
export const GENERAL_KEY = 'general';

/** How a row says it cannot come in; the reason follows after a colon. */
export const PROBLEM = 'cannot come in';

/** A row's reasons as lines: `cannot come in: <reason>`. */
export const problemLines = (reasons: readonly string[]): string[] => reasons.map((reason) => `${PROBLEM}: ${reason}`);

/** What follows when no destination is left in a card's rules. */
export const NOTHING_UNTIL_SET = 'sends its files nowhere until you pick a destination';

/** `"a"`, `"a" and "b"`, `"a", "b" and "c"`. */
export function listed(names: readonly string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  return quoted.length < 2 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
}

/** The lines about a card's rules: the names they no longer use (a destination or a transform alike), and when that leaves no destination, that its files go nowhere until one is picked. */
export function trimmedLines(names: readonly string[], emptied: boolean): string[] {
  if (names.length === 0) return [];
  return [`no longer uses ${listed(names)}`, ...(emptied ? [NOTHING_UNTIL_SET] : [])];
}

/**
 * What a row says of an item or a card whose after-import rule takes its files away: a load never brings such a rule in without it being
 * seen, and the row starts unticked, so removing the originals takes a tick given on purpose.
 */
export const AFTER_IMPORT_NOTE: Readonly<Record<RemovingAfterImport, string>> = {
  move: 'moves its files to the done folder after import',
  delete: 'deletes its files from the drop folder after import',
};

/** The row's line for an after-import rule that is `move` or `delete`; no line for any other value. */
export function afterImportLine(policy: RemovingAfterImport | undefined): string[] {
  return policy === undefined ? [] : [AFTER_IMPORT_NOTE[policy]];
}

/** Whether `line` is one of the two lines that say a row moves or deletes its files. */
export const isAfterImportLine = (line: string): boolean => line === AFTER_IMPORT_NOTE.move || line === AFTER_IMPORT_NOTE.delete;

/** The folded line of new cards says how many of them lose a destination or a transform from their rules: "2 lose a destination or a transform from their rules". */
export const trimmedCardsLine = (count: number): string => (count === 1 ? '1 loses a destination or a transform from its rules' : `${count} lose a destination or a transform from their rules`);

/** The folded line of new cards says how many of them move or delete their files after import: "2 move or delete their files after import". */
export const movingCardsLine = (count: number): string => (count === 1 ? '1 moves or deletes its files after import' : `${count} move or delete their files after import`);

/** Why a folder or file that is not on this machine switches an item off. */
export const missingReason = (path: string): string => `${path} is not on this machine`;

/** Why a network folder switches an item off: AIM never looks for one a file names, since looking for it contacts that machine. */
export const networkReason = (path: string): string => `${path} is a network folder, which AIM did not look for (switch it on in Settings)`;

/** The note on a row for a reason it comes in switched off. */
export const switchedOffNote = (reason: string): string => `comes in switched off: ${reason}`;
