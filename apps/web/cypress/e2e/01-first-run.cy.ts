// Flow 1 (spec "E2E", core flows): the first run, then logout, login and the login rate limit.
import { PASSWORD, USERNAME } from '../support/stack.ts';

/** The username in the top bar: the page is the signed-in app. */
const signedIn = () => cy.contains('header span', new RegExp(`^${USERNAME}$`)).should('be.visible');

describe('first run', () => {
  beforeEach(() => {
    cy.resetAim();
  });

  it('sends the first visit to /setup, creates the account, then logs out and back in', () => {
    // No cookie: the proxy sends a page request to /login, which sends it on to /setup while no user exists.
    cy.request({ url: '/', followRedirect: false }).then((res) => {
      expect(res.status).to.eq(307);
      expect(res.redirectedToUrl).to.match(/\/login$/);
    });
    cy.visit('/');
    cy.location('pathname').should('eq', '/setup');
    cy.contains('h1', 'Create the first user').should('be.visible');
    cy.get('input[name=username]').type(USERNAME);
    cy.get('input[name=password]').type(PASSWORD);
    cy.get('input[name=confirm]').type(PASSWORD);
    cy.contains('button', 'Create account').click();
    cy.location('pathname').should('eq', '/');
    signedIn();

    cy.contains('button', 'Log out').click();
    cy.location('pathname').should('eq', '/login');
    cy.contains('h1', 'Sign in').should('be.visible');
    cy.get('input[name=username]').type(USERNAME);
    cy.get('input[name=password]').type(PASSWORD);
    cy.contains('button', 'Sign in').click();
    cy.location('pathname').should('eq', '/');
    signedIn();
  });

  it('refuses the fifth wrong password with "Too many attempts", until a reset (R179, D10)', () => {
    // The session the reset at the end needs: once locked out, no login could get one. /login
    // still shows its form to a signed-in browser.
    cy.setupAndLogin();
    cy.intercept('POST', '/api/auth/login').as('login');
    cy.visit('/login');
    cy.get('input[name=username]').type(USERNAME);
    cy.get('input[name=password]').type('not-the-password');
    for (let attempt = 1; attempt <= 4; attempt++) {
      cy.contains('button', 'Sign in').click();
      cy.wait('@login').its('response.statusCode').should('eq', 401);
      cy.get('p[role=alert]').should('have.text', 'Invalid username or password');
    }
    cy.contains('button', 'Sign in').click();
    cy.wait('@login').its('response.statusCode').should('eq', 429);
    cy.get('p[role=alert]').should('contain.text', 'Too many attempts');

    // The reset forgets every failed login, so the next login (this spec's and the next spec's) gets in.
    cy.testHook('reset');
    cy.setupAndLogin();
    cy.visit('/');
    signedIn();
  });
});
