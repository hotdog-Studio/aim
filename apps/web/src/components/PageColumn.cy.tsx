import { PageColumn } from './PageColumn.tsx';

// The page can fill the window's width less a vertical scrollbar, which `clientWidth` leaves out.
function fillableWidth(): number {
  return Cypress.$('html')[0]!.clientWidth;
}

describe('<PageColumn>', () => {
  it('fills the window below 1536 px, 16 px of padding on each side', () => {
    cy.viewport(1280, 800);
    cy.mount(
      <PageColumn>
        <div data-content>content</div>
      </PageColumn>,
    );
    cy.get('[data-content]').then(($content) => {
      expect($content[0]!.getBoundingClientRect().width).to.be.closeTo(fillableWidth() - 32, 1);
      expect($content[0]!.getBoundingClientRect().left).to.be.closeTo(16, 1);
    });
  });

  it('keeps a centred 1024 px column from 1536 px: 992 px of content, equal space on both sides', () => {
    cy.viewport(1920, 1080);
    cy.mount(
      <PageColumn>
        <div data-content>content</div>
      </PageColumn>,
    );
    cy.get('[data-content]').then(($content) => {
      const content = $content[0]!.getBoundingClientRect();
      const column = $content[0]!.parentElement!.getBoundingClientRect();
      expect(content.width).to.be.closeTo(992, 1);
      expect(column.width).to.be.closeTo(1024, 1);
      expect(column.left).to.be.closeTo(fillableWidth() - column.right, 1);
    });
  });

  it('fills the window at 1535 px, one pixel below the breakpoint', () => {
    cy.viewport(1535, 800);
    cy.mount(
      <PageColumn>
        <div data-content>content</div>
      </PageColumn>,
    );
    cy.get('[data-content]').then(($content) => {
      expect($content[0]!.getBoundingClientRect().width).to.be.closeTo(fillableWidth() - 32, 1);
      expect($content[0]!.getBoundingClientRect().left).to.be.closeTo(16, 1);
    });
  });

  it('is the centred 1024 px column at 1536 px, the breakpoint itself', () => {
    cy.viewport(1536, 800);
    cy.mount(
      <PageColumn>
        <div data-content>content</div>
      </PageColumn>,
    );
    cy.get('[data-content]').then(($content) => {
      const column = $content[0]!.parentElement!.getBoundingClientRect();
      expect(column.width).to.be.closeTo(1024, 1);
      expect(column.left).to.be.closeTo(fillableWidth() - column.right, 1);
    });
  });

  it('adds the class it is given to the column', () => {
    cy.mount(
      <PageColumn className="py-4">
        <div data-content>content</div>
      </PageColumn>,
    );
    cy.get('[data-content]').parent().should('have.class', 'py-4').and('have.class', 'px-4');
  });
});
