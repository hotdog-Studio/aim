import { useState } from 'react';
import type { ReactElement } from 'react';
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
    req.reply({ items: listed, total: listed.length, counts: COUNTS, page: 1, per_page: 200 });
  });
  const strip = stripOf(files);
  cy.intercept(STRIP, (req) => {
    const after = Number(new URL(req.url).searchParams.get('after'));
    const limit = Number(new URL(req.url).searchParams.get('limit'));
    req.reply({ items: strip.filter((f) => f.rowid > after).slice(0, limit), total: strip.length });
  }).as('strip');
}

/**
 * The strip of the 158-file job has loaded its two further pages by itself (its end was in view while only 4 tiles
 * showed). The answers are waited for, then the end marker, which goes with the last page: the marker alone could be
 * missing for a moment before the first render.
 */
function stripLoaded(): void {
  cy.wait('@strip');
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

describe('Hide skipped on the job page', () => {
  beforeEach(() => {
    cy.window().then((win) => win.localStorage.removeItem(HIDE_SKIPPED_KEY));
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

    /** `name` in the query of each of the requests `calls` holds, in the order sent. */
    const asked = (calls: unknown, name: string): Array<string | null> =>
      (calls as Array<{ request: { url: string } }>).map((c) => new URL(c.request.url).searchParams.get(name));
    /** The `after` of each strip request made so far, in the order sent. */
    const afters = () =>
      cy.get('@strip.all').then((calls) => asked(calls, 'after'));
    /** The `page` of each files request made so far (null for the first, which sends none). */
    const pagesAsked = () =>
      cy.get('@files.all').then((calls) => asked(calls, 'page'));

    /** Spies on `fetch`, which carries the signal the page aborts a request with, and on the console's errors. */
    function watchFetch(): void {
      cy.window().then((win) => {
        cy.spy(win, 'fetch').as('fetch');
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

    describe('the thumbnail strip (60 a page)', () => {
      // 150 files, three pages: the first (the page's own) and the second are all skipped; the third holds four imported.
      const files = except(150, range(127, 130));

      /** A strip route that answers the first request only when `release` is called and the rest at once. */
      function holdFirstStrip(release: { run?: () => void }): void {
        let calls = 0;
        cy.intercept(STRIP, (req) => {
          calls += 1;
          const after = Number(new URL(req.url).searchParams.get('after'));
          const answer = (): void => req.reply({ items: stripOf(files).slice(after, after + 60), total: 150 });
          if (calls > 1) {
            answer();
            return;
          }
          return new Promise<void>((resolve) => {
            release.run = () => {
              answer();
              resolve();
            };
          });
        }).as('strip');
      }

      it('asks for the next pages itself until files show, no click: the four appear after exactly two requests, in order', () => {
        serve(files);
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.get(TILES).should('have.length', 4);
        afters().should('deep.equal', ['60', '120']);
        cy.get('[data-strip-end]').should('not.exist');
        cy.contains('146 skipped files hidden').should('be.visible');
      });

      it('says how far it has looked while it does, and the count line takes over when it is done', () => {
        const hold: { run?: () => void } = {};
        serve(files);
        holdFirstStrip(hold);
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.contains('Looking through 60 of 150 files…').should('be.visible');
        cy.contains('skipped files hidden').should('not.exist');
        cy.then(() => hold.run?.());
        cy.contains('146 skipped files hidden').should('be.visible');
        cy.contains('Looking through').should('not.exist');
      });

      it('stops when the box is unchecked mid-way: the request in flight is aborted and no other is sent', () => {
        const hold: { run?: () => void } = {};
        serve(files);
        holdFirstStrip(hold);
        watchFetch();
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.contains('Looking through 60 of 150 files…').should('be.visible');
        cy.get(BOX).uncheck();
        aborted('/strip');
        cy.get(TILES).should('have.length', 60);
        cy.then(() => hold.run?.());
        cy.get(TILES).should('have.length', 60);
        afters().should('deep.equal', ['60']);
        cy.contains('Looking through').should('not.exist');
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
        cy.contains('Looking through 60 of 150 files…').should('be.visible');
        cy.contains('button', 'Leave the page').click();
        aborted('/strip');
        cy.then(() => hold.run?.());
        cy.get('section[aria-label="Thumbnails"]').should('not.exist');
        consoleIsQuiet();
        afters().should('deep.equal', ['60']);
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
          const after = Number(new URL(req.url).searchParams.get('after'));
          req.reply({ items: stripOf(files).slice(after, after + 60), total: 150 });
        }).as('strip');
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.get('[role=alert]').should('contain.text', 'Could not load more: Import service restarting');
        afters().should('deep.equal', ['60']);
        cy.get(TILES).should('not.exist');
        cy.contains('Looking through').should('not.exist');
        cy.contains('button', 'Load more (90 left to look through)').click();
        cy.get(TILES).should('have.length', 4);
        cy.get('[role=alert]').should('not.exist');
        afters().should('deep.equal', ['60', '60', '120']);
      });

      it('"Load more" afterwards looks on for the next screenful: three pages, until 60 more files show', () => {
        // 60 imported fill the first page (nothing is looked for by itself); then 120 skipped, 60 imported, 60 skipped.
        const many = except(300, [...range(1, 60), ...range(181, 240)]);
        serve(many);
        silenceObserver();
        cy.mount(<JobView files={many} />);
        cy.get(TILES).should('have.length', 60);
        cy.contains('button', 'Load more (240 left to look through)').click();
        cy.get(TILES).should('have.length', 120);
        afters().should('deep.equal', ['60', '120', '180']);
        cy.contains('button', 'Load more (60 left to look through)').should('be.visible');
      });

      it('makes the requests it always made when no file is skipped: none by itself, one per "Load more"', () => {
        const none = except(120, range(1, 120));
        serve(none);
        silenceObserver();
        cy.mount(<JobView files={none} />);
        cy.get(TILES).should('have.length', 60);
        cy.get('@strip.all').should('have.length', 0);
        cy.contains('button', 'Load more (60 left to look through)').click();
        cy.get(TILES).should('have.length', 120);
        afters().should('deep.equal', ['60']);
      });

      it('does not look by itself while the box is off, however many of what it holds are skipped', () => {
        cy.window().then((win) => win.localStorage.setItem(HIDE_SKIPPED_KEY, '0'));
        serve(files);
        silenceObserver();
        cy.mount(<JobView files={files} />);
        cy.get(TILES).should('have.length', 60);
        cy.get('@strip.all').should('have.length', 0);
        cy.contains('Looking through').should('not.exist');
      });
    });

    describe('the Files list (its own page size)', () => {
      const PER_PAGE = 5;
      /** Counts for a list of `total` rows. */
      const counts = (total: number) => ({ ...COUNTS, all: total });

      /** The list's pages of `rows`, `PER_PAGE` to a page, answered by the `page` asked for; the second request waits for `hold.run`. */
      function serveList(rows: JobFileItem[], hold?: { run?: () => void }): void {
        let calls = 0;
        cy.intercept(FILES, (req) => {
          calls += 1;
          const n = Number(req.query.page ?? 1);
          const answer = (): void =>
            req.reply({ items: rows.slice((n - 1) * PER_PAGE, n * PER_PAGE), total: rows.length, counts: counts(rows.length), page: n, per_page: PER_PAGE });
          if (hold === undefined || calls !== 2) {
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
        pagesAsked().should('deep.equal', [null, '2', '3']);
        cy.contains('Showing 1–15 of 15, 11 skipped hidden').should('be.visible');
        cy.contains('button', 'Next').should('be.disabled');
        cy.contains('11 skipped files hidden').should('be.visible');
      });

      it('says how far it has looked while it does', () => {
        const hold: { run?: () => void } = {};
        serveList(rows15, hold);
        cy.mount(<ListOnly rows={rows15} />);
        cy.contains('Looking through 5 of 15 files…').should('be.visible');
        cy.get(ROWS).should('not.exist');
        cy.then(() => hold.run?.());
        cy.contains('Looking through').should('not.exist');
        cy.get(ROWS).should('have.length', 4);
      });

      it('stops at a screenful: a full page of rows that show leaves the rest to "Next", which goes on from the last page looked at', () => {
        // Four pages: skipped, skipped, five imported (a screenful), skipped.
        const rows20 = except(20, range(11, 15));
        serveList(rows20);
        cy.mount(<ListOnly rows={rows20} />);
        cy.get(ROWS).should('have.length', 5);
        pagesAsked().should('deep.equal', [null, '2', '3']);
        cy.contains('Showing 1–15 of 20, 10 skipped hidden').should('be.visible');
        cy.contains('button', 'Next').click();
        cy.contains('No files to show: every file listed here was skipped.').should('be.visible');
        pagesAsked().should('deep.equal', [null, '2', '3', '4']);
        cy.contains('Showing 16–20 of 20, 5 skipped hidden').should('be.visible');
      });

      it('stops when the box is unchecked mid-way: the request in flight is aborted and the rows loaded stay', () => {
        const hold: { run?: () => void } = {};
        serveList(rows15, hold);
        watchFetch();
        cy.mount(<ListOnly rows={rows15} />);
        cy.contains('Looking through 5 of 15 files…').should('be.visible');
        cy.get(BOX).uncheck();
        aborted('page=2');
        cy.get(ROWS).should('have.length', 5);
        cy.then(() => hold.run?.());
        cy.get(ROWS).should('have.length', 5);
        pagesAsked().should('deep.equal', [null, '2']);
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
        cy.contains('button', 'Leave the page').click();
        aborted('page=2');
        cy.then(() => hold.run?.());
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
        pagesAsked().should('deep.equal', [null, '2']);
        cy.contains('Looking through').should('not.exist');
        cy.contains('button', 'Try again').click();
        cy.get(ROWS).should('have.length', 4);
        cy.get('[role=alert]').should('not.exist');
        pagesAsked().should('deep.equal', [null, '2', '2', '3']);
      });

      it('makes the one request it always made when no file is skipped', () => {
        const shown = except(3, [1, 2, 3]);
        serveList(shown);
        cy.mount(<ListOnly rows={shown} />);
        cy.get(ROWS).should('have.length', 3);
        cy.get('@files.all').should('have.length', 1);
      });

      it('does not look on while the box is off', () => {
        cy.window().then((win) => win.localStorage.setItem(HIDE_SKIPPED_KEY, '0'));
        serveList(rows15);
        cy.mount(<ListOnly rows={rows15} />);
        cy.get(ROWS).should('have.length', 5);
        cy.get('@files.all').should('have.length', 1);
        cy.contains('Showing 1–5 of 15').should('be.visible');
      });

      it('says, while the tree is showing, that the box applies to the thumbnails and the list, not the tree', () => {
        cy.intercept(FILES, (req) => {
          if (req.query.view === 'tree') {
            req.reply({ tree: { name: '/', count: 15, children: [{ name: 'DCIM', count: 15 }] } });
            return;
          }
          req.reply({ items: rows15.slice(0, 5), total: 15, counts: counts(15), page: 1, per_page: PER_PAGE });
        });
        cy.mount(<ListOnly rows={rows15} />);
        cy.contains('button', /^Tree$/).click();
        cy.contains('li', 'DCIM').should('be.visible');
        cy.contains('Hide skipped applies to the thumbnails and the file list, not the tree.')
          .should('be.visible')
          .should('have.attr', 'id')
          .then((id) => cy.get(BOX).invoke('attr', 'aria-describedby').should('contain', id));
        cy.contains('button', /^List$/).click();
        cy.contains('not the tree').should('not.exist');
      });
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
