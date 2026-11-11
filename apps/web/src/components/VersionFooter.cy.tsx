import { PAGE, contrastOf } from '../../cypress/support/contrast.ts';
import { VersionFooter } from './VersionFooter.tsx';

describe('<VersionFooter>', () => {
  it('shows the version as a small muted v<version> in the page flow', () => {
    cy.mount(
      <div data-page className={PAGE}>
        <VersionFooter version="1.17.1" />
      </div>,
    );
    cy.get('footer').should('have.text', 'v1.17.1').and('be.visible');
    cy.get('footer').then(($footer) => {
      const page = $footer.closest('[data-page]')[0]!;
      expect(getComputedStyle($footer[0]!).fontSize).to.equal('12px');
      expect(contrastOf($footer[0]!, page, 'text').ratio).to.be.at.least(4.5);
    });
  });

  it('is not rendered for "dev" or without a version', () => {
    cy.mount(
      <div data-page className={PAGE}>
        <VersionFooter version="dev" />
        <VersionFooter version={undefined} />
      </div>,
    );
    cy.get('[data-page]').should('exist');
    cy.get('footer').should('not.exist');
  });
});
