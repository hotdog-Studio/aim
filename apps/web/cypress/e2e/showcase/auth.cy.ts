// Showcase: the sign-in pages (inventory rows 1-7): /setup empty and with its two validation errors, /login empty, after a wrong
// password, locked out, and sent back from a page whose session has gone.
import { PASSWORD, USERNAME } from '../../support/stack.ts';
import { shoot } from '../../support/showcase.ts';

describe('showcase: sign-in', () => {
  beforeEach(() => {
    cy.resetAim();
  });

  it('/setup, empty', () => {
    cy.visit('/setup');
    cy.contains('h1', 'Create the first user').should('be.visible');
    shoot('auth/setup-empty', { base: true });
  });

  it('/setup, passwords that do not match', () => {
    cy.visit('/setup');
    cy.get('input[name=username]').type(USERNAME);
    cy.get('input[name=password]').type(PASSWORD);
    cy.get('input[name=confirm]').type('not-the-same');
    cy.contains('button', 'Create account').click();
    cy.get('p[role=alert]').should('have.text', 'Passwords do not match');
    shoot('auth/setup-mismatch');
  });

  it('/setup, a password that is too short', () => {
    cy.visit('/setup');
    cy.get('input[name=username]').type(USERNAME);
    cy.get('input[name=password]').type('short');
    cy.get('input[name=confirm]').type('short');
    cy.contains('button', 'Create account').click();
    cy.get('p[role=alert]').should('contain.text', 'at least 8 characters');
    shoot('auth/setup-short-password');
  });

  it('/login, empty', () => {
    cy.setupAndLogin();
    cy.clearCookie('aim_session');
    cy.visit('/login');
    cy.contains('h1', 'Sign in').should('be.visible');
    shoot('auth/login-empty', { base: true });
  });

  it('/login, after a wrong password', () => {
    cy.setupAndLogin();
    cy.clearCookie('aim_session');
    cy.intercept('POST', '/api/auth/login').as('login');
    cy.visit('/login');
    cy.get('input[name=username]').type(USERNAME);
    cy.get('input[name=password]').type('not-the-password');
    cy.contains('button', 'Sign in').click();
    cy.wait('@login').its('response.statusCode').should('eq', 401);
    cy.get('p[role=alert]').should('have.text', 'Invalid username or password');
    shoot('auth/login-wrong-password');
  });

  it('/login, locked out: "Too many attempts"', () => {
    cy.setupAndLogin();
    cy.intercept('POST', '/api/auth/login').as('login');
    cy.visit('/login');
    cy.get('input[name=username]').type(USERNAME);
    cy.get('input[name=password]').type('not-the-password');
    for (let attempt = 1; attempt <= 5; attempt++) {
      cy.contains('button', 'Sign in').click();
      cy.wait('@login');
    }
    cy.get('p[role=alert]').should('contain.text', 'Too many attempts');
    // Lifted at once, so no later spec meets the lockout (R179); the page keeps showing the refusal.
    cy.testHook('reset');
    shoot('auth/login-locked-out');
  });

  it('sent to /login when the session behind an open page has gone', () => {
    cy.setupAndLogin();
    let release: (() => void) | undefined;
    cy.intercept({ method: 'GET', url: '/api/state', times: 1 }, () => new Promise<void>((resolve) => {
      release = resolve;
    })).as('touch');
    cy.visit('/jobs');
    cy.contains('h1', 'Jobs').should('be.visible');
    cy.wrap(null).should(() => expect(release, 'the held touch').to.be.a('function'));
    cy.apiRequest('POST', '/api/auth/logout?all=1').its('status').should('eq', 204);
    cy.then(() => release?.());
    cy.wait('@touch').its('response.statusCode').should('eq', 401);
    cy.location('pathname').should('eq', '/login');
    cy.contains('h1', 'Sign in').should('be.visible');
    shoot('auth/login-session-gone');
  });
});
