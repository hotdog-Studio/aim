import { IconButton } from './IconButton.tsx';

const Glyph = () => (
  <svg aria-hidden="true" focusable="false" viewBox="0 -960 960 960" className="size-4 fill-current">
    <path d="M0 0h10v10z" />
  </svg>
);

describe('<IconButton>', () => {
  it('names itself in text, not only in an aria-label, and carries the same text as its title', () => {
    cy.mount(
      <IconButton label="Log out">
        <Glyph />
      </IconButton>,
    );
    cy.contains('button', 'Log out').should('have.attr', 'title', 'Log out').and('not.have.attr', 'aria-label');
    cy.contains('button .sr-only', 'Log out');
    cy.get('button svg').should('have.attr', 'aria-hidden', 'true');
  });

  it('takes a title of its own', () => {
    cy.mount(
      <IconButton label="Log out" title="Sign out of AIM">
        <Glyph />
      </IconButton>,
    );
    cy.contains('button', 'Log out').should('have.attr', 'title', 'Sign out of AIM');
  });

  it('is a square of at least 24 by 24 pixels (WCAG 2.5.8)', () => {
    cy.mount(
      <IconButton label="Log out">
        <Glyph />
      </IconButton>,
    );
    cy.get('button').should(($button) => {
      const box = $button[0]?.getBoundingClientRect();
      expect(box?.width).to.be.at.least(24);
      expect(box?.height).to.be.at.least(24);
      expect(box?.width).to.equal(box?.height);
    });
  });

  it("wears the Button's look and its focus ring", () => {
    cy.mount(
      <IconButton label="Log out">
        <Glyph />
      </IconButton>,
    );
    cy.get('button')
      .should('have.class', 'rounded-sm')
      .and('have.class', 'border')
      .and('have.class', 'focus-visible:outline-2')
      .and('have.class', 'focus-visible:outline-blue-600');
    cy.get('button').should('have.attr', 'type', 'button');
  });

  it('calls its click handler', () => {
    const onClick = cy.stub().as('click');
    cy.mount(
      <IconButton label="Log out" onClick={onClick}>
        <Glyph />
      </IconButton>,
    );
    cy.contains('button', 'Log out').click();
    cy.get('@click').should('have.been.calledOnce');
  });

  it('while loading is disabled and busy, and does not click', () => {
    const onClick = cy.stub().as('click');
    cy.mount(
      <IconButton label="Log out" loading onClick={onClick}>
        <Glyph />
      </IconButton>,
    );
    cy.contains('button', 'Log out').should('be.disabled').and('have.attr', 'aria-busy', 'true');
    cy.get('@click').should('not.have.been.called');
  });

  it('is not busy when it is only disabled', () => {
    cy.mount(
      <IconButton label="Log out" disabled>
        <Glyph />
      </IconButton>,
    );
    cy.contains('button', 'Log out').should('be.disabled').and('not.have.attr', 'aria-busy');
  });
});
