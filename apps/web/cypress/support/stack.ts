// What the e2e specs, commands.ts and the node side (tasks.ts) share about the stack. Nothing here
// registers commands, holds state or needs Node, so a spec may import it (a spec importing
// commands.ts would bundle a second copy).

/** The account `cy.setupAndLogin()` creates and logs in with by default. */
export const USERNAME = 'tom';
export const PASSWORD = 'change-me-1';

/** The header that carries a session's CSRF token (the web's csrf check, R153). */
export const CSRF_HEADER = 'x-aim-csrf';

/**
 * The headers of a request that needs the session's CSRF token: the token first, then `extra`, so a
 * caller's own headers add to it and can never drop it (SW-A-13).
 */
export const csrfHeaders = (token: string, extra: object = {}): Record<string, string> => ({
  [CSRF_HEADER]: token,
  ...extra,
});

/** How long one request to the stack may take (the web gives a test hook's worker call 30 s). */
export const REQUEST_TIMEOUT_MS = 45_000;

/**
 * The `cy.task` timeout of a node-side poll bounded at `pollMs`: past its bound the poll still
 * finishes the request in flight, then fails with its own message, which this leaves room for.
 */
export const taskTimeout = (pollMs: number): number => pollMs + REQUEST_TIMEOUT_MS + 5_000;

/**
 * How long Immich may take to answer its ping (`up --wait` has normally seen it already): the node-side
 * poll's bound (tasks.ts `immichBootstrap`) and, through taskTimeout, the nightly spec's `cy.task` timeout, so
 * the two cannot drift apart (SW-A-19).
 */
export const IMMICH_START_MS = 120_000;

/** The fixture card `basic`'s five importable files, all in `DCIM/100MSDCF/`; it has two more the import ignores. */
export const BASIC_MEDIA: readonly string[] = [
  'DSC00001.JPG',
  'DSC00002.JPG',
  'DSC00003.ARW',
  'DSC00003.JPG',
  'MOV00004.MP4',
];

/**
 * Where a folder exporter with the default layout (`{YYYY}/{YYYY}-{MM}-{DD}`, TZ UTC) files them,
 * relative to its root, in `readTree`'s order.
 */
export const BASIC_DATED: readonly string[] = BASIC_MEDIA.map((name) => `2026/2026-10-23/${name}`);

/** The mtime of every file on `basic` (test/fixtures/cards.ts `OCT_23`). */
const BASIC_MTIME = Date.parse('2026-10-23T10:00:00Z');

/**
 * All seven of `basic`'s files as the upload panel's photo picker gets them from a desktop browser:
 * the five media, the GoPro proxy (ignored, file type) and the AppleDouble file (ignored, hidden),
 * read from the fixture card (paths from apps/web), each with the card's mtime as its
 * `lastModified`. Cypress would stamp the pick time instead, and the clip, which carries no date of
 * its own, would then be filed under the day the spec ran.
 */
export const BASIC_PICK: readonly Cypress.FileReferenceObject[] = [
  ...BASIC_MEDIA,
  'GOPR0005.LRV',
  '._DSC00001.JPG',
].map((name) => ({
  contents: `../../test/fixtures/cards/basic/DCIM/100MSDCF/${name}`,
  fileName: name,
  lastModified: BASIC_MTIME,
}));

export interface ExportRoot {
  /** The exporter's `root` in the container, under the allowed `/import`. */
  stack: string;
  /** The same directory from the repo root, as `cy.task('readTree')` and `cy.task('exists')` take it. */
  repo: string;
}

/**
 * A directory of this spec's own for its exporters' roots (R184). A reset keeps `/import` (nothing
 * deletes under an allowed root), so every run of every spec writes under a fresh one and never
 * reads another's files: `<spec>-<run nonce>`.
 */
export function exportRoot(spec: string): ExportRoot {
  const dir = `${spec}-${Date.now().toString(36)}`;
  return { stack: `/import/${dir}`, repo: `e2e/import/${dir}` };
}
