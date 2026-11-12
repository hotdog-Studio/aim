// A box that scrolls and holds nothing a keyboard can focus (a log, a block of JSON, a tree of folder names) is out of a keyboard's
// reach unless it is a Tab stop of its own (WCAG 2.1.1; axe's scrollable-region-focusable). Such a box is a named region in the Tab
// order with the ring the buttons draw, so the arrow keys scroll it. It is a stop even while its content happens to fit: whether it
// scrolls depends on the viewport and the font, which a render cannot know. (A box with a link or a button in it needs none of this:
// the control is the way in. The tables on the job, jobs and card pages are such boxes.)

/** The attributes of a scroll box that holds only text: a `region` named `label` that Tab reaches. */
export function scrollRegion(label: string): { role: 'region'; 'aria-label': string; tabIndex: 0 } {
  return { role: 'region', 'aria-label': label, tabIndex: 0 };
}

/** The focus ring of a scroll box: the one the buttons, the thumbnail tiles and the token chips draw. */
export const SCROLL_RING = 'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600';
