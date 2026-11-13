import { useState } from 'react';
import type { StripFile } from '../../server/queries.ts';
import { ThumbStrip } from './ThumbStrip.tsx';

/**
 * Any image does: the route sends WebP, the strip only points an <img> at it. Never stored (the
 * real route's is immutable), so no test's image comes from an earlier test's load.
 */
const IMAGE = {
  body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="160" height="120" fill="#888"/></svg>',
  headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' },
};

const photos = (count: number, from = 1): StripFile[] =>
  Array.from({ length: count }, (_, i) => ({
    rowid: from + i,
    relpath: `DCIM/100TEST/IMG_${from + i}.JPG`,
    kind: 'photo',
    thumb: true,
    skipped: false,
  }));

const tile = (rowid: number) => cy.get(`a[href="#file-${rowid}"]`);

/** A tile is a 96 px square. */
function isSquareTile($tile: JQuery): void {
  const box = $tile[0]!.getBoundingClientRect();
  expect([box.width, box.height]).to.deep.equal([96, 96]);
}

/** The image has loaded and decoded, wherever its bytes came from. */
function hasLoaded($img: JQuery): void {
  expect(($img[0] as HTMLImageElement).naturalWidth).to.be.greaterThan(0);
}

/** The route's answer for the page after the rowid `after`: up to `limit` tiles (fewer at the end), whatever `total` says. */
const STRIP = { method: 'GET', pathname: '/api/jobs/7/strip' };
function stripPages(total: number): void {
  cy.intercept(STRIP, (req) => {
    const after = Number(new URL(req.url).searchParams.get('after'));
    const limit = Number(new URL(req.url).searchParams.get('limit'));
    req.reply({ items: photos(Math.min(limit, total - after), after + 1), total });
  }).as('strip');
}

/** An IntersectionObserver that never reports: only the "Load more" button loads (the real one would race it). */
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

