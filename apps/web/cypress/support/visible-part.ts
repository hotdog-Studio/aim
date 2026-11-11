// The part of a box that is on screen, for a11y.ts's "shows on screen" check. Pure, so a unit test pins it
// (a11y.ts registers Cypress commands when imported).

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The smallest side, in px, a visible part must have to count as shown. */
const MIN_SIDE = 2;

/**
 * Where to look for a control on a `width` x `height` viewport: the middle of the part of `box` that is inside
 * it, or `undefined` when less than 2 px of it is. A control scrolled part way off the edge is shown by its
 * visible part: Chrome scrolls a newly focused control into view only when it is wholly or not at all
 * visible, so a half-visible textarea is where a Tab leaves it, and the middle of the whole box is then off
 * screen where nothing can be hit.
 */
export function visibleCentre(box: Box, width: number, height: number): { x: number; y: number } | undefined {
  const left = Math.max(box.left, 0);
  const top = Math.max(box.top, 0);
  const right = Math.min(box.right, width);
  const bottom = Math.min(box.bottom, height);
  if (right - left < MIN_SIDE || bottom - top < MIN_SIDE) return undefined;
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}
