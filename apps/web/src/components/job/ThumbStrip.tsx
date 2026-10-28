/**
 * The job's thumbnail strip. A placeholder that renders nothing: Task 50 fills it in (96 px
 * tiles, lazy-loaded, the first 60 then "Show all", each jumping to its `#file-<rowid>` row).
 */
export const ThumbStrip: (props: Readonly<{ jobId: number }>) => null = () => null;
