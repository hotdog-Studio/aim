import type { StripFile } from '../../server/queries.ts';
import { ThumbStrip } from './ThumbStrip.tsx';

/** Any image does: the route sends WebP, the strip only points an <img> at it. */
const IMAGE = {
  body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="160" height="120" fill="#888"/></svg>',
  headers: { 'content-type': 'image/svg+xml' },
};

const photos = (count: number, from = 1): StripFile[] =>
  Array.from({ length: count }, (_, i) => ({ rowid: from + i, kind: 'photo', thumb: true }));

const tile = (rowid: number) => cy.get(`a[href="#file-${rowid}"]`);

/** A tile is a 96 px square. */
function isSquareTile($tile: JQuery): void {
  const box = $tile[0]!.getBoundingClientRect();
  expect([box.width, box.height]).to.deep.equal([96, 96]);
}

describe('<ThumbStrip>', () => {
  beforeEach(() => {
    cy.intercept('GET', '/api/thumbs/*', IMAGE).as('thumb');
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
    cy.mount(<ThumbStrip jobId={7} files={photos(2, 41)} />);
    tile(41).find('img').should('have.attr', 'src', '/api/thumbs/41').and('have.attr', 'loading', 'lazy');
    tile(42).find('img').should('have.attr', 'src', '/api/thumbs/42');
    cy.wait('@thumb');
    tile(41).find('img').should('be.visible').and(($img) => expect(($img[0] as HTMLImageElement).naturalWidth).to.be.greaterThan(0));
    tile(41).should(isSquareTile);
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
    cy.intercept('GET', '/api/thumbs/108', { statusCode: 404, body: { error: 'Thumbnail not found' } }).as('gone');
    const files: StripFile[] = [
      { rowid: 108, kind: 'video', thumb: true },
      { rowid: 109, kind: 'photo', thumb: true },
    ];
    cy.mount(<ThumbStrip jobId={7} files={files} />);
    cy.wait('@gone');
    cy.get('img').should('have.length', 1);
    tile(108).should('have.text', 'video');
    tile(109).find('img').should('be.visible');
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
