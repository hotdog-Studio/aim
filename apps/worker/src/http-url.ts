import { z } from 'zod';

/** What a refused address says; a type that has a better place for the credentials says where (the webhook exporter's bearer token). */
export const NO_CREDENTIALS = 'Leave the user name and password out of the address';

/** An address that does not parse is the URL check's to refuse, not this one's. */
export const hasNoCredentials = (url: string): boolean => {
  if (!URL.canParse(url)) return true;
  const parsed = new URL(url);
  return parsed.username === '' && parsed.password === '';
};

/**
 * The schema of every address a plugin's settings hold (R748, C3-05): http or https, and no `user:pass@`. Node's fetch refuses an
 * address with credentials and repeats the whole address in its error, which is stored and shown, so such an address never worked and
 * the refusal costs nothing that did. Chain `.meta()` or `.default()` after it as on any string schema.
 */
export function httpUrl(message: string = NO_CREDENTIALS) {
  return z.url({ protocol: /^https?$/ }).refine(hasNoCredentials, message);
}

/** What ends the authority of an address in a message: the path, query or fragment, or the end of the address. */
const isAuthorityEnd = (ch: string): boolean => ch === '/' || ch === '?' || ch === '#' || ch.trim() === '';

const isSchemeChar = (ch: string): boolean => /[\w+.-]/.test(ch);

/** Where the scheme in front of the `://` at `sep` starts, or `sep` itself when no scheme character stands there. */
function schemeStart(text: string, sep: number): number {
  let start = sep;
  while (start > 0 && isSchemeChar(text.charAt(start - 1))) start -= 1;
  return start;
}

/** Where the authority that starts at `from` ends. */
function authorityEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && !isAuthorityEnd(text.charAt(end))) end += 1;
  return end;
}

/**
 * `text` without the `user:pass@` of any address in it: fetch repeats the whole address in the errors it throws (C3-05). Each
 * `scheme://` is found by a plain scan; its authority runs to the first `/`, `?`, `#` or whitespace, and everything up to the LAST
 * `@` inside it goes, as the WHATWG URL parser reads it (so a password holding an unencoded `@` leaves nothing behind). A `//a@b` in
 * a path (`/srv//a@b`, `http://host//a@b`) is not an authority and stays.
 */
export function scrubUserinfo(text: string): string {
  let out = '';
  let at = 0;
  for (let sep = text.indexOf('://'); sep >= 0; sep = text.indexOf('://', at)) {
    const from = sep + 3;
    const end = authorityEnd(text, from);
    const hasScheme = schemeStart(text, sep) < sep;
    const login = hasScheme ? text.slice(from, end).lastIndexOf('@') : -1;
    out += text.slice(at, from) + text.slice(from + login + 1, end);
    at = end;
  }
  return out + text.slice(at);
}
