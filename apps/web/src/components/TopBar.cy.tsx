import { TopBar, sectionOf } from './TopBar.tsx';

describe('sectionOf', () => {
  it('maps a path to its top-bar section', () => {
    const paths = ['/', '/jobs', '/jobs/12', '/cards', '/settings', '/jobsx', '/login', null];
    expect(paths.map((p) => sectionOf(p))).to.deep.equal([
      'dashboard',
      'jobs',
      'jobs',
      'cards',
      'settings',
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe('<TopBar>', () => {
  beforeEach(() => {
    cy.intercept('GET', '/api/state', { statusCode: 200, body: {} }).as('state');
  });

  afterEach(() => {
    cy.document().then((doc) => doc.head.querySelector('meta[name="aim-csrf"]')?.remove());
  });

  it('shows AIM, the four sections with the active one bold, and the user', () => {
    cy.mount(<TopBar username="admin" active="jobs" />);
    cy.contains('AIM');
    cy.contains('a', 'Dashboard').should('have.attr', 'href', '/').and('not.have.attr', 'aria-current');
    cy.contains('a', 'Jobs').should('have.attr', 'href', '/jobs').and('have.attr', 'aria-current', 'page');
    cy.contains('a', 'Jobs').should('have.class', 'font-bold');
    cy.contains('a', 'Cards').should('not.have.class', 'font-bold');
    cy.contains('a', 'Cards').should('have.attr', 'href', '/cards');
    cy.contains('a', 'Settings').should('have.attr', 'href', '/settings');
    cy.contains('admin');
    cy.contains('button', 'Log out');
  });

  it('touches the session with one /api/state call on mount', () => {
    cy.mount(<TopBar username="admin" active="dashboard" />);
    cy.wait('@state');
    cy.get('@state.all').should('have.length', 1);
  });

  it('logs out with the page CSRF token and shows a failure inline', () => {
    cy.document().then((doc) => {
      const meta = doc.createElement('meta');
      meta.name = 'aim-csrf';
      meta.content = 'csrf-123';
      doc.head.appendChild(meta);
    });
    cy.intercept('POST', '/api/auth/logout', { statusCode: 403, body: { error: 'CSRF token mismatch' } }).as('logout');
    cy.mount(<TopBar username="admin" active="dashboard" />);
    cy.contains('button', 'Log out').click();
    cy.wait('@logout').its('request.headers').should('have.property', 'x-aim-csrf', 'csrf-123');
    cy.get('[role=alert]').should('have.text', 'CSRF token mismatch');
    cy.contains('button', 'Log out').should('be.enabled');
  });
});
