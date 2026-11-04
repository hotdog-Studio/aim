// Accessibility of the Cards page (plan Task 64): no card yet, and a card with its history and
// its rules form opened by keyboard; axe in every look, then every control by Tab.
import { checkEveryLook, focusOn, tabThroughBothSizes } from '../../support/looks.ts';
import { exportRoot } from '../../support/stack.ts';

describe('accessibility: cards', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('no card seen yet', () => {
    cy.visit('/cards');
    cy.contains('h1', 'Cards').should('be.visible');
    cy.contains('p', 'No cards seen yet.').should('be.visible');
    cy.title().should('equal', 'Cards · AIM');
    cy.get('h1').should('have.length', 1);
    checkEveryLook();
  });

  it('a card with its history and its rules form opened by keyboard', () => {
    const out = exportRoot('a11y-cards');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.plug('basic');
    cy.waitForJob().its('status').should('eq', 'success');
    cy.visit('/cards');
    cy.contains('li', 'fake-basic').as('row');
    cy.get('@row').find('summary').eq(0).then(focusOn);
    cy.pressKey('Enter');
    cy.get('@row').find('details').eq(0).should('have.attr', 'open');
    cy.get('@row').contains('summary', 'Rules').as('rules').then(focusOn);
    cy.pressKey('Space');
    cy.get('@rules').parent('details').should('have.attr', 'open');
    cy.get('@row').contains('label', 'nas · Folder template').find('input').should('be.visible');
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 15 }).should('include.members', [
      'Edit nickname of basic',
      'Ignored basic',
      'Rules of basic',
      'Forget history of basic',
      'Save',
    ]);
  });
});
