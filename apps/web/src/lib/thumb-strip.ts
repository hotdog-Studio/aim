// The job page's thumbnail strip is paged (R170): the page carries the first tiles and a count, the rest come from
// `GET /api/jobs/<id>/strip` as the grid scrolls. No server code here: the client component imports it too.

/** Tiles in the page's first load, and in each page the route answers by default. */
export const STRIP_PAGE_SIZE = 60;
/** The most tiles one route call may ask for. */
export const STRIP_MAX_LIMIT = 200;
