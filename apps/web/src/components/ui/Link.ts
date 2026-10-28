import NextLink from 'next/link.js';

/**
 * `next/link`'s Link, typed: the one import of it for every component, client or server (R81).
 *
 * Under `module: nodenext` TypeScript reads the default import of the CJS `next/link.js` as the
 * whole module object (TS2604). Reaching for `NextLink.default` instead breaks server
 * components: there the default import is already the client reference to Link, and dotting
 * into it fails the build ("You cannot dot into a client module from a server component"). At
 * runtime the default import is the component on both sides (in client code `module.exports`
 * is Link itself), so only its type needs correcting.
 */
export const Link = NextLink as unknown as typeof NextLink.default;
