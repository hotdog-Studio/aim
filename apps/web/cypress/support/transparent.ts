// A computed colour that paints nothing, for a11y.ts's focus-ring check. Pure, so a unit test pins it
// (a11y.ts registers Cypress commands when imported).

/**
 * A colour as the browser computes it that paints nothing: the keyword, `rgba(r, g, b, 0)`, or any colour
 * function whose alpha after the slash is 0 (`lab(... / 0)`, `oklch(... / 0)`, what a Tailwind `/0` modifier
 * computes to). A `2px solid transparent` outline is the forced-colors idiom, not a ring a person can see.
 * The comma form is only `rgba(`: an `rgb(255, 255, 0)` ends in ", 0)" too and is yellow.
 */
export const isTransparent = (color: string): boolean =>
  color === 'transparent' ||
  (color.startsWith('rgba(') && color.endsWith(', 0)')) ||
  color.endsWith('/ 0)');
