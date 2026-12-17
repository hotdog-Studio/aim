// What the desktop app's click on a notification tells the page (design 6.6, D158): the shell opens the entry's page with `aim_read=<id>` in
// the address, and the page that loads (only one with the app's bridge, `DesktopBridge`) marks that entry read as following its link inside
// AIM does, and takes the word out of the address, so a reload or a copied address carries nothing. The shell makes no request of its own.

/** The query word the shell adds (`READ_PARAM` in the shell's `page-notices.ts`; `web-mirror.test.ts` compares the two). */
export const READ_PARAM = 'aim_read';

/** A whole positive number of at most 15 digits, no sign, no zero in front, no space: anything else is not an entry's id. */
const ENTRY_ID = /^[1-9]\d{0,14}$/;

/**
 * The entry id the address (`search`, as `location.search`) names: `READ_PARAM` given once, with a whole positive number. Any other
 * value, a word given twice or none is `undefined`: nothing is marked.
 */
export function clickedEntry(search: string): number | undefined {
  const values = new URLSearchParams(search).getAll(READ_PARAM);
  const [value] = values;
  if (values.length !== 1 || value === undefined || !ENTRY_ID.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

/** The address (path, query and fragment) without `READ_PARAM`, or `undefined` when it has none. */
export function withoutClickedEntry({ pathname, search, hash }: Readonly<{ pathname: string; search: string; hash: string }>): string | undefined {
  const params = new URLSearchParams(search);
  if (!params.has(READ_PARAM)) return undefined;
  params.delete(READ_PARAM);
  const rest = params.toString();
  const query = rest === '' ? '' : `?${rest}`;
  return `${pathname}${query}${hash}`;
}
