// Accessibility of the sign-in pages (plan Task 64): /setup empty and with a validation error,
// /login empty, after a wrong password and locked out; axe in every look, then the keyboard.
import { checkEveryLook, tabThroughBothSizes } from '../../support/looks.ts';
import { PASSWORD, USERNAME } from '../../support/stack.ts';

/** The login form as a signed-out browser gets it, the user already made. */
function visitLogin(): void {
  cy.visit('/login');
  cy.contains('h1', 'Sign in').should('be.visible');
}

describe('accessibility: sign-in pages', () => {
  beforeEach(() => {
    cy.resetAim();
  });

  it('/setup, empty', () => {
    cy.visit('/setup');
    cy.contains('h1', 'Create the first user').should('be.visible');
    cy.title().should('equal', 'Create the first user · AIM');
    cy.get('h1').should('have.length', 1);
    checkEveryLook();
  });

  it('/setup, with a validation error', () => {
    cy.visit('/setup');
    cy.get('input[name=username]').type(USERNAME);
    cy.get('input[name=password]').type(PASSWORD);
    cy.get('input[name=confirm]').type('not-the-same');
    cy.contains('button', 'Create account').click();
    cy.get('p[role=alert]').should('have.text', 'Passwords do not match');
    checkEveryLook();
  });

  it('/login, empty, and by keyboard', () => {
    cy.setupAndLogin();
    cy.clearCookie('aim_session');
    visitLogin();
    cy.title().should('equal', 'Sign in · AIM');
    cy.get('h1').should('have.length', 1);
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 5 }).should('deep.equal', [
      'Skip to content',
      'Username',
      'Password',
      'Remember me',
      'Sign in',
    ]);
  });

  it('/login, after a wrong password', () => {
    cy.setupAndLogin();
    cy.clearCookie('aim_session');
    cy.intercept('POST', '/api/auth/login').as('login');
    visitLogin();
    cy.get('input[name=username]').type(USERNAME);
    cy.get('input[name=password]').type('not-the-password');
    cy.contains('button', 'Sign in').click();
    cy.wait('@login').its('response.statusCode').should('eq', 401);
    cy.get('p[role=alert]').should('have.text', 'Invalid username or password');
    checkEveryLook();
  });

  it('/login, locked out: "Too many attempts"', () => {
    // The session the reset needs: once locked out, no login could get one (flow 01's way).
    cy.setupAndLogin();
    cy.intercept('POST', '/api/auth/login').as('login');
    visitLogin();
    cy.get('input[name=username]').type(USERNAME);
    cy.get('input[name=password]').type('not-the-password');
    for (let attempt = 1; attempt <= 6; attempt++) {
      cy.contains('button', 'Sign in').click();
      cy.wait('@login');
    }
    cy.get('p[role=alert]').should('contain.text', 'Too many attempts');
    // Lifted at once, before any check can fail: the page keeps showing the refusal, and no later
    // spec's login meets the lockout (R179).
    cy.testHook('reset');
    checkEveryLook();
  });
});
