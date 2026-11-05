import { ThemeToggle } from './ThemeToggle.tsx';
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

  it('shows AIM, the four sections as pills with the active one filled and bold, and the user', () => {
    cy.mount(<TopBar username="admin" active="jobs" />);
    cy.contains('AIM');
    // The links alone, in order: no separators between them.
    cy.get('header nav a').should(($links) => {
      expect($links.toArray().map((a) => a.textContent)).to.deep.equal(['Dashboard', 'Jobs', 'Cards', 'Settings']);
    });
    cy.get('header nav span').should('not.exist');
    cy.contains('a', 'Jobs').should('have.attr', 'href', '/jobs').and('have.attr', 'aria-current', 'page');
    cy.contains('a', 'Jobs').should('have.class', 'bg-zinc-100').and('have.class', 'font-bold');
    for (const label of ['Dashboard', 'Cards', 'Settings']) {
      cy.contains('a', label).should('not.have.attr', 'aria-current');
      cy.contains('a', label).should('not.have.class', 'bg-zinc-100').and('not.have.class', 'font-bold');
    }
    cy.contains('a', 'Dashboard').should('have.attr', 'href', '/');
    cy.contains('a', 'Cards').should('have.attr', 'href', '/cards');
    cy.contains('a', 'Settings').should('have.attr', 'href', '/settings');
    cy.contains('admin');
    cy.contains('button', 'Log out');
  });

  it('hides the username and Log out when login is disabled', () => {
    cy.mount(<TopBar username="anonymous" active="jobs" loginDisabled />);
    cy.contains('anonymous').should('not.exist');
    cy.contains('button', 'Log out').should('not.exist');
    cy.contains('a', 'Settings');
  });

  it('holds the theme toggle inside the header, on a row under the line, after Log out', () => {
    cy.mount(
      <TopBar username="admin" active="jobs">
        <ThemeToggle />
      </TopBar>,
    );
    // Inside the banner landmark, so landmark navigation reaches it, and after Log out in the Tab order.
    cy.get('header button').should(($buttons) => {
      expect($buttons.toArray().map((b) => b.textContent)).to.deep.equal(['Log out', 'System', 'Light', 'Dark']);
    });
    cy.get('header > div').should('have.length', 2).first().should('have.class', 'border-b');
    cy.get('header > div').last().should('have.class', 'justify-end').children('fieldset').should('have.length', 1);
  });

  it('shows the Image Arrow Up glyph beside AIM in the one blue, in place of the old square', () => {
    cy.mount(<TopBar username="admin" active="dashboard" />);
    cy.contains('span', 'AIM').find('svg[aria-hidden="true"]').should('have.attr', 'viewBox', '0 -960 960 960');
    cy.contains('span', 'AIM').find('svg').should('have.class', 'text-blue-700');
    cy.contains('span', 'AIM').find('.bg-blue-600').should('not.exist');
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
