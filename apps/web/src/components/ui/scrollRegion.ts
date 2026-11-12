// A box that scrolls and holds nothing a keyboard can focus (a log, a block of JSON, a tree of folder names) is out of a keyboard's
// reach unless it is a Tab stop of its own (WCAG 2.1.1; axe's scrollable-region-focusable). Such a box is a named region in the Tab
// order with the ring the buttons draw (FOCUS_RING), so the arrow keys scroll it. It is a stop even while its content happens to fit:
// whether it scrolls depends on the viewport and the font, which a render cannot know. (A box with a link or a button in it needs none
// of this: the control is the way in. The tables on the job, jobs and card pages are such boxes.)

/** What names a region: a text, or the id of the visible label that already says it (so the name is not said twice). */
export type RegionName = string | { labelledBy: string };

/** The attributes of a scroll box that holds only text: a `region` with a name that Tab reaches. */
export function scrollRegion(name: RegionName): { role: 'region'; 'aria-label'?: string; 'aria-labelledby'?: string; tabIndex: 0 } {
  return typeof name === 'string'
    ? { role: 'region', 'aria-label': name, tabIndex: 0 }
    : { role: 'region', 'aria-labelledby': name.labelledBy, tabIndex: 0 };
}
