import { useState } from 'react';
import type { TreeNode } from '@aim/core/layout';
import type { ReactElement } from 'react';
import { AUTOMATIC_HEADER } from '../../lib/automatic-header.ts';
import { HIDE_SKIPPED_KEY } from '../../lib/hide-skipped.ts';
import type { JobDetail, JobFileItem, StripFile } from '../../server/queries.ts';
import { FilesTab } from './FilesTab.tsx';
import { HideSkippedHeader, HideSkippedProvider } from './HideSkipped.tsx';
import { SummaryTiles } from './SummaryTiles.tsx';
import { ThumbStrip } from './ThumbStrip.tsx';

// The job page's "Hide skipped" box, with the pieces it governs mounted together as the page does: the heading row,
// the summary tiles, the thumbnail grid and the Files list. The job is the owner's screenshot: 4 files imported and
// 154 skipped as already imported, 158 tiles in all.

const FILES = { method: 'GET', pathname: '/api/jobs/1/files' };
const STRIP = { method: 'GET', pathname: '/api/jobs/1/strip' };

const COUNTS = { all: 158, pending: 0, imported: 4, partial: 0, failed: 0, skipped: 154, ignored: 0, cancelled: 0 };

const job = (o: Partial<JobDetail> = {}): JobDetail => ({
  id: 1,
  volume_id: 'SONY-1',
  trigger: 'auto',
  exporters: '["nas"]',
  status: 'success',
  phase: 'finishing',
  files_total: 4,
  files_done: 4,
  files_skipped: 154,
  files_failed: 0,
  files_ignored: 0,
  files_partial: 0,
  bytes_total: 1e8,
  bytes_done: 1e8,
  photos: 158,
  videos: 0,
  audio: 0,
  date_min: null,
  date_max: null,
  message: null,
  started_at: '2026-10-27T18:42:10.000Z',
  finished_at: '2026-10-27T18:46:22.000Z',
  retry_of: null,
  nickname: null,
  label: 'SONY ZV-E10',
  exporter_summary: [],
  files_verified: 4,
  files_retryable: 0,
  retried_as: null,
  snapshot: null,
  ...o,
});

/** `count` files from rowid 1: the first `imported` are imported, the rest skipped as already imported. */
function filesOf(count: number, imported: number): JobFileItem[] {
  return Array.from({ length: count }, (_, i) => {
    const isImported = i < imported;
    return {
      id: i + 1,
      job_id: 1,
      relpath: `DCIM/100MSDCF/DSC${String(i + 1).padStart(5, '0')}.JPG`,
      size: 1_000_000,
      mtime: null,
      taken_at: '2026-10-01T10:04:59',
      camera: 'ILCE-7M3',
      thumb: 0,
      checksum: null,
      status: isImported ? 'imported' : 'skipped',
      reason: isImported ? null : 'already_imported',
      previous_job_id: isImported ? null : 3,
      error: null,
      support: null,
      merged_head: null,
      results: [],
    };
  });
}

const skippedIn = (files: JobFileItem[]): number => files.filter((f) => f.status === 'skipped').length;

const stripOf = (files: JobFileItem[]): StripFile[] =>
  files.map((f) => ({ rowid: f.id, relpath: f.relpath ?? '', kind: 'photo', thumb: false, skipped: f.status === 'skipped' }));

/** The route answers: the files list (filtered by `status` when asked) and the strip, a page at a time, of `files`. */
function serve(files: JobFileItem[]): void {
  cy.intercept(FILES, (req) => {
    const listed = req.query.status === 'skipped' ? files.filter((f) => f.status === 'skipped') : files;
    const n = Number(req.query.page ?? 1);
    req.reply({ items: listed.slice((n - 1) * 200, n * 200), total: listed.length, counts: COUNTS, page: n, per_page: 200 });
  });
  const strip = stripOf(files);
  cy.intercept(STRIP, (req) => {
    const after = Number(new URL(req.url).searchParams.get('after'));
    const limit = Number(new URL(req.url).searchParams.get('limit'));
    req.reply({ items: strip.filter((f) => f.rowid > after).slice(0, limit), total: strip.length });
  }).as('strip');
}

/**
 * The strip of the 158-file job has loaded its further page by itself (it looks 200 at a time, and 98 files remain
 * after the page's own 60). The answer is waited for, then the end marker, which goes with the last page: the marker
 * alone could be missing for a moment before the first render.
 */
function stripLoaded(): void {
  cy.wait('@strip');
  cy.get('[data-strip-end]').should('not.exist');
}

/** The job page's parts, in the page's order, under the provider. */
function JobView({ files }: Readonly<{ files: JobFileItem[] }>): ReactElement {
  const skipped = skippedIn(files);
  return (
    <HideSkippedProvider>
      <HideSkippedHeader skipped={skipped}>
        <h1>Job #1 SONY ZV-E10</h1>
        <p>Started 2026-10-27 18:42 · finished 2026-10-27 18:46</p>
      </HideSkippedHeader>
      <SummaryTiles job={job({ files_skipped: skipped })} />
      <ThumbStrip jobId={1} files={stripOf(files).slice(0, 60)} total={files.length} />
      <FilesTab jobId={1} counts={COUNTS} exporters={[]} />
    </HideSkippedProvider>
  );
}

// Selectors, not helper chains: each `it` states its assertions on a `cy` chain of its own (Sonar S2699).
const TILES = 'section[aria-label="Thumbnails"] a';
const ROWS = 'tr[id^="file-"]';
/** The page's one checkbox, "Hide skipped". */
const BOX = 'input[type=checkbox]';

/** The summary tiles as label → value. */
function statTiles(): Cypress.Chainable<string[][]> {
  return cy.get('dl > div').then((els) =>
    [...els].map((el) => [el.querySelector('dt')?.textContent ?? '', el.querySelector('dd')?.textContent ?? '']),
  );
}

/** The summary tiles' first five: the job's counts as the owner's screenshot shows them. */
const SCREENSHOT_STATS = [
  ['Files to import', '4'],
  ['Imported', '4'],
  ['Skipped', '154'],
  ['Ignored', '0'],
  ['Failed', '0'],
];

const ALL = filesOf(158, 4);

/** The page in each state axe looks at: the default, the box unchecked, and Skipped selected in Files. */
const STATES: ReadonlyArray<{ name: string; set: () => void; settled: () => void }> = [
  {
    name: 'the box checked and the count line shown',
    set: () => undefined,
    settled: () => void cy.contains('154 skipped files hidden').should('be.visible'),
  },
  {
    name: 'the box unchecked and every tile shown',
    set: uncheckWhenLoaded,
    settled: () => void cy.get(TILES).should('have.length', 158),
  },
  {
    name: 'Skipped selected in Files and the box implied off',
    set: () => {
      stripLoaded();
      cy.contains('button', 'Skipped 154').click();
    },
    settled: () => void cy.get(ROWS).should('have.length', 154),
  },
];

/** An IntersectionObserver that never reports: only "Load more" loads (the real one would race it). */
let realObserver: typeof IntersectionObserver | undefined;
function silenceObserver(): void {
  cy.window().then((win) => {
    realObserver = win.IntersectionObserver;
    win.IntersectionObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    } as unknown as typeof IntersectionObserver;
  });
}

/**
 * With the skipped tiles shown the grid's end is out of view, so the strip waits for "Load more": click it until
 * the whole job (158 tiles) is in. The observer must be silenced (`silenceObserver`) so no load races a click.
 */
function loadEveryTile(): void {
  cy.contains('button', 'Load more (98 more)').click();
  cy.contains('button', 'Load more (38 more)').click();
  cy.contains('button', 'Load more').should('not.exist');
  cy.get(TILES).should('have.length', 158);
}

/** Unchecks the box once the strip, loading by itself while only 4 tiles show, has every page in. */
function uncheckWhenLoaded(): void {
  stripLoaded();
  cy.get(BOX).uncheck();
}

/**
 * The page's own `fetch`, spied from before the mount (alias `fetch`): what the page SENT. The intercepts' lists (`@x.all`) are what
 * Cypress's proxy heard, which comes a moment later and was once listed twice for one request (the first files request, one run in
 * about eighty), so the assertions on how many requests and which ones read this, and the lists only for what was answered.
 */
let pageFetch: sinon.SinonSpy | undefined;

/** The requests the page sent to `path` so far (`/api/jobs/1/files` is the list, `/api/jobs/1/strip` the strip), in the order sent. */
const sentTo = (path: string): URL[] =>
  (pageFetch?.getCalls() ?? []).map((c) => new URL(String(c.args[0]), 'http://aim.test')).filter((u) => u.pathname === path);
const FILES_PATH = '/api/jobs/1/files';
const STRIP_PATH = '/api/jobs/1/strip';

