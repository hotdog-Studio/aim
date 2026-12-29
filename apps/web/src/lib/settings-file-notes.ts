// The words a settings file load says in the same way on the server and in the page: names taken out of a card's rules, a row that
// cannot come in, and the key the general settings go by. The server says them in its list and in what it reports after a load; the page
// says them as the ticks change. One place, so a note never changes its words on the first tick.

/** The key the general settings go by among the file's items: in the refusal of an apply, and in the page's reading of it. */
export const GENERAL_KEY = 'general';

/** How a row says it cannot come in; the reason follows after a colon. */
export const PROBLEM = 'cannot come in';

/** A row's reasons as lines: `cannot come in: <reason>`. */
export const problemLines = (reasons: readonly string[]): string[] => reasons.map((reason) => `${PROBLEM}: ${reason}`);

/** What follows when no destination is left in a card's rules. */
export const NOTHING_UNTIL_SET = 'copies nothing here until set';

/** `"a"`, `"a" and "b"`, `"a", "b" and "c"`. */
export function listed(names: readonly string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  return quoted.length < 2 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
}

/** The lines about a card's rules: the names taken out, and when that leaves no destination, that it copies nothing until one is set. */
export function trimmedLines(names: readonly string[], emptied: boolean): string[] {
  if (names.length === 0) return [];
  return [`${listed(names)} ${names.length === 1 ? 'is' : 'are'} taken out of its rules`, ...(emptied ? [NOTHING_UNTIL_SET] : [])];
}
