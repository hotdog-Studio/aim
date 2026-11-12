/**
 * The focus ring of a control or a scroll box: a 2 px blue-600 outline one pixel off the edge, 5.25:1 against the page in light and
 * 3.79:1 in dark. Button, the thumbnail tiles, the token chips and the scroll regions (`scrollRegion.ts`) all draw it;
 * `contrast.cy.tsx` holds each of them to it.
 */
export const FOCUS_RING = 'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600';
