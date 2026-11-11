import { SkipLink } from './SkipLink.tsx';

describe('<SkipLink>', () => {
  it('is out of sight until focused, then fixed in the top left corner over the page (SW-A-12)', () => {
    cy.mount(
      <div style={{ height: 3000 }}>
        <SkipLink />
        <main id="main">content</main>
      </div>,
    );
    cy.contains('a', 'Skip to content').should('have.css', 'width', '1px'); // sr-only: a 1 px box until focused
    cy.contains('a', 'Skip to content').focus().should('have.css', 'position', 'fixed').and('be.visible');
    cy.window().then((win) => win.scrollTo(0, 1500));
    cy.contains('a', 'Skip to content').then(($a) => {
      const box = $a[0]!.getBoundingClientRect();
      expect(box.top).to.equal(8);
      expect(box.left).to.equal(8);
    });
  });
});
