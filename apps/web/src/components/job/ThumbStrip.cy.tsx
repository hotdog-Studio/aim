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
  Array.from({ length: count }, (_, i) => ({ rowid: from + i, kind: 'photo', thumb: true }));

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

describe('<ThumbStrip>', () => {
  beforeEach(() => {
    cy.intercept('GET', '/api/thumbs/*', IMAGE);
  });

  it('shows the first 60 thumbnails, then all of them after "Show all (N)"', () => {
    cy.mount(<ThumbStrip jobId={7} files={photos(70)} />);
    cy.get('img').should('have.length', 60);
    tile(60).find('img').should('exist');
    tile(61).should('not.exist');
    cy.contains('button', 'Show all (70)').click();
    cy.get('img').should('have.length', 70);
    tile(70).find('img').should('exist');
    cy.contains('button', 'Show all').should('not.exist');
  });

  it('has no "Show all" for 60 files or fewer', () => {
    cy.mount(<ThumbStrip jobId={7} files={photos(60)} />);
    cy.get('img').should('have.length', 60);
    cy.contains('button', 'Show all').should('not.exist');
  });

  it('draws each thumbnail lazily from /api/thumbs/<rowid> in a 96 px square tile', () => {
    // Rowids no other test loads, and no wait for a request: the image having loaded is what counts.
    cy.mount(<ThumbStrip jobId={7} files={photos(2, 241)} />);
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

  it('shows a plain tile reading "video" or "photo" for a file without a thumbnail', () => {
    const files: StripFile[] = [
      { rowid: 5, kind: 'video', thumb: false },
      { rowid: 6, kind: 'photo', thumb: false },
    ];
    cy.mount(<ThumbStrip jobId={7} files={files} />);
    cy.get('img').should('not.exist');
    tile(5).should('have.text', 'video').and(isSquareTile);
    tile(6).should('have.text', 'photo').and(isSquareTile);
  });

  it('falls back to the plain tile when the thumbnail is gone (404 after a clear)', () => {
    // Rowids no other test loads: the spec's document reuses any image URL it has loaded.
    cy.intercept('GET', '/api/thumbs/108', {
      statusCode: 404,
      body: { error: 'Thumbnail not found' },
      headers: { 'cache-control': 'no-store' },
    });
    const files: StripFile[] = [
      { rowid: 108, kind: 'video', thumb: true },
      { rowid: 109, kind: 'photo', thumb: true },
    ];
    cy.mount(<ThumbStrip jobId={7} files={files} />);
    tile(108).should('have.text', 'video'); // once the failed load has been reported
    cy.get('img').should('have.length', 1);
    tile(109).find('img').should('be.visible').and(hasLoaded);
  });

  it('jumps to the file’s row: a click sets location.hash to file-<rowid>', () => {
    cy.mount(<ThumbStrip jobId={7} files={[...photos(2, 41), { rowid: 43, kind: 'video', thumb: false }]} />);
    tile(42).click();
    cy.location('hash').should('eq', '#file-42');
    tile(43).click();
    cy.location('hash').should('eq', '#file-43');
  });

  it('renders nothing for a job without files', () => {
    cy.mount(
      <div data-testid="host">
        <ThumbStrip jobId={7} files={[]} />
      </div>,
    );
    cy.get('[data-testid=host]').should('be.empty');
  });
});