describe('<ThumbStrip>', () => {
  beforeEach(() => {
    cy.intercept('GET', '/api/thumbs/*', IMAGE);
  });

  afterEach(() => {
    cy.window().then((win) => {
      if (realObserver !== undefined) win.IntersectionObserver = realObserver;
    });
  });

  it('draws the 60 tiles it was given and says how many more there are, with a "Load more" button', () => {
    silenceObserver();
    cy.mount(<ThumbStrip jobId={7} files={photos(60)} total={150} />);
    cy.get('img').should('have.length', 60);
    tile(61).should('not.exist');
    cy.contains('button', 'Load more (90 more)').should('be.visible');
  });

  it('"Load more" asks the route for the next 60 after the last tile held, adds them, and gives the focus to the first new tile', () => {
    silenceObserver();
    stripPages(150);
    cy.mount(<ThumbStrip jobId={7} files={photos(60)} total={150} />);
    cy.contains('button', 'Load more (90 more)').focus();
    cy.pressKey('Enter');
    cy.wait('@strip').its('request.url').should('match', /\/api\/jobs\/7\/strip\?after=60&limit=60$/);
    cy.get('a[href^="#file-"]').should('have.length', 120);
    cy.focused().should('have.attr', 'href', '#file-61');
    cy.contains('button', 'Load more (30 more)').click();
    cy.get('a[href^="#file-"]').should('have.length', 150);
    cy.contains('button', 'Load more').should('not.exist');
    tile(150).should('exist');
  });

  it('loads the next page by itself when the end of the grid scrolls into view (IntersectionObserver)', () => {
    stripPages(1200);
    cy.mount(<ThumbStrip jobId={7} files={photos(60)} total={1200} />);
    cy.wait('@strip').its('request.url').should('match', /after=60&limit=60$/);
    tile(61).should('exist');
    // Further down than the viewport shows, nothing more is asked for until the end scrolls in.
    cy.get('@strip.all').its('length').then((asked) => {
      cy.get('[data-strip-end]').scrollIntoView();
      cy.get('@strip.all').its('length').should('be.greaterThan', asked);
    });
    cy.get('a[href^="#file-"]').its('length').should('be.greaterThan', 120);
  });

  it('says it could not load more, stops asking, and "Load more" tries again', () => {
    silenceObserver();
    cy.intercept(STRIP, { statusCode: 502, body: { error: 'Import service restarting' } }).as('down');
    cy.mount(<ThumbStrip jobId={7} files={photos(60)} total={90} />);
    cy.contains('button', 'Load more').click();
    cy.wait('@down');
    cy.get('[role=alert]').should('contain.text', 'Import service restarting');
    cy.get('a[href^="#file-"]').should('have.length', 60);
    stripPages(90);
    cy.contains('button', 'Load more (30 more)').click();
    cy.get('a[href^="#file-"]').should('have.length', 90);
    cy.get('[role=alert]').should('not.exist');
  });

  it('follows the page when it refreshes in place: new tiles, thumbnails and total replace what it held (R132)', () => {
    silenceObserver();
    const plain = (count: number): StripFile[] => photos(count).map((f) => ({ ...f, thumb: false }));
    function Refreshing() {
      const [ended, setEnded] = useState(false);
      return (
        <>
          <button onClick={() => setEnded(true)}>The job ends</button>
          <ThumbStrip jobId={7} files={ended ? photos(60) : plain(2)} total={ended ? 90 : 2} />
        </>
      );
    }
    cy.mount(<Refreshing />);
    cy.get('img').should('not.exist');
    tile(2).should('contain.text', 'photo');
    cy.contains('button', 'Load more').should('not.exist');
    cy.contains('button', 'The job ends').click();
    cy.get('img').should('have.length', 60);
    cy.contains('button', 'Load more (30 more)').should('be.visible');
  });

  it('shows a strip that was empty when the job was opened once its page refreshes with files', () => {
    function Refreshing() {
      const [ended, setEnded] = useState(false);
      return (
        <>
          <button onClick={() => setEnded(true)}>The job ends</button>
          <ThumbStrip jobId={7} files={ended ? photos(3) : []} total={ended ? 3 : 0} />
        </>
      );
    }
    cy.mount(<Refreshing />);
    cy.get('a[href^="#file-"]').should('not.exist');
    cy.contains('button', 'The job ends').click();
    cy.get('a[href^="#file-"]').should('have.length', 3);
  });

  it('does not reset a strip that re-renders with the same files (loaded pages stay)', () => {
    silenceObserver();
    stripPages(150);
    function Rerendering() {
      const [n, setN] = useState(0);
      return (
        <>
          <button onClick={() => setN(n + 1)}>Re-render {n}</button>
          <ThumbStrip jobId={7} files={photos(60)} total={150} />
        </>
      );
    }
    cy.mount(<Rerendering />);
    cy.contains('button', 'Load more').click();
    cy.get('a[href^="#file-"]').should('have.length', 120);
    cy.contains('button', 'Re-render 0').click();
    cy.contains('button', 'Re-render 1').should('be.visible');
    cy.get('a[href^="#file-"]').should('have.length', 120);
  });

  it('refreshes the strip when more thumbnails are ready, though the first 60 tiles are the same files (R132)', () => {
    silenceObserver();
    stripPages(150);
    function Refreshing() {
      const [ready, setReady] = useState(0);
      return (
        <>
          <button onClick={() => setReady(ready + 1)}>A thumbnail is ready</button>
          <ThumbStrip jobId={7} files={photos(60)} total={150} ready={ready} />
        </>
      );
    }
    cy.mount(<Refreshing />);
    cy.contains('button', 'Load more').click();
    cy.get('a[href^="#file-"]').should('have.length', 120);
    cy.contains('button', 'A thumbnail is ready').click();
    cy.get('a[href^="#file-"]').should('have.length', 60); // what it held is replaced by the page's first 60
    cy.contains('button', 'Load more (90 more)').should('be.visible');
  });

  /** A browser drops the focus from a button that gets disabled: do the same while the load is in flight. */
  const blurWhileLoading = () => {
    cy.get('button[aria-busy=true]').should('be.disabled');
    cy.document().then((doc) => (doc.activeElement as HTMLElement).blur());
    cy.focused().should('not.exist');
  };

  it('gives the focus back to "Load more" once a failed keyboard load has settled and the button works again', () => {
    silenceObserver();
    cy.intercept(STRIP, { delay: 300, statusCode: 502, body: { error: 'Import service restarting' } }).as('down');
    cy.mount(<ThumbStrip jobId={7} files={photos(60)} total={90} />);
    cy.contains('button', 'Load more').focus();
    cy.pressKey('Enter');
    blurWhileLoading();
    cy.wait('@down');
    cy.get('[role=alert]').should('be.visible');
    cy.contains('button', 'Load more (30 more)').should('not.be.disabled').and('have.focus');
  });

  it('puts the focus on the last tile when a keyboard load adds nothing and ends the strip', () => {
    silenceObserver();
    cy.intercept(STRIP, { delay: 300, body: { items: photos(2, 59), total: 62 } }).as('strip'); // both already held
    cy.mount(<ThumbStrip jobId={7} files={photos(60)} total={62} />);
    cy.contains('button', 'Load more').focus();
    cy.pressKey('Enter');
    blurWhileLoading();
    cy.wait('@strip');
    cy.contains('button', 'Load more').should('not.exist');
    tile(60).should('have.focus');
  });

  it('gives the focus back to "Load more" when a keyboard load adds nothing but the strip goes on', () => {
    silenceObserver();
    // A full page of tiles already held: not the end, so the button stays.
    cy.intercept(STRIP, { delay: 300, body: { items: photos(60), total: 200 } }).as('strip');
    cy.mount(<ThumbStrip jobId={7} files={photos(60)} total={200} />);
    cy.contains('button', 'Load more').focus();
    cy.pressKey('Enter');
    blurWhileLoading();
    cy.wait('@strip');
    cy.contains('button', 'Load more (140 more)').should('not.be.disabled').and('have.focus');
  });

  it('keeps a tile once when a page repeats one (a job still adding rows)', () => {
    silenceObserver();
    cy.intercept(STRIP, { items: photos(3, 59), total: 62 }).as('strip');
    cy.mount(<ThumbStrip jobId={7} files={photos(60)} total={62} />);
    cy.contains('button', 'Load more').click();
    cy.wait('@strip');
    cy.get('a[href^="#file-"]').should('have.length', 61);
    cy.contains('button', 'Load more').should('not.exist'); // a short page is the end
  });

  it("names each tile after its file's path: the thumbnail's alt text, or the plain tile's after its kind", () => {
    const clip: StripFile = { rowid: 32, relpath: 'DCIM/100TEST/MOV_32.MP4', kind: 'video', thumb: false, skipped: false };
    cy.mount(<ThumbStrip jobId={7} files={[...photos(1, 31), clip]} total={2} />);
    cy.get('img').should('have.length', 1).and('have.attr', 'alt', 'DCIM/100TEST/IMG_31.JPG');
    // The path is for screen readers; the tile shows the kind.
    tile(32)
      .should('have.text', 'video DCIM/100TEST/MOV_32.MP4')
      .find('.sr-only')
      .should('have.text', ' DCIM/100TEST/MOV_32.MP4');
  });

  it('has no "Load more" and asks for nothing when the page holds every tile', () => {
    cy.intercept(STRIP, cy.spy().as('asked'));
    cy.mount(<ThumbStrip jobId={7} files={photos(60)} total={60} />);
    cy.get('img').should('have.length', 60);
    cy.contains('button', 'Load more').should('not.exist');
    cy.get('[data-strip-end]').should('not.exist');
    cy.get('@asked').should('not.have.been.called');
  });

  it('draws each thumbnail lazily from /api/thumbs/<rowid> in a 96 px square tile', () => {
    // Rowids no other test loads, and no wait for a request: the image having loaded is what counts.
    cy.mount(<ThumbStrip jobId={7} files={photos(2, 241)} total={2} />);
    cy.get('img').should(($imgs) => {
      expect([...$imgs].map((img) => [img.getAttribute('src'), img.getAttribute('loading')])).to.deep.equal([
        ['/api/thumbs/241', 'lazy'],
        ['/api/thumbs/242', 'lazy'],
      ]);
    });
    tile(241).find('img').should('be.visible').and(hasLoaded);
    tile(242).find('img').should(hasLoaded);
    tile(241).should(isSquareTile);
  });

  it('shows a plain tile reading "audio" for a recording, which never has a thumbnail', () => {
    cy.mount(<ThumbStrip jobId={7} files={[{ rowid: 8, relpath: 'FOLDER01/ZOOM0001.WAV', kind: 'audio', thumb: false, skipped: false }]} total={1} />);
    cy.get('a[href="#file-8"]').should('have.text', 'audio FOLDER01/ZOOM0001.WAV').and(isSquareTile);
  });

  it('shows a plain tile reading "video" or "photo" for a file without a thumbnail', () => {
    const files: StripFile[] = [
      { rowid: 5, relpath: 'DCIM/100TEST/MOV_5.MP4', kind: 'video', thumb: false, skipped: false },
      { rowid: 6, relpath: 'DCIM/100TEST/IMG_6.JPG', kind: 'photo', thumb: false, skipped: false },
    ];
    cy.mount(<ThumbStrip jobId={7} files={files} total={2} />);
    cy.get('img').should('not.exist');
    tile(5).should('have.text', 'video DCIM/100TEST/MOV_5.MP4').and(isSquareTile);
    tile(6).should('have.text', 'photo DCIM/100TEST/IMG_6.JPG').and(isSquareTile);
  });

  it('falls back to the plain tile when the thumbnail is gone (404 after a clear)', () => {
    // Rowids no other test loads: the spec's document reuses any image URL it has loaded.
    cy.intercept('GET', '/api/thumbs/108', {
      statusCode: 404,
      body: { error: 'Thumbnail not found' },
      headers: { 'cache-control': 'no-store' },
    });
    const files: StripFile[] = [
      { rowid: 108, relpath: 'DCIM/100TEST/MOV_108.MP4', kind: 'video', thumb: true, skipped: false },
      { rowid: 109, relpath: 'DCIM/100TEST/IMG_109.JPG', kind: 'photo', thumb: true, skipped: false },
    ];
    cy.mount(<ThumbStrip jobId={7} files={files} total={2} />);
    tile(108).should('have.text', 'video DCIM/100TEST/MOV_108.MP4'); // once the failed load has been reported
    cy.get('img').should('have.length', 1);
    tile(109).find('img').should('be.visible').and(hasLoaded);
  });

  it('jumps to the file’s row: a click sets location.hash to file-<rowid>', () => {
    const clip: StripFile = { rowid: 43, relpath: 'DCIM/100TEST/MOV_43.MP4', kind: 'video', thumb: false, skipped: false };
    cy.mount(<ThumbStrip jobId={7} files={[...photos(2, 41), clip]} total={3} />);
    tile(42).click();
    cy.location('hash').should('eq', '#file-42');
    tile(43).click();
    cy.location('hash').should('eq', '#file-43');
  });

  it('asks the Files tab for the row on every click, the same tile again too: aim:show-file with the rowid (R122)', () => {
    const asked: unknown[] = [];
    const onShowFile = (event: Event): void => {
      asked.push((event as CustomEvent).detail);
    };
    cy.mount(<ThumbStrip jobId={7} files={photos(2, 41)} total={2} />);
    cy.window().then((win) => win.addEventListener('aim:show-file', onShowFile));
    tile(42).click();
    tile(42).click();
    tile(41).click();
    cy.wrap(asked).should('deep.equal', [
      { rowid: 42, skipped: false },
      { rowid: 42, skipped: false },
      { rowid: 41, skipped: false },
    ]);
    // The spec's window outlives the test; the listener does not.
    cy.window().then((win) => win.removeEventListener('aim:show-file', onShowFile));
  });

  it('renders nothing for a job without files', () => {
    cy.mount(
      <div data-testid="host">
        <ThumbStrip jobId={7} files={[]} total={0} />
      </div>,
    );
    cy.get('[data-testid=host]').should('be.empty');
  });
});
