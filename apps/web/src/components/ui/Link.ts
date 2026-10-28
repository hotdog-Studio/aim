import NextLink from 'next/link.js';

/**
 * `next/link`'s Link, typed, for server and client components alike.
 *
 * Under `module: nodenext` TypeScript reads the default import of the CJS `next/link.js` as the
 * whole module object (TS2604), which is why client components write `NextLink.default`. A
 * server component cannot: there the default import is already the client reference to Link,
 * and dotting into it (`.default`) fails the build ("You cannot dot into a client module from a
 * server component"). The default import is the component on both sides at runtime (in client
 * code `module.exports` is Link itself), so only its type needs correcting.
 */
export const Link = NextLink as unknown as typeof NextLink.default;
