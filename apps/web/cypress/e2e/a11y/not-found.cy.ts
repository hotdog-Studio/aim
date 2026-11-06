// Accessibility of the not-found pages (plan Task 64): an address no page answers (the root
// not-found page) and a job id that is no job (the job page's own); axe in every look, then the
// keyboard: the skip link to the page's content.
import { checkEveryLook, tabThroughBothSizes } from '../../support/looks.ts';

describe('accessibility: not found', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('an address no page answers', () => {
    cy.request({ url: '/no-such-page', failOnStatusCode: false }).its('status').should('eq', 404);
    cy.visit('/no-such-page', { failOnStatusCode: false });
    cy.contains('h1', 'Page not found').should('be.visible');
    cy.title().should('equal', 'Page not found · AIM');
    cy.get('h1').should('have.length', 1);
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 2 }).should('deep.equal', ['Skip to content', 'Dashboard']);
    // Afresh, the skip link takes the first Tab and leads into the page's content.
    cy.visit('/no-such-page', { failOnStatusCode: false });
    cy.press(Cypress.Keyboard.Keys.TAB);
    cy.focused().should('have.text', 'Skip to content');
    cy.pressKey('Enter');
    cy.location('hash').should('equal', '#main');
    cy.press(Cypress.Keyboard.Keys.TAB);
    cy.focused().should('have.text', 'Dashboard').closest('main').should('exist');
  });

  it('a job id that is no job', () => {
    cy.visit('/jobs/999999', { failOnStatusCode: false });
    cy.contains('p', 'No such job.').should('be.visible');
    cy.contains('h1', 'Job not found').should('be.visible');
    cy.title().should('equal', 'Job not found · AIM');
    cy.get('h1').should('have.length', 1);
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 11 }).should('deep.equal', [
      'Skip to content',
      'Dashboard',
      'Jobs',
      'Cards',
      'Settings',
      'Notifications',
      'Log out',
      'System',
      'Light',
      'Dark',
      'All jobs',
    ]);
  });
});