describe('Hide skipped on the job page', () => {
  beforeEach(() => {
    cy.window().then((win) => {
      win.localStorage.removeItem(HIDE_SKIPPED_KEY);
      pageFetch = cy.spy(win, 'fetch').as('fetch') as unknown as sinon.SinonSpy;
    });
  });

  afterEach(() => {
    cy.window().then((win) => {
      if (realObserver !== undefined) win.IntersectionObserver = realObserver;
      realObserver = undefined;
    });
  });

  describe('by default', () => {
    beforeEach(() => {
      serve(ALL);
      cy.mount(<JobView files={ALL} />);
    });

    it('has a labelled "Hide skipped" box, checked and enabled', () => {
      cy.get(BOX).should('be.checked').and('be.enabled');
      cy.contains('label', 'Hide skipped').should('be.visible');
    });

    it('hides the skipped tiles of the grid, the pages it loads by itself too: 4 of 158 show', () => {
      cy.get(TILES).should('have.length', 4);
      // The strip loads the rest by itself (its end is in view): wait for it to have loaded every page.
      stripLoaded();
      cy.get(TILES).should('have.length', 4);
      cy.get(TILES).first().should('have.attr', 'href', '#file-1');
    });

    it('hides the skipped rows of the Files list', () => {
      cy.get(ROWS).should('have.length', 4);
      cy.get(ROWS).first().should('contain.text', 'DSC00001.JPG').and('contain.text', 'imported');
    });

    it('says once, by the box, how many files are hidden, and the box is described by it', () => {
      cy.contains('154 skipped files hidden').should('have.length', 1).and('be.visible');
      cy.contains('154 skipped files hidden')
        .should('have.attr', 'id')
        .then((id) => cy.get(BOX).should('have.attr', 'aria-describedby', id));
    });

    it('leaves the summary tiles and the Files counts alone', () => {
      statTiles().should((all) => expect(all.slice(0, 5)).to.deep.equal(SCREENSHOT_STATS));
      cy.contains('button', 'All 158').should('have.attr', 'aria-pressed', 'true');
      cy.contains('button', 'Skipped 154').should('exist');
    });

    it('stores nothing until the box is changed', () => {
      cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', null);
    });
  });

  describe('unchecking the box', () => {
    beforeEach(() => {
      serve(ALL);
      cy.mount(<JobView files={ALL} />);
      uncheckWhenLoaded();
    });

    it('shows all 158 tiles and all 158 rows, with no hidden line', () => {
      cy.get(TILES).should('have.length', 158);
      cy.get(ROWS).should('have.length', 158);
      cy.contains('skipped files hidden').should('not.exist');
      cy.get(BOX).should('not.be.checked').and('not.have.attr', 'aria-describedby');
    });

    it('leaves the summary tiles and the Files counts as they were', () => {
      statTiles().should((all) => expect(all.slice(0, 5)).to.deep.equal(SCREENSHOT_STATS));
      cy.contains('button', 'All 158').should('exist');
    });

    it('is remembered, under one key; checking the box again forgets the key', () => {
      cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', '0');
      cy.get(BOX).check();
      cy.get(TILES).should('have.length', 4);
      cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', null);
    });
  });

  describe('a stored choice', () => {
    it('unchecked is restored on the next visit: the page mounts with every tile shown', () => {
      cy.window().then((win) => win.localStorage.setItem(HIDE_SKIPPED_KEY, '0'));
      serve(ALL);
      silenceObserver();
      cy.mount(<JobView files={ALL} />);
      cy.get(BOX).should('not.be.checked');
      cy.get(TILES).should('have.length', 60); // skipped tiles show from the first frame: the first page is all there
      loadEveryTile();
      cy.get(ROWS).should('have.length', 158);
      cy.contains('skipped files hidden').should('not.exist');
    });

    it('carries over from one mount to the next: unchecked here, still unchecked on another job page', () => {
      serve(ALL);
      silenceObserver();
      cy.mount(<JobView files={ALL} />);
      cy.get(BOX).uncheck();
      cy.mount(<JobView files={ALL} />);
      cy.get(BOX).should('not.be.checked');
      cy.get(TILES).should('have.length', 60);
      loadEveryTile();
    });

    it('that is garbage means the default: checked', () => {
      cy.window().then((win) => win.localStorage.setItem(HIDE_SKIPPED_KEY, 'banana'));
      serve(ALL);
      cy.mount(<JobView files={ALL} />);
      cy.get(BOX).should('be.checked');
      cy.get(TILES).should('have.length', 4);
    });

    it('does not break the page when the storage is unavailable: checked, and the box still works for this page', () => {
      cy.window().then((win) => {
        cy.stub(win.Storage.prototype, 'getItem').throws(new DOMException('The operation is insecure.', 'SecurityError'));
        cy.stub(win.Storage.prototype, 'setItem').throws(new DOMException('The quota has been exceeded.', 'QuotaExceededError'));
        cy.stub(win.Storage.prototype, 'removeItem').throws(new DOMException('The operation is insecure.', 'SecurityError'));
      });
      serve(ALL);
      cy.mount(<JobView files={ALL} />);
      cy.get(BOX).should('be.checked');
      cy.get(TILES).should('have.length', 4);
      uncheckWhenLoaded();
      cy.get(TILES).should('have.length', 158);
      cy.get(BOX).check();
      cy.get(TILES).should('have.length', 4);
    });
  });

  describe('when every file is skipped', () => {
    const everySkipped = filesOf(3, 0);

    beforeEach(() => {
      serve(everySkipped);
      cy.mount(<JobView files={everySkipped} />);
    });

    it('says so in place of an empty grid and an empty table, and the count line says how many', () => {
      cy.contains('3 skipped files hidden').should('be.visible');
      cy.get(TILES).should('not.exist');
      cy.get(ROWS).should('not.exist');
      cy.contains('No thumbnails to show: every file was skipped.').should('be.visible');
      cy.contains('No files to show: every file listed here was skipped.').should('be.visible');
    });

    it('shows them again when the box is unchecked', () => {
      cy.get(BOX).uncheck();
      cy.get(TILES).should('have.length', 3);
      cy.get(ROWS).should('have.length', 3);
      cy.contains('No thumbnails to show').should('not.exist');
      cy.contains('No files to show').should('not.exist');
    });
  });

  it('says "1 skipped file hidden" for one', () => {
    const one = filesOf(3, 2);
    serve(one);
    cy.mount(<JobView files={one} />);
    cy.contains('1 skipped file hidden').should('be.visible');
    cy.get(TILES).should('have.length', 2);
  });

  it('says nothing when no file was skipped', () => {
    const none = filesOf(3, 3);
    serve(none);
    cy.mount(<JobView files={none} />);
    cy.get(TILES).should('have.length', 3);
    cy.contains('skipped file').should('not.exist');
    cy.get(BOX).should('be.checked');
  });

  describe('selecting Skipped in the Files list', () => {
    beforeEach(() => {
      serve(ALL);
      cy.mount(<JobView files={ALL} />);
      cy.get(ROWS).should('have.length', 4);
      stripLoaded();
      cy.contains('button', 'Skipped 154').click();
    });

    it('shows the skipped files: the list holds all 154, the grid every tile', () => {
      cy.get(ROWS).should('have.length', 154);
      cy.get(TILES).should('have.length', 158);
      cy.contains('button', 'Skipped 154').should('have.attr', 'aria-pressed', 'true');
    });

    it('reads as the box off and disabled, says why, and claims nothing is hidden', () => {
      cy.get(BOX).should('not.be.checked').and('be.disabled');
      cy.contains('skipped files hidden').should('not.exist');
      cy.contains('Skipped files show while Skipped is selected in Files.')
        .should('be.visible')
        .should('have.attr', 'id')
        .then((id) => cy.get(BOX).should('have.attr', 'aria-describedby', id));
    });

    it('does not touch the stored choice', () => {
      cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', null);
    });

    it('gives the box back, checked, when the selection is cleared: the skipped files hide again', () => {
      cy.contains('button', 'All 158').click();
      cy.get(BOX).should('be.checked').and('be.enabled');
      cy.get(ROWS).should('have.length', 4);
      cy.get(TILES).should('have.length', 4);
      cy.contains('154 skipped files hidden').should('be.visible');
      cy.contains('Skipped files show while').should('not.exist');
      cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', null);
    });

    it('selecting another state is not selecting Skipped: the box is back', () => {
      cy.contains('button', 'Imported 4').click();
      cy.get(BOX).should('be.checked').and('be.enabled');
      cy.get(TILES).should('have.length', 4);
    });
  });

  describe('selecting Skipped with the stored choice off', () => {
    it('keeps the stored choice off through and after the selection', () => {
      cy.window().then((win) => win.localStorage.setItem(HIDE_SKIPPED_KEY, '0'));
      serve(ALL);
      cy.mount(<JobView files={ALL} />);
      cy.contains('button', 'Skipped 154').click();
      cy.get(BOX).should('not.be.checked').and('be.disabled');
      cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', '0');
      cy.contains('button', 'All 158').click();
      cy.get(BOX).should('not.be.checked').and('be.enabled');
      cy.get(ROWS).should('have.length', 158);
      cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', '0');
    });
  });

  describe('a running job: what arrives follows the rule', () => {
    function Progressing(): ReactElement {
      const [step, setStep] = useState(0);
      // The page refreshes in place with what the worker has found so far: first one skipped file, then three.
      const files = filesOf(step === 0 ? 3 : 5, 2);
      return (
        <>
          <button onClick={() => setStep(1)}>The job goes on</button>
          <JobView files={files} />
        </>
      );
    }

    it('hides tiles that arrive skipped and keeps the count line right', () => {
      serve(filesOf(5, 2));
      cy.mount(<Progressing />);
      cy.get(TILES).should('have.length', 2);
      cy.contains('1 skipped file hidden').should('be.visible');
      cy.contains('button', 'The job goes on').click();
      cy.contains('3 skipped files hidden').should('be.visible');
      cy.get(TILES).should('have.length', 2);
      cy.get(BOX).uncheck();
      cy.get(TILES).should('have.length', 5);
    });
  });

  describe('by keyboard', () => {
    it('Space toggles the box and the focus stays on it while the tiles come and go', () => {
      serve(ALL);
      cy.mount(<JobView files={ALL} />);
      cy.get(TILES).should('have.length', 4);
      stripLoaded();
      cy.get(BOX).focus();
      cy.pressKey('Space');
      cy.get(TILES).should('have.length', 158);
      cy.focused().should('have.attr', 'type', 'checkbox');
      cy.pressKey('Space');
      cy.get(TILES).should('have.length', 4);
      cy.focused().should('have.attr', 'type', 'checkbox');
    });

    it('"Load more" by keyboard focuses the first added tile that shows, not a hidden one', () => {
      // 60 imported tiles fill the first page, so nothing is looked for by itself; the next 10 hold two imported ones.
      const files = filesOf(70, 60).map((f) => (f.id === 63 || f.id === 65 ? { ...f, status: 'imported', reason: null } : f));
      serve(files);
      silenceObserver();
      cy.mount(<JobView files={files} />);
      cy.get(TILES).should('have.length', 60);
      cy.contains('button', 'Load more (10 left to look through)').focus();
      cy.pressKey('Enter');
      cy.get(TILES).should('have.length', 62);
      cy.focused().should('have.attr', 'href', '#file-63');
    });

    it('"Load more" by keyboard, when every tile it adds is hidden and the strip ends, keeps the focus on the last tile that shows', () => {
      const files = filesOf(70, 60); // the last 10 are skipped
      serve(files);
      silenceObserver();
      cy.mount(<JobView files={files} />);
      cy.get(TILES).should('have.length', 60);
      cy.contains('button', 'Load more (10 left to look through)').focus();
      cy.pressKey('Enter');
      cy.contains('button', 'Load more').should('not.exist');
      cy.get(TILES).should('have.length', 60);
      cy.focused().should('have.attr', 'href', '#file-60');
    });

    it('"Load more" by keyboard, when no tile shows at all and the strip ends, hands the focus to the note that says so', () => {
      // Every file is skipped. The page it looks through by itself fails once, so the button is there to press.
      const files = filesOf(70, 0);
      serve(files);
      let failed = false;
      cy.intercept(STRIP, (req) => {
        if (!failed) {
          failed = true;
          req.reply({ statusCode: 502, body: { error: 'Import service restarting' } });
          return;
        }
        req.reply({ items: stripOf(files).slice(60), total: 70 });
      });
      silenceObserver();
      cy.mount(<JobView files={files} />);
      cy.get('[role=alert]').should('contain.text', 'Import service restarting');
      cy.contains('No thumbnails to show').should('not.exist'); // more is coming: not yet "every file"
      cy.contains('button', 'Load more (10 left to look through)').focus();
      cy.pressKey('Enter');
      cy.contains('No thumbnails to show: every file was skipped.').should('be.visible');
      cy.focused().should('have.attr', 'data-strip-note');
    });
  });

  describe('keeping on looking, in the browser, for files that show', () => {
    /** `count` files from rowid 1, all skipped but the ids in `shown`, which are imported. */
    const except = (count: number, shown: number[]): JobFileItem[] =>
      filesOf(count, 0).map((f) => (shown.includes(f.id) ? { ...f, status: 'imported', reason: null } : f));
    const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

    /** The URLs' queries of the requests `calls` holds, for the message of a failed assertion on them (a stray request shows by its query). */
    const urlsOf = (calls: unknown): string => (calls as Array<{ request: { url: string } }>).map((c) => new URL(c.request.url).search || '(none)').join(' ');
    /** `name` in the query of each request the page sent to `path`, in the order sent. */
    const pageAsked = (path: string, name: string): Array<string | null> => sentTo(path).map((u) => u.searchParams.get(name));
    /**
     * What a failed assertion on the page's requests says: what the page sent, and what the proxy heard, which is longer when the proxy
     * listed a request twice (the harness, not the product: the page's own count is the product's).
     */
    const sentText = (path: string, heard: unknown): string => {
      const sent = sentTo(path).length;
      const listed = (heard as unknown[]).length;
      const extra = listed > sent ? ` The proxy listed ${listed - sent} more than the page sent: a duplicate at the harness, not the product.` : '';
      return `the page sent ${sent} request(s) to ${path}: ${sentTo(path).map((u) => u.search || '(none)').join(' ')}; the proxy listed ${listed}: ${urlsOf(heard)}.${extra}`;
    };
    /**
     * Waits until the requests the page has sent to `path` have the `name` values `expected`, in the order sent. The page's own spy
     * answers at once; waiting is for the chain's next request, which the render that shows a tile sends a moment after the test saw
     * the tile (reading the proxy's list instead failed two runs in twelve on that, gate 8fa4cdd). `alias` is the intercept whose
     * list is printed when it fails.
     */
    const sentAre = (path: string, alias: string, name: string, expected: ReadonlyArray<string | null>) =>
      cy.get(alias).should((heard) => {
        expect(pageAsked(path, name), sentText(path, heard)).to.deep.equal(expected);
      });
    /** `sentAre` for the strip's `after`s. */
    const aftersAre = (expected: ReadonlyArray<string | null>) => sentAre(STRIP_PATH, '@strip.all', 'after', expected);
    /** `sentAre` for the files list's `page`s (null for the first, which sends none). */
    const pagesAre = (expected: ReadonlyArray<string | null>) => sentAre(FILES_PATH, '@files.all', 'page', expected);
    /**
     * The page has sent exactly `count` requests to `path` by now. A snapshot, for after the state that ends the sequence (the chain's
     * end, the disabled Next, the count line), so that a request that arrives later and should not is seen by the ones that follow it.
     */
    const sentCountIs = (path: string, alias: string, count: number) =>
      cy.get(alias).should((heard) => {
        expect(sentTo(path), sentText(path, heard)).to.have.length(count);
      });

    /** The held request has reached the route: only then does leaving, unchecking or replacing test the aborting of it. */
    function heldRequest(hold: { run?: () => void }): void {
      cy.wrap(null).should(() => expect(hold.run).to.be.a('function'));
    }
    /** Lets the held request be answered. */
    function releaseHeld(hold: { run?: () => void }): void {
      heldRequest(hold);
      cy.then(() => hold.run?.());
    }

    /** Spies on the console's errors; `fetch` is spied for every test (`pageFetch`, alias `fetch`), and carries the signal the page aborts a request with. */
    function watchFetch(): void {
      cy.window().then((win) => {
        cy.spy(win.console, 'error').as('consoleError');
      });
    }
    /** Whether the page aborted the request whose path holds `part`. */
    function aborted(part: string): Cypress.Chainable<unknown> {
      return cy.get('@fetch').should((spy) => {
        const call = (spy as unknown as sinon.SinonSpy).getCalls().find((c) => String(c.args[0]).includes(part));
        expect((call?.args[1] as RequestInit | undefined)?.signal?.aborted).to.equal(true);
      });
    }
    /** The console's errors but the dev server's own noise: none. */
    function consoleIsQuiet(): Cypress.Chainable<unknown> {
      return cy.get('@consoleError').should((spy) => {
        const lines = (spy as unknown as sinon.SinonSpy)
          .getCalls()
          .map((c) => String(c.args[0]))
          .filter((l) => !l.startsWith('[webpack-dev-server]'));
        expect(lines).to.deep.equal([]);
      });
    }

    describe('the thumbnail strip (60 a page, the pages it looks through 200)', () => {
      // 450 files: the page's own 60 and, by the chain, 200 and 190 more. The four imported ones are in the last page.
      const files = except(450, range(301, 304));

      /** The strip route's answer for the request `url`: the `limit` rows after `after`. */
      const answer = (list: JobFileItem[], url: string, total = list.length) => {
        const after = Number(new URL(url).searchParams.get('after'));
        const limit = Number(new URL(url).searchParams.get('limit'));
        return { items: stripOf(list).filter((f) => f.rowid > after).slice(0, limit), total };
      };

      /** A strip route that answers the first request only when `release` is called and the rest at once. */
      function holdFirstStrip(release: { run?: () => void }, list = files): void {
        let calls = 0;
        cy.intercept(STRIP, (req) => {
          calls += 1;
          if (calls > 1) {
            req.reply(answer(list, req.url));
            return;
          }
          return new Promise<void>((resolve) => {
            release.run = () => {
              req.reply(answer(list, req.url));
              resolve();
            };
          });
        }).as('strip');
      }

      it('asks for the next pages itself until files show, no click, 200 at a time: the four appear after two requests, in order', () => {
        serve(files);
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.get(TILES).should('have.length', 4);
        aftersAre(['60', '260']);
        sentAre(STRIP_PATH, '@strip.all', 'limit', ['200', '200']);
        cy.get('[data-strip-end]').should('not.exist');
        cy.contains('446 skipped files hidden').should('be.visible');
        sentCountIs(STRIP_PATH, '@strip.all', 2); // the chain has ended: nothing more was sent after the count line showed
      });

      it('says how far it has looked while it does, and the count line takes over when it is done', () => {
        const hold: { run?: () => void } = {};
        serve(files);
        holdFirstStrip(hold);
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.contains('Looking through 60 of 450 files…').should('be.visible');
        cy.contains('skipped files hidden').should('not.exist');
        releaseHeld(hold);
        cy.contains('446 skipped files hidden').should('be.visible');
        cy.contains('Looking through').should('not.exist');
      });

      it('stops when the box is unchecked mid-way: the request in flight is aborted and no other is sent', () => {
        const hold: { run?: () => void } = {};
        serve(files);
        holdFirstStrip(hold);
        watchFetch();
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.contains('Looking through 60 of 450 files…').should('be.visible');
        heldRequest(hold);
        cy.get(BOX).uncheck();
        aborted('/strip');
        cy.get(TILES).should('have.length', 60);
        releaseHeld(hold);
        cy.get(TILES).should('have.length', 60);
        aftersAre(['60']);
        cy.contains('Looking through').should('not.exist');
      });

      it('stops when Skipped is selected in Files mid-way: the request in flight is aborted', () => {
        const hold: { run?: () => void } = {};
        serve(files);
        holdFirstStrip(hold);
        watchFetch();
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.contains('Looking through 60 of 450 files…').should('be.visible');
        heldRequest(hold);
        cy.contains('button', 'Skipped 154').click();
        aborted('/strip');
        releaseHeld(hold);
        cy.get(TILES).should('have.length', 60);
        aftersAre(['60']);
      });

      it('stops when the page is left: the request is aborted, nothing is set after it, the console stays quiet', () => {
        const hold: { run?: () => void } = {};
        function Leavable(): ReactElement {
          const [gone, setGone] = useState(false);
          return (
            <>
              <button onClick={() => setGone(true)}>Leave the page</button>
              {!gone && <JobView files={files} />}
            </>
          );
        }
        serve(files);
        holdFirstStrip(hold);
        watchFetch();
        silenceObserver();
        cy.mount(<Leavable />);
        cy.contains('Looking through 60 of 450 files…').should('be.visible');
        heldRequest(hold);
        cy.contains('button', 'Leave the page').click();
        aborted('/strip');
        releaseHeld(hold);
        cy.get('section[aria-label="Thumbnails"]').should('not.exist');
        consoleIsQuiet();
        aftersAre(['60']);
      });

      it('stops on a failed page and shows the strip\'s own "Could not load more", with "Load more" to try again, which goes on looking', () => {
        serve(files);
        let failed = false;
        cy.intercept(STRIP, (req) => {
          if (!failed) {
            failed = true;
            req.reply({ statusCode: 502, body: { error: 'Import service restarting' } });
            return;
          }
          req.reply(answer(files, req.url));
        }).as('strip');
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.get('[role=alert]').should('contain.text', 'Could not load more: Import service restarting');
        aftersAre(['60']);
        cy.get(TILES).should('not.exist');
        cy.contains('Looking through').should('not.exist');
        cy.contains('button', 'Load more (390 left to look through)').click();
        cy.get(TILES).should('have.length', 4);
        cy.get('[role=alert]').should('not.exist');
        // The click asks 60, as "Load more" always did; what it then looks through by itself, 200 at a time.
        aftersAre(['60', '60', '120', '320']);
      });

      it('"Load more" afterwards looks on for the next screenful: until 60 more files show', () => {
        // 60 imported fill the first page (nothing is looked for by itself); then 120 skipped, 60 imported, 160 more.
        const many = except(400, [...range(1, 60), ...range(181, 240)]);
        serve(many);
        silenceObserver();
        cy.mount(<JobView files={many} />);
        cy.get(TILES).should('have.length', 60);
        cy.contains('button', 'Load more (340 left to look through)').click();
        cy.get(TILES).should('have.length', 120);
        aftersAre(['60', '120']);
        cy.contains('button', 'Load more (80 left to look through)').should('be.visible');
      });

      it('makes the requests it always made when no file is skipped: none by itself, one per "Load more"', () => {
        const none = except(120, range(1, 120));
        serve(none);
        silenceObserver();
        cy.mount(<JobView files={none} />);
        cy.get(TILES).should('have.length', 60);
        sentCountIs(STRIP_PATH, '@strip.all', 0);
        cy.contains('button', 'Load more (60 left to look through)').click();
        cy.get(TILES).should('have.length', 120);
        aftersAre(['60']);
      });

      it('does not look by itself while the box is off, however many of what it holds are skipped', () => {
        cy.window().then((win) => win.localStorage.setItem(HIDE_SKIPPED_KEY, '0'));
        serve(files);
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.get(TILES).should('have.length', 60);
        sentCountIs(STRIP_PATH, '@strip.all', 0);
        cy.contains('Looking through').should('not.exist');
      });

      it('marks the requests it sends by itself automatic, and the ones a person asks for not', () => {
        const many = except(400, [...range(1, 60), ...range(181, 240)]);
        serve(many);
        silenceObserver();
        cy.mount(<JobView files={many} />);
        cy.get(TILES).should('have.length', 60);
        cy.contains('button', 'Load more (340 left to look through)').click();
        cy.get(TILES).should('have.length', 120);
        cy.get('@strip.all').then((calls) => {
          const headers = (calls as Array<{ request: { headers: Record<string, unknown> } }>).map((c) => c.request.headers[AUTOMATIC_HEADER]);
          expect(headers).to.deep.equal([undefined, '1']);
        });
      });

      it('stops, however long the answers, once a chained page adds nothing: it never loops', () => {
        // The page carries 200 skipped tiles; the route answers every request with those same 200 (a full page of repeats).
        const held = except(500, []).slice(0, 200);
        cy.intercept(STRIP, { items: stripOf(held), total: 500 }).as('strip');
        silenceObserver();
        cy.mount(
          <HideSkippedProvider>
            <ThumbStrip jobId={1} files={stripOf(held)} total={500} />
          </HideSkippedProvider>,
        );
        cy.get('[data-strip-end]').should('not.exist'); // the strip ended
        sentCountIs(STRIP_PATH, '@strip.all', 1);
      });

      describe('when the page hands over other data (the job ended and the page refreshed in place)', () => {
        /** Job A, then job B: another total, so the strip takes B for new data; the imported files are not the same ones. */
        const jobA = except(450, range(101, 104));
        const jobB = except(451, range(411, 414));
        function Refreshing(): ReactElement {
          const [step, setStep] = useState(0);
          return (
            <>
              <button onClick={() => setStep(1)}>The job ends</button>
              <JobView files={step === 0 ? jobA : jobB} />
            </>
          );
        }
        /** Answers by what is asked for: job B's rows once the page has been refreshed, else job A's. */
        function serveBoth(hold: { run?: () => void }, which: { b: boolean }): void {
          let calls = 0;
          serve(jobA);
          cy.intercept(STRIP, (req) => {
            calls += 1;
            if (calls > 1) {
              req.reply(which.b ? answer(jobB, req.url) : answer(jobA, req.url));
              return;
            }
            return new Promise<void>((resolve) => {
              hold.run = () => {
                req.reply(answer(jobA, req.url));
                resolve();
              };
            });
          }).as('strip');
        }

        it('aborts the chain in flight and looks through the new data', () => {
          const hold: { run?: () => void } = {};
          const which = { b: false };
          serveBoth(hold, which);
          watchFetch();
          silenceObserver();
          cy.mount(<Refreshing />);
          cy.contains('Looking through 60 of 450 files…').should('be.visible');
          cy.then(() => {
            which.b = true;
          });
          heldRequest(hold);
          cy.contains('button', 'The job ends').click();
          aborted('/strip');
          cy.contains('447 skipped files hidden').should('be.visible');
          cy.get(TILES).should('have.length', 4);
          cy.get('a[href="#file-411"]').should('exist');
        });

        it('drops an answer that still arrives for the old data: the abort did not stop it, the generation check does', () => {
          const hold: { run?: () => void } = {};
          const which = { b: false };
          serveBoth(hold, which);
          // A fetch that ignores the abort, so the old request stays in flight and its answer comes after the new data: the
          // strip sends nothing while it is (one request at a time), then must not apply that answer to the new data.
          cy.window().then((win) => {
            const real = win.fetch.bind(win);
            win.fetch = (input, init) => real(input, { ...init, signal: undefined });
          });
          silenceObserver();
          cy.mount(<Refreshing />);
          cy.contains('Looking through 60 of 450 files…').should('be.visible');
          cy.then(() => {
            which.b = true;
          });
          heldRequest(hold);
          cy.contains('button', 'The job ends').click();
          releaseHeld(hold);
          cy.contains('447 skipped files hidden').should('be.visible');
          // Job A's imported files never joined job B's.
          cy.get('a[href="#file-101"]').should('not.exist');
          cy.get('a[href="#file-411"]').should('exist');
          cy.get(TILES).should('have.length', 4);
        });
      });
    });

    describe('the Files list (its own page size)', () => {
      const PER_PAGE = 5;
      /** Counts for a list of `total` rows. */
      const counts = (total: number) => ({ ...COUNTS, all: total });

      /**
       * The list's pages of `rows`, `PER_PAGE` to a page, answered by the `page` asked for; the first request for page 2 waits for
       * `hold.run`. Chosen by what is asked for, not by its place in the order: a request of the test before, listed late by the proxy,
       * must not take the place of the one that is held.
       */
      function serveList(rows: JobFileItem[], hold?: { run?: () => void }): void {
        cy.intercept(FILES, (req) => {
          const n = Number(req.query.page ?? 1);
          const answer = (): void =>
            req.reply({ items: rows.slice((n - 1) * PER_PAGE, n * PER_PAGE), total: rows.length, counts: counts(rows.length), page: n, per_page: PER_PAGE });
          if (hold === undefined || hold.run !== undefined || n !== 2 || req.query.status !== undefined) {
            answer();
            return;
          }
          return new Promise<void>((resolve) => {
            hold.run = () => {
              answer();
              resolve();
            };
          });
        }).as('files');
      }

      function ListOnly({ rows }: Readonly<{ rows: JobFileItem[] }>): ReactElement {
        return (
          <HideSkippedProvider>
            <HideSkippedHeader skipped={rows.filter((f) => f.status === 'skipped').length}>
              <h1>Job #1</h1>
            </HideSkippedHeader>
            <FilesTab jobId={1} counts={counts(rows.length)} exporters={[]} />
          </HideSkippedProvider>
        );
      }

      // 15 rows, three pages of five: pages one and two are all skipped, page three holds four imported and one skipped.
      const rows15 = except(15, range(11, 14));

      it('asks for the next pages itself until rows show: the four appear after exactly three requests, in order, no click', () => {
        serveList(rows15);
        cy.mount(<ListOnly rows={rows15} />);
        cy.get(ROWS).should('have.length', 4);
        pagesAre([null, '2', '3']);
        cy.contains('Showing 1–15 of 15, 11 skipped hidden').should('be.visible');
        cy.contains('button', 'Next').should('be.disabled');
        cy.contains('11 skipped files hidden').should('be.visible');
        sentCountIs(FILES_PATH, '@files.all', 3); // the end of the list is shown: nothing more was sent
      });

      it('says how far it has looked while it does', () => {
        const hold: { run?: () => void } = {};
        serveList(rows15, hold);
        cy.mount(<ListOnly rows={rows15} />);
        cy.contains('Looking through 5 of 15 files…').should('be.visible');
        cy.get(ROWS).should('not.exist');
        releaseHeld(hold);
        cy.contains('Looking through').should('not.exist');
        cy.get(ROWS).should('have.length', 4);
      });

      it('stops at a screenful: a full page of rows that show leaves the rest to "Next", which goes on from the last page looked at', () => {
        // Four pages: skipped, skipped, five imported (a screenful), skipped.
        const rows20 = except(20, range(11, 15));
        serveList(rows20);
        cy.mount(<ListOnly rows={rows20} />);
        cy.get(ROWS).should('have.length', 5);
        pagesAre([null, '2', '3']);
        cy.contains('Showing 1–15 of 20, 10 skipped hidden').should('be.visible');
        cy.contains('button', 'Next').click();
        cy.contains('No files to show: every file listed here was skipped.').should('be.visible');
        pagesAre([null, '2', '3', '4']);
        cy.contains('Showing 16–20 of 20, 5 skipped hidden').should('be.visible');
        sentCountIs(FILES_PATH, '@files.all', 4);
      });

      it('stops when the box is unchecked mid-way: the request in flight is aborted and the rows loaded stay', () => {
        const hold: { run?: () => void } = {};
        serveList(rows15, hold);
        watchFetch();
        cy.mount(<ListOnly rows={rows15} />);
        cy.contains('Looking through 5 of 15 files…').should('be.visible');
        heldRequest(hold);
        cy.get(BOX).uncheck();
        aborted('page=2');
        cy.get(ROWS).should('have.length', 5);
        releaseHeld(hold);
        cy.get(ROWS).should('have.length', 5);
        pagesAre([null, '2']);
      });

      it('stops when the page is left: the request is aborted and the console stays quiet', () => {
        const hold: { run?: () => void } = {};
        function Leavable(): ReactElement {
          const [gone, setGone] = useState(false);
          return (
            <>
              <button onClick={() => setGone(true)}>Leave the page</button>
              {!gone && <ListOnly rows={rows15} />}
            </>
          );
        }
        serveList(rows15, hold);
        watchFetch();
        cy.mount(<Leavable />);
        cy.contains('Looking through 5 of 15 files…').should('be.visible');
        heldRequest(hold);
        cy.contains('button', 'Leave the page').click();
        aborted('page=2');
        releaseHeld(hold);
        cy.get('h2').should('not.exist');
        consoleIsQuiet();
      });

      it('stops on a failed page, says so with "Try again", and goes on looking from there', () => {
        let failed = false;
        cy.intercept(FILES, (req) => {
          const n = Number(req.query.page ?? 1);
          if (n === 2 && !failed) {
            failed = true;
            req.reply({ statusCode: 502, body: { error: 'Import service restarting' } });
            return;
          }
          req.reply({ items: rows15.slice((n - 1) * PER_PAGE, n * PER_PAGE), total: 15, counts: counts(15), page: n, per_page: PER_PAGE });
        }).as('files');
        cy.mount(<ListOnly rows={rows15} />);
        cy.get('[role=alert]').should('contain.text', 'Could not load more files: Import service restarting');
        pagesAre([null, '2']);
        cy.contains('Looking through').should('not.exist');
        cy.contains('button', 'Try again').click();
        cy.get(ROWS).should('have.length', 4);
        cy.get('[role=alert]').should('not.exist');
        pagesAre([null, '2', '2', '3']);
      });

      it('makes the one request it always made when no file is skipped', () => {
        const shown = except(3, [1, 2, 3]);
        serveList(shown);
        cy.mount(<ListOnly rows={shown} />);
        cy.get(ROWS).should('have.length', 3);
        sentCountIs(FILES_PATH, '@files.all', 1);
      });

      it('does not look on while the box is off', () => {
        cy.window().then((win) => win.localStorage.setItem(HIDE_SKIPPED_KEY, '0'));
        serveList(rows15);
        cy.mount(<ListOnly rows={rows15} />);
        cy.get(ROWS).should('have.length', 5);
        cy.contains('Showing 1–5 of 15').should('be.visible');
        sentCountIs(FILES_PATH, '@files.all', 1);
      });

      it('marks the requests it sends by itself automatic, and the list\'s own first request not', () => {
        serveList(rows15);
        cy.mount(<ListOnly rows={rows15} />);
        cy.get(ROWS).should('have.length', 4);
        cy.get('@files.all').then((calls) => {
          const headers = (calls as Array<{ request: { headers: Record<string, unknown> } }>).map((c) => c.request.headers[AUTOMATIC_HEADER]);
          expect(headers).to.deep.equal([undefined, '1', '1']);
        });
      });

      it('stops when a filter is chosen mid-way: the request in flight is aborted', () => {
        const hold: { run?: () => void } = {};
        serveList(rows15, hold);
        watchFetch();
        cy.mount(<ListOnly rows={rows15} />);
        cy.contains('Looking through 5 of 15 files…').should('be.visible');
        heldRequest(hold);
        cy.contains('button', 'Imported 4').click();
        aborted('page=2');
        releaseHeld(hold);
      });

      it('stops when Skipped is selected mid-way: the request in flight is aborted', () => {
        const hold: { run?: () => void } = {};
        serveList(rows15, hold);
        watchFetch();
        cy.mount(<ListOnly rows={rows15} />);
        cy.contains('Looking through 5 of 15 files…').should('be.visible');
        heldRequest(hold);
        cy.contains('button', 'Skipped 154').click();
        aborted('page=2');
        releaseHeld(hold);
        cy.then(() => expect(pageAsked(FILES_PATH, 'page')).not.to.include('3')); // a snapshot: a negative has nothing to wait for
      });

      it('sends nothing for the list still drawn while the answer to a filter loads: the chain asks no further page of it', () => {
        const held: Array<() => void> = [];
        cy.intercept(FILES, (req) => {
          const n = Number(req.query.page ?? 1);
          const answer = (): void =>
            req.reply({ items: rows15.slice((n - 1) * PER_PAGE, n * PER_PAGE), total: rows15.length, counts: counts(rows15.length), page: n, per_page: PER_PAGE });
          // The chain's page 2 and the filter's own request are held; anything else (the first page, a late request of the test before) is answered.
          if (!(req.query.status === undefined && n === 2) && req.query.status !== 'imported') {
            answer();
            return;
          }
          return new Promise<void>((resolve) => {
            held.push(() => {
              answer();
              resolve();
            });
          });
        }).as('files');
        cy.mount(<ListOnly rows={rows15} />);
        cy.contains('Looking through 5 of 15 files…').should('be.visible');
        cy.wrap(null).should(() => expect(held, 'page 2 of the chain has reached the route').to.have.length(1));
        cy.contains('button', 'Imported 4').click();
        cy.wrap(null).should(() => expect(held, 'the request of the filter has reached it').to.have.length(2));
        // Two frames on, the stale list (still under the old filter, with pages to look through) has asked for nothing.
        cy.window().then((win) => new Cypress.Promise<void>((resolve) => win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()))));
        sentCountIs(FILES_PATH, '@files.all', 3);
        cy.then(() => held.forEach((release) => release()));
      });

      it('stops when the page is changed mid-way: the request in flight is aborted', () => {
        // Four pages of five: Next is there from the first page's answer on, while the chain waits for the second.
        const rows20 = except(20, range(11, 15));
        const hold: { run?: () => void } = {};
        serveList(rows20, hold);
        watchFetch();
        cy.mount(<ListOnly rows={rows20} />);
        cy.contains('Looking through 5 of 20 files…').should('be.visible');
        heldRequest(hold);
        cy.contains('button', 'Next').click();
        aborted('page=2');
        releaseHeld(hold);
        cy.contains('Showing 6–15 of 20, 5 skipped hidden').should('be.visible');
      });

      it('shows a row once however many of the pages repeat it (an insert shifted a page)', () => {
        // Page one ends in the imported row 5, page two begins with it again, as after a row was inserted before it.
        const again = except(15, [5, 11, 12, 13, 14]);
        cy.intercept(FILES, (req) => {
          const n = Number(req.query.page ?? 1);
          const pages = [again.slice(0, 5), [again[4]!, ...again.slice(5, 9)], again.slice(9, 14)];
          req.reply({ items: pages[n - 1] ?? [], total: 15, counts: counts(15), page: n, per_page: PER_PAGE });
        }).as('files');
        watchFetch();
        cy.mount(<ListOnly rows={again} />);
        cy.get(ROWS).should('have.length', 5);
        cy.get('tr#file-5').should('have.length', 1);
        consoleIsQuiet();
      });

      it('Prev goes back to the page the person came from, not to one the run already showed', () => {
        // Four pages: skipped, skipped, five imported (a screenful), skipped. Next leaves the run of pages 1 to 3 for page 4.
        const rows20 = except(20, range(11, 15));
        serveList(rows20);
        cy.mount(<ListOnly rows={rows20} />);
        cy.contains('Showing 1–15 of 20, 10 skipped hidden').should('be.visible');
        cy.contains('button', 'Next').click();
        cy.contains('Showing 16–20 of 20, 5 skipped hidden').should('be.visible');
        cy.contains('button', 'Prev').click();
        cy.contains('Showing 1–15 of 20, 10 skipped hidden').should('be.visible');
        cy.get(ROWS).should('have.length', 5);
      });

      it('looks again from the page asked for when the box is checked again: what an earlier look loaded is dropped', () => {
        serveList(rows15);
        cy.mount(<ListOnly rows={rows15} />);
        cy.get(ROWS).should('have.length', 4);
        pagesAre([null, '2', '3']);
        cy.get(BOX).uncheck();
        cy.get(ROWS).should('have.length', 5);
        cy.get(BOX).check();
        cy.get(ROWS).should('have.length', 4);
        pagesAre([null, '2', '3', '2', '3']);
      });
    });

    describe('a file the person opens shows although it is skipped', () => {
      afterEach(() => {
        cy.window().then((win) => {
          win.location.hash = '';
        });
      });

      it('keeps the Skipped selection when a skipped tile is clicked in it: the row is there, in view, and nothing else changes', () => {
        serve(ALL);
        cy.mount(<JobView files={ALL} />);
        stripLoaded();
        cy.contains('button', 'Skipped 154').click();
        cy.get(ROWS).should('have.length', 154);
        cy.get('a[href="#file-100"]').click();
        cy.contains('button', 'Skipped 154').should('have.attr', 'aria-pressed', 'true');
        cy.get('#file-100').should('be.visible');
        cy.get(ROWS).should('have.length', 154);
        cy.get(TILES).should('have.length', 158);
        cy.get(BOX).should('not.be.checked').and('be.disabled');
        cy.contains('shown because you opened it').should('not.exist');
        cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', null);
      });

      it('shows the row a #file link names although the box is on, says so once, and hides the other skipped files', () => {
        cy.window().then((win) => {
          win.location.hash = '#file-100';
        });
        serve(ALL);
        cy.mount(<JobView files={ALL} />);
        cy.get('#file-100').should('be.visible');
        cy.get(ROWS).should('have.length', 5);
        cy.get(BOX).should('be.checked');
        cy.contains('1 skipped file shown because you opened it').should('be.visible');
        stripLoaded();
        cy.get(TILES).should('have.length', 5);
        cy.get('a[href="#file-100"]').should('exist');
        cy.contains('153 skipped files hidden').should('be.visible');
        cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', null);
      });

      /** Files 1 to 250 imported, the other 250 skipped, 200 to a page: page 1 is a screenful of rows that show, so nothing looks on, and row 300 is on page 2. */
      const BIG = filesOf(500, 250);
      /** The strip as `serve` has it; the list answers by page, and `around` names the page that holds a row. */
      function serveBig(): void {
        serve(BIG);
        cy.intercept(FILES, (req) => {
          const around = req.query.around === undefined ? undefined : Number(req.query.around);
          const n = around === undefined ? Number(req.query.page ?? 1) : Math.ceil(around / 200);
          req.reply({ items: BIG.slice((n - 1) * 200, n * 200), total: 500, counts: { ...COUNTS, all: 500, imported: 250, skipped: 250 }, page: n, per_page: 200 });
        }).as('files');
      }

      it('brings the page that holds a skipped file a tile names although the box is on and the page was not loaded: the row shows and the line says so', () => {
        serveBig();
        cy.mount(<JobView files={BIG} />);
        cy.get(ROWS).should('have.length', 200);
        cy.get('#file-300').should('not.exist');
        cy.window().then((win) => {
          win.dispatchEvent(new win.CustomEvent('aim:show-file', { detail: { rowid: 300, skipped: true } }));
        });
        cy.get('#file-300').should('be.visible');
        cy.get(ROWS).should('have.length', 51); // page 2's 50 imported rows and the one opened
        cy.contains('1 skipped file shown because you opened it').should('be.visible');
        cy.get(BOX).should('be.checked');
      });

      it('does the same for a #file link the tab mounts with: its first request asks for the page that holds the row, so the row shows and the line says so', () => {
        cy.window().then((win) => {
          win.location.hash = '#file-300';
        });
        serveBig();
        cy.mount(<JobView files={BIG} />);
        cy.get('#file-300').should('be.visible');
        cy.contains('1 skipped file shown because you opened it').should('be.visible');
        cy.get('@files.all').then((calls) => {
          const first = (calls as Array<{ request: { url: string } }>)[0]!;
          expect(new URL(first.request.url).searchParams.get('around')).to.equal('300');
        });
      });

      it('a #file link typed while Skipped is selected keeps the selection for a skipped file the list holds, and clears it for one it does not', () => {
        serve(ALL);
        cy.mount(<JobView files={ALL} />);
        cy.contains('button', 'Skipped 154').click();
        cy.get(ROWS).should('have.length', 154);
        cy.window().then((win) => {
          win.location.hash = '#file-100';
        });
        cy.get('#file-100').should('be.visible');
        cy.contains('button', 'Skipped 154').should('have.attr', 'aria-pressed', 'true');
        cy.window().then((win) => {
          win.location.hash = '#file-2';
        });
        cy.contains('button', 'All 158').should('have.attr', 'aria-pressed', 'true');
        cy.get('#file-2').should('be.visible');
      });

      it('moves to the next file opened: the one before is hidden again', () => {
        cy.window().then((win) => {
          win.location.hash = '#file-100';
        });
        serve(ALL);
        cy.mount(<JobView files={ALL} />);
        cy.get('#file-100').should('be.visible');
        cy.window().then((win) => {
          win.location.hash = '#file-101';
        });
        cy.get('#file-101').should('be.visible');
        cy.get('#file-100').should('not.exist');
        cy.get(ROWS).should('have.length', 5);
      });

      it('ends when the filter is changed, and stays ended', () => {
        cy.window().then((win) => {
          win.location.hash = '#file-100';
        });
        serve(ALL);
        cy.mount(<JobView files={ALL} />);
        cy.get('#file-100').should('be.visible');
        cy.contains('button', 'Imported 4').click();
        cy.get('#file-100').should('not.exist');
        cy.contains('shown because you opened it').should('not.exist');
        cy.contains('button', 'All 158').click();
        cy.get(ROWS).should('have.length', 4);
        cy.get('#file-100').should('not.exist');
      });

      for (const scheme of ['light', 'dark'] as const) {
        it(`passes axe with the file opened shown and said, ${scheme}`, () => {
          cy.emulateColorScheme(scheme);
          cy.window().then((win) => {
            win.location.hash = '#file-100';
          });
          serve(ALL);
          cy.mount(<JobView files={ALL} />);
          cy.contains('1 skipped file shown because you opened it').should('be.visible');
          cy.checkA11y();
        });
      }
    });

    describe('the status region: one polite message, not one per request', () => {
      const STATUS = '[data-hide-skipped-status]';
      // 700 files: the page's 60, then by the chain 200, 200, 200 and 40. The four imported ones are in the last page.
      const many = except(700, range(691, 694));

      it('is a polite live region from the start, empty until there is something to say', () => {
        serve(except(3, [1, 2, 3]));
        cy.mount(<JobView files={except(3, [1, 2, 3])} />);
        cy.get(STATUS).should('have.attr', 'role', 'status').and('have.attr', 'aria-live', 'polite').and('have.attr', 'aria-atomic', 'true');
        cy.get(STATUS).should('have.text', '');
      });

      it('says that it is looking when it starts and what it found when it is done, and nothing in between, over four pages', () => {
        const seen: string[] = [];
        const hold: { run?: () => void } = {};
        let calls = 0;
        serve(many);
        cy.intercept(STRIP, (req) => {
          calls += 1;
          const after = Number(new URL(req.url).searchParams.get('after'));
          const limit = Number(new URL(req.url).searchParams.get('limit'));
          const reply = (): void => req.reply({ items: stripOf(many).filter((f) => f.rowid > after).slice(0, limit), total: 700 });
          if (calls > 1) {
            reply();
            return;
          }
          return new Promise<void>((resolve) => {
            hold.run = () => {
              reply();
              resolve();
            };
          });
        }).as('strip');
        silenceObserver();
        cy.mount(<JobView files={many} />);
        cy.get(STATUS).should('have.text', 'Looking for files that show…');
        cy.get(STATUS).then(($region) => {
          const region = $region[0]!;
          new MutationObserver(() => seen.push(region.textContent ?? '')).observe(region, { childList: true, characterData: true, subtree: true });
        });
        releaseHeld(hold);
        cy.get(STATUS).should('have.text', '696 skipped files hidden.');
        cy.get('@strip.all').its('length').should('equal', 4);
        // Four pages came in; the region's text changed once, to the end message: no per-page announcement.
        cy.then(() => expect(seen).to.deep.equal(['696 skipped files hidden.']));
        // The lines under the box carry the progress for the eye and describe the box; they are not announced.
        cy.get('p[aria-hidden=true]').should('contain.text', '696 skipped files hidden');
      });

      it('says that nothing shows when every file is skipped', () => {
        const everySkipped = filesOf(3, 0);
        serve(everySkipped);
        cy.mount(<JobView files={everySkipped} />);
        cy.get(STATUS).should('contain.text', '3 skipped files hidden').and('contain.text', 'No thumbnails to show: every file was skipped.');
        cy.get(STATUS).should('contain.text', 'No files to show: every file listed here was skipped.');
      });

      it('says why the box is off while Skipped is selected', () => {
        serve(ALL);
        cy.mount(<JobView files={ALL} />);
        stripLoaded();
        cy.contains('button', 'Skipped 154').click();
        cy.get(STATUS).should('have.text', 'Skipped files show while Skipped is selected in Files.');
      });
    });
  });

  describe('the Files tree', () => {
    const sk = (name: string, count: number, skipped: number, children?: TreeNode[]): TreeNode => ({
      name,
      count,
      skipped,
      ...(children === undefined ? {} : { children }),
    });
    /** A: every file skipped. B: mixed. C: mixed, with a folder of nothing but skipped files inside. D: nothing skipped. */
    const FULL: TreeNode = { name: '/', count: 13, skipped: 8, children: [sk('A', 3, 3), sk('B', 4, 2), sk('C', 4, 3, [sk('inner', 3, 3)]), sk('D', 2, 0)] };
    /** The same job under the Skipped filter: every file the tree holds is skipped. */
    const SKIPPED_ONLY: TreeNode = { name: '/', count: 8, skipped: 8, children: [sk('A', 3, 3), sk('B', 2, 2), sk('C', 3, 3, [sk('inner', 3, 3)])] };
    /** The same job under the Imported filter: nothing skipped. */
    const IMPORTED_ONLY: TreeNode = { name: '/', count: 5, skipped: 0, children: [sk('B', 2, 0), sk('C', 1, 0), sk('D', 2, 0)] };
    /** A job in which every folder holds only skipped files. */
    const EVERY_SKIPPED: TreeNode = { name: '/', count: 6, skipped: 6, children: [sk('A', 3, 3), sk('C', 3, 3, [sk('inner', 3, 3)])] };

    const TREE_COUNTS = { ...COUNTS, all: 13, imported: 5, skipped: 8 };
    const TREE_ITEMS = '[data-files-tree] li';
    const STATUS = '[data-hide-skipped-status]';
    /** The folder's own line: its name and its count, whatever is inside it. */
    const folder = (name: string) => cy.contains(TREE_ITEMS, new RegExp(`^${name}/`));

    interface Trees {
      all: TreeNode;
      skipped?: TreeNode;
      imported?: TreeNode;
    }
    const BY_STATE: Trees = { all: FULL, skipped: SKIPPED_ONLY, imported: IMPORTED_ONLY };
    const treeFor = (trees: Trees, status: string | undefined): TreeNode => {
      if (status === 'skipped') return trees.skipped ?? trees.all;
      if (status === 'imported') return trees.imported ?? trees.all;
      return trees.all;
    };

    /** The tree answers by the state asked for, the list is two rows, and each file of `files` answers by its rowid. */
    function serveTree(trees: Trees = BY_STATE, files: Record<number, JobFileItem> = {}): void {
      cy.intercept(FILES, (req) => {
        if (req.query.view === 'tree') {
          req.reply({ tree: treeFor(trees, req.query.status as string | undefined), counts: TREE_COUNTS });
          return;
        }
        req.reply({ items: filesOf(2, 2), total: 2, counts: TREE_COUNTS, page: 1, per_page: 200 });
      }).as('files');
      for (const [rowid, item] of Object.entries(files)) {
        cy.intercept({ method: 'GET', pathname: `/api/jobs/1/files/${rowid}` }, item).as(`file${rowid}`);
      }
    }
    /** The tree requests the page has sent (its own `fetch`, see `pageFetch`: the proxy's list is a moment late and was once listed twice). */
    const treeRequests = () => cy.then(() => sentTo(FILES_PATH).filter((u) => u.searchParams.get('view') === 'tree'));
    /** The page has sent exactly `count` files requests, the list and the tree together. */
    const filesSent = (count: number) => cy.then(() => expect(sentTo(FILES_PATH).map((u) => u.search || '(none)'), 'what the page sent').to.have.length(count));
    const linkTo = (rowid: number): void => {
      cy.window().then((win) => {
        win.location.hash = `#file-${rowid}`;
      });
    };

    function TreeView(): ReactElement {
      return (
        <HideSkippedProvider>
          <HideSkippedHeader skipped={8}>
            <h1>Job #1</h1>
          </HideSkippedHeader>
          <FilesTab jobId={1} counts={TREE_COUNTS} exporters={[]} />
        </HideSkippedProvider>
      );
    }
    const showTree = (): void => {
      cy.get(ROWS).should('have.length', 2);
      cy.contains('button', /^Tree$/).click();
      cy.get('[data-files-tree]').should('be.visible');
    };
    /** A skipped file of the job (rowid 100) in the folder A, which holds only skipped files. */
    const inA: JobFileItem = { ...filesOf(3, 0)[2]!, id: 100, relpath: 'A/DSC00100.JPG' };
    const withFile = (o: Partial<JobFileItem>): JobFileItem => ({ ...inA, ...o });

    afterEach(() => {
      cy.window().then((win) => {
        win.location.hash = '';
      });
    });

    describe('with the box on (the default)', () => {
      beforeEach(() => {
        serveTree();
        cy.mount(<TreeView />);
        showTree();
      });

      it('leaves out a folder whose files are all skipped', () => {
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
      });

      it('keeps a folder with some skipped files, with how many show of how many and how many are hidden', () => {
        cy.contains(TREE_ITEMS, /^B\//).should('contain.text', '2 of 4, 2 skipped hidden');
      });

      it('leaves out a folder of only skipped files inside a folder that shows, which says how many it hides', () => {
        folder('C').should('contain.text', '1 of 4, 3 skipped hidden');
        cy.contains(TREE_ITEMS, /^inner\//).should('not.exist');
      });

      it('shows a folder with nothing skipped as before: its count, nothing about skipped', () => {
        cy.contains(TREE_ITEMS, /^D\//).invoke('text').should('equal', 'D/ 2');
      });

      it('shows the folders that remain in the server\'s order', () => {
        cy.get('[data-files-tree] > li').should(($li) => expect([...$li].map((li) => li.textContent?.[0])).to.deep.equal(['B', 'C', 'D']));
      });

      it('asked for the tree once and asks for nothing more to do it', () => {
        treeRequests().should('have.length', 1);
        filesSent(2); // the list, then the tree
      });

      it('no longer says the box does not apply to the tree', () => {
        cy.contains('not the tree').should('not.exist');
        cy.contains('Hide skipped applies to').should('not.exist');
      });

      it('is a plain nested list: only the folders that show are in it, and it says nothing of its size that could be stale', () => {
        cy.get(TREE_ITEMS).should('have.length', 3);
        cy.get('[data-files-tree] [role], [data-files-tree] [aria-level], [data-files-tree] [aria-setsize]').should('not.exist');
      });
    });

    describe('with the box off', () => {
      it('shows every folder and its plain count again without asking the server, and hides again when checked', () => {
        serveTree();
        cy.mount(<TreeView />);
        showTree();
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
        cy.get(BOX).uncheck();
        folder('A').invoke('text').should('equal', 'A/ 3');
        folder('B').invoke('text').should('equal', 'B/ 4');
        folder('C').should('contain.text', 'C/ 4').and('contain.text', 'inner/ 3');
        folder('D').invoke('text').should('equal', 'D/ 2');
        treeRequests().should('have.length', 1);
        cy.get(BOX).check();
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
        folder('B').should('contain.text', '2 of 4, 2 skipped hidden');
        treeRequests().should('have.length', 1);
      });

      it('stored off from an earlier visit: the same tree as before the feature and not a request more', () => {
        cy.window().then((win) => win.localStorage.setItem(HIDE_SKIPPED_KEY, '0'));
        serveTree({ all: FULL }, { 100: inA });
        linkTo(100);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.contains('button', /^Tree$/).click();
        cy.get(TREE_ITEMS).should('have.length', 5);
        cy.get('[data-files-tree]').invoke('text').should('equal', 'A/ 3B/ 4C/ 4inner/ 3D/ 2');
        cy.contains('hidden').should('not.exist');
        filesSent(2);
        cy.get('@file100.all').should('have.length', 0);
      });

      it('an older server\'s tree (no skipped numbers) shows whole', () => {
        const older: TreeNode = { name: '/', count: 15, children: [{ name: 'DCIM', count: 15 }] };
        serveTree({ all: older });
        cy.mount(<TreeView />);
        showTree();
        folder('DCIM').invoke('text').should('equal', 'DCIM/ 15');
        cy.contains('not the tree').should('not.exist');
      });
    });

    describe('Skipped selected in Files', () => {
      it('implies the box off for the tree as for the list: every folder of skipped files shows, the box reads off and the stored choice is untouched', () => {
        serveTree();
        cy.mount(<TreeView />);
        showTree();
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
        cy.contains('button', 'Skipped 8').click();
        folder('A').invoke('text').should('equal', 'A/ 3');
        folder('B').invoke('text').should('equal', 'B/ 2');
        folder('C').should('contain.text', 'inner/ 3');
        cy.get(BOX).should('not.be.checked').and('be.disabled');
        cy.contains('hidden').should('not.exist');
        cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', null);
        cy.contains('button', 'All 13').click();
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
        cy.get(BOX).should('be.checked');
      });

      it('another state selected hides nothing, as nothing skipped is in it', () => {
        serveTree();
        cy.mount(<TreeView />);
        showTree();
        cy.contains('button', 'Imported 5').click();
        folder('B').invoke('text').should('equal', 'B/ 2');
        cy.get(TREE_ITEMS).should('have.length', 3);
      });
    });

    describe('when every folder holds only skipped files', () => {
      beforeEach(() => {
        serveTree({ all: EVERY_SKIPPED });
        cy.mount(<TreeView />);
        showTree();
      });

      it('says that nothing shows instead of an empty box, and the status region says it too', () => {
        cy.get('[data-files-tree]').should('be.visible').and('have.text', 'No folders to show: every file in them was skipped.');
        cy.get(STATUS).should('contain.text', 'No folders to show: every file in them was skipped.');
        cy.get(STATUS).should('not.contain.text', 'No files to show');
        cy.get(TREE_ITEMS).should('not.exist');
      });

      it('says plainly "No folders" for a job with no folder at all, which is not a case of hiding', () => {
        serveTree({ all: { name: '/', count: 2, skipped: 2 } });
        cy.contains('button', /^List$/).click();
        cy.contains('button', /^Tree$/).click();
        cy.get('[data-files-tree]').should('have.text', 'No folders');
        cy.get(STATUS).should('not.contain.text', 'No folders to show');
      });

      it('shows the folders again with the box off, and the note goes', () => {
        cy.get(BOX).uncheck();
        folder('A').should('be.visible');
        cy.contains('No folders to show').should('not.exist');
        cy.get(STATUS).should('not.contain.text', 'No folders to show');
      });

      for (const scheme of ['light', 'dark'] as const) {
        it(`passes axe, ${scheme}`, () => {
          cy.emulateColorScheme(scheme);
          cy.contains('No folders to show').should('be.visible');
          cy.checkA11y();
        });
      }
    });

    describe('a file the person opened', () => {
      it('shows the folder it is in although the folder holds only skipped files, counting that file as shown', () => {
        serveTree({ all: FULL }, { 100: inA });
        linkTo(100);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.contains('button', /^Tree$/).click();
        folder('A').should('contain.text', '1 of 3, 2 skipped hidden');
        cy.contains(TREE_ITEMS, /^B\//).should('exist');
        cy.get('@file100.all').should('have.length', 1);
        cy.get(STATUS).should('contain.text', '1 skipped file shown because you opened it');
        cy.get(BOX).should('be.checked');
        cy.window().invoke('localStorage.getItem', HIDE_SKIPPED_KEY).should('equal', null);
      });

      it('expands to a file deep in a folder: every folder on the way shows, the other folders of skipped files stay hidden', () => {
        serveTree({ all: FULL }, { 101: withFile({ id: 101, relpath: 'C/inner/DSC00101.JPG' }) });
        linkTo(101);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.contains('button', /^Tree$/).click();
        folder('C').should('contain.text', '2 of 4, 2 skipped hidden').and('contain.text', 'inner/');
        cy.contains(TREE_ITEMS, /^inner\//).should('contain.text', '1 of 3, 2 skipped hidden');
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
      });

      it('moves with the next file opened: the first folder hides again and the second shows', () => {
        serveTree({ all: FULL }, { 100: inA, 101: withFile({ id: 101, relpath: 'C/inner/DSC00101.JPG' }) });
        linkTo(100);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.contains('button', /^Tree$/).click();
        folder('A').should('contain.text', '1 of 3, 2 skipped hidden');
        linkTo(101); // a link to a file brings the list, as it always did
        cy.contains('button', /^List$/).should('have.attr', 'aria-pressed', 'true');
        cy.contains('button', /^Tree$/).click();
        cy.contains(TREE_ITEMS, /^inner\//).should('exist');
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
      });

      it('is no exception when the file opened is not skipped: nothing extra shows and nothing is said', () => {
        serveTree({ all: FULL }, { 100: withFile({ status: 'imported', reason: null }) });
        linkTo(100);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.contains('button', /^Tree$/).click();
        cy.get('[data-files-tree]').should('be.visible');
        cy.get('@file100.all').should('have.length', 1);
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
        cy.contains('shown because you opened it').should('not.exist');
      });

      it('is no exception for a skipped file at the top (no folder to show it in): nothing is said that the tree does not show', () => {
        serveTree({ all: FULL }, { 100: withFile({ relpath: 'DSC00100.JPG' }) });
        linkTo(100);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.contains('button', /^Tree$/).click();
        cy.get('[data-files-tree]').should('be.visible');
        cy.get('@file100.all').should('have.length', 1);
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
        cy.get(STATUS).should('not.contain.text', 'shown because you opened it');
      });

      it('ends when the filter changes, and stays ended', () => {
        serveTree(BY_STATE, { 100: inA });
        linkTo(100);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.contains('button', /^Tree$/).click();
        folder('A').should('exist');
        cy.contains('button', 'Imported 5').click();
        cy.contains('button', 'All 13').click();
        folder('B').should('exist');
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
        cy.get(STATUS).should('not.contain.text', 'shown because you opened it');
      });

      it('asks for the file once, and not while the list shows or the box is off', () => {
        serveTree({ all: FULL }, { 100: inA });
        linkTo(100);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.get('@file100.all').should('have.length', 0);
        cy.contains('button', /^Tree$/).click();
        folder('A').should('exist');
        cy.get(BOX).uncheck();
        cy.contains('button', /^List$/).click();
        cy.contains('button', /^Tree$/).click();
        folder('A').should('contain.text', 'A/ 3');
        cy.get('@file100.all').should('have.length', 1);
      });

      it('marks its request for the file automatic (D60): the person asked for the tree, not for this lookup', () => {
        serveTree({ all: FULL }, { 100: inA });
        linkTo(100);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.contains('button', /^Tree$/).click();
        cy.wait('@file100').its('request.headers').should('have.property', AUTOMATIC_HEADER, '1');
      });

      it('aborts the request for the file when the tree stops needing it before it answers, and drops a late answer', () => {
        serveTree({ all: FULL });
        const hold: { run?: () => void } = {};
        cy.intercept({ method: 'GET', pathname: '/api/jobs/1/files/100' }, (req) => {
          return new Promise<void>((resolve) => {
            hold.run = () => {
              req.reply(inA);
              resolve();
            };
          });
        }).as('file100');
        linkTo(100);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.contains('button', /^Tree$/).click();
        cy.wrap(null).should(() => expect(hold.run).to.be.a('function')); // the request has reached the route
        cy.get(BOX).uncheck();
        cy.get('@fetch').should((spy) => {
          const call = (spy as unknown as sinon.SinonSpy).getCalls().find((c) => String(c.args[0]).endsWith('/files/100'));
          expect((call?.args[1] as RequestInit | undefined)?.signal?.aborted).to.equal(true);
        });
        cy.then(() => hold.run?.());
        folder('A').invoke('text').should('equal', 'A/ 3');
      });

      it('shows no exception, and says nothing, when the file cannot be read (it asked and was refused)', () => {
        serveTree({ all: FULL });
        cy.intercept({ method: 'GET', pathname: '/api/jobs/1/files/100' }, { statusCode: 404, body: { error: 'File not found' } }).as('gone');
        linkTo(100);
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.contains('button', /^Tree$/).click();
        cy.get('[data-files-tree]').should('be.visible');
        cy.wait('@gone');
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
        cy.get(STATUS).should('not.contain.text', 'shown because you opened it');
        cy.get('[role=alert]').should('not.exist');
      });

      for (const scheme of ['light', 'dark'] as const) {
        it(`passes axe with the folder of the file opened shown and said, ${scheme}`, () => {
          cy.emulateColorScheme(scheme);
          serveTree({ all: FULL }, { 100: inA });
          linkTo(100);
          cy.mount(<TreeView />);
          cy.get(ROWS).should('have.length', 2);
          cy.contains('button', /^Tree$/).click();
          cy.contains('1 skipped file shown because you opened it').should('be.visible');
          cy.checkA11y();
        });
      }
    });

    describe('keyboard and screen reader', () => {
      it('leaves the focus on the box when it is toggled with the keys, and no node of the tree can hold the focus to lose', () => {
        serveTree();
        cy.mount(<TreeView />);
        showTree();
        cy.get('[data-files-tree]').find('a, button, input, select, [tabindex]').should('not.exist');
        cy.get(BOX).focus();
        cy.pressKey('Space');
        folder('A').should('be.visible');
        cy.focused().should('have.attr', 'type', 'checkbox');
        cy.pressKey('Space');
        cy.contains(TREE_ITEMS, /^A\//).should('not.exist');
        cy.focused().should('have.attr', 'type', 'checkbox');
      });

      it('speaks only at the start and the end of a search: the tree adds nothing to the one status region', () => {
        serveTree();
        cy.mount(<TreeView />);
        cy.get(ROWS).should('have.length', 2);
        cy.get(STATUS).should('have.text', '8 skipped files hidden.');
        cy.get(STATUS).then(($region) => {
          const seen: string[] = [];
          new MutationObserver(() => seen.push($region.text())).observe($region[0]!, { childList: true, characterData: true, subtree: true });
          cy.contains('button', /^Tree$/).click();
          folder('B').should('exist');
          cy.contains('button', /^List$/).click();
          cy.get(ROWS).should('have.length', 2);
          cy.then(() => expect(seen).to.deep.equal([]));
        });
        cy.get('[role=status]').should('have.length', 1);
      });

      for (const scheme of ['light', 'dark'] as const) {
        it(`passes axe with the tree filtered, ${scheme}`, () => {
          cy.emulateColorScheme(scheme);
          serveTree();
          cy.mount(<TreeView />);
          showTree();
          folder('B').should('contain.text', '2 of 4, 2 skipped hidden');
          cy.checkA11y();
        });
      }
    });
  });

  describe('layout', () => {
    const LONG = 'Started 2026-10-27 18:42 · finished 2026-10-27 18:46 · captured 2026-10-01 to 2026-10-26 · a note that runs on and on';

    function Heading(): ReactElement {
      return (
        <HideSkippedProvider>
          <HideSkippedHeader skipped={154}>
            <h1>Job #1 SONY ZV-E10 success</h1>
            <p>{LONG}</p>
          </HideSkippedHeader>
        </HideSkippedProvider>
      );
    }

    it('sits at the top right, on the heading row, on a wide screen', () => {
      cy.viewport(1280, 800);
      cy.mount(<Heading />);
      cy.get('h1').then(($h1) => {
        cy.contains('label', 'Hide skipped').then(($label) => {
          const label = $label[0]!.getBoundingClientRect();
          const heading = $h1[0]!.getBoundingClientRect();
          const width = $h1[0]!.ownerDocument.documentElement.clientWidth;
          expect(Math.abs(label.top - heading.top)).to.be.lessThan(20);
          expect(label.right).to.be.greaterThan(width * 0.6);
          expect(label.left).to.be.greaterThan(heading.right);
        });
      });
    });

    it('wraps under the heading on a 375 px screen, with no sideways scrolling', () => {
      cy.viewport(375, 800);
      cy.mount(<Heading />);
      cy.contains('154 skipped files hidden').should('be.visible');
      cy.get('p').then(($p) => {
        cy.contains('label', 'Hide skipped').then(($label) => {
          const doc = $p[0]!.ownerDocument.documentElement;
          expect($label[0]!.getBoundingClientRect().top).to.be.at.least($p[0]!.getBoundingClientRect().bottom - 1);
          expect(doc.scrollWidth).to.be.at.most(doc.clientWidth);
        });
      });
    });
  });

  describe('accessibility', () => {
    for (const scheme of ['light', 'dark'] as const) {
      for (const state of STATES) {
        it(`passes axe with ${state.name}, ${scheme}`, () => {
          cy.emulateColorScheme(scheme);
          serve(ALL);
          cy.mount(<JobView files={ALL} />);
          state.set();
          state.settled();
          cy.get(BOX).should('be.visible');
          cy.checkA11y();
        });
      }

      it(`passes axe with every file skipped and hidden, ${scheme}`, () => {
        const everySkipped = filesOf(3, 0);
        cy.emulateColorScheme(scheme);
        serve(everySkipped);
        cy.mount(<JobView files={everySkipped} />);
        cy.contains('No files to show').should('be.visible');
        cy.checkA11y();
      });
    }
  });
});
