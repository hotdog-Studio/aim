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

/**
 * `text` without the `user:pass@` of any address in it: fetch repeats the whole address in the errors it throws (C3-05). Only the
 * authority of a `scheme://` address is rewritten; a `//a@b` inside a path (`/srv//a@b`, `http://host//a@b`) is left as it is.
 */
export function scrubUserinfo(text: string): string {
  return text.replaceAll(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1');
}
