// Showcase: the Cards page (inventory rows 106-114): empty, a card with its history and rules, a mix of source kinds, the nickname,
// the rules form errors, Ignored, and the inline confirms of Forget history and Delete card.
import { dropInto, insert, prepare, seed, shoot } from '../../support/showcase.ts';

/** `basic` imported once, then the Cards page with its row. */
function cardsWithBasic(spec: string): void {
  prepare(spec);
  insert('basic');
  cy.waitForJob().its('status').should('eq', 'success');
  cy.visit('/cards');
  cy.contains('li', 'basic').as('row');
}

describe('showcase: cards', () => {
  it('no card seen yet', () => {
    prepare('cards');
    cy.visit('/cards');
    cy.contains('p', 'No cards seen yet.').should('be.visible');
    shoot('cards/empty', { base: true });
  });

  it('a card with its history and its rules form open', () => {
    cardsWithBasic('cards');
    cy.get('@row').find('summary').eq(0).click();
    cy.get('@row').contains('summary', 'Rules').click();
    cy.get('@row').contains('label', 'nas · Folder template').find('input').should('be.visible');
    shoot('cards/history-and-rules', { base: true });
  });

  it('the history opened with "See details…"', () => {
    cardsWithBasic('cards');
    cy.get('@row').find('details').eq(0).find('summary').click();
    cy.get('@row').find('details').eq(0).should('have.attr', 'open');
    shoot('cards/history-open');
  });

  it('a card reader card, a drop folder and a camera together', () => {
    prepare('cards', { sources: ['inbox', 'camera'] });
    insert('basic');
    cy.waitForJob().its('status').should('eq', 'success');
    dropInto('inbox', 'nodcim', 'phone');
    cy.waitForJob({ after: 1 }).its('status').should('eq', 'success');
    cy.plugCamera({ parts: [{ card: 'second-camera' }], listed: 'Nikon DSC Z 6_2', delay: 0 });
    cy.waitForJob({ after: 2, timeout: 120_000 }).its('status').should('eq', 'success');
    cy.visit('/cards');
    cy.contains('li', 'basic').should('be.visible');
    cy.contains('li', 'phone').should('be.visible');
    cy.contains('li', 'Nikon Z 6_2').should('be.visible');
    shoot('cards/mixed-sources');
  });

  it('the nickname edit open', () => {
    cardsWithBasic('cards');
    cy.get('@row').find('button[aria-label="Edit nickname of basic"]').click();
    cy.get('@row').find('input[aria-label=Nickname]').should('be.visible');
    shoot('cards/nickname-edit');
  });

  it('a refused rename', () => {
    cardsWithBasic('cards');
    cy.intercept('PATCH', '/api/volumes/*', { statusCode: 500, body: { error: 'The nickname could not be saved' } });
    cy.get('@row').find('button[aria-label="Edit nickname of basic"]').click();
    cy.get('@row').find('input[aria-label=Nickname]').type('Dad{enter}');
    cy.get('@row').find('[role=alert]').should('be.visible');
    shoot('cards/nickname-refused');
  });

  it('the rules form with a template that will not render', () => {
    cardsWithBasic('cards');
    cy.get('@row').contains('summary', 'Rules').click();
    cy.get('@row').contains('label', 'nas · Folder template').find('input').clear().type('{{}nope{}}');
    cy.get('@row').contains('button', 'Save').click();
    cy.get('@row').find('[role=alert], [aria-invalid=true]').should('exist');
    shoot('cards/rules-error');
  });

  it('a card ignored', () => {
    cardsWithBasic('cards');
    cy.get('@row').contains('label', 'Ignored').find('input').check();
    cy.get('@row').contains('label', 'Ignored').find('input').should('be.checked');
    shoot('cards/ignored');
  });

  it('Forget history: the confirm open', () => {
    cardsWithBasic('cards');
    cy.get('@row').contains('button', 'Forget history').click();
    cy.get('@row').contains('button', 'Yes, forget').should('be.visible');
    shoot('cards/forget-confirm');
  });

  it('Forget history done', () => {
    cardsWithBasic('cards');
    cy.get('@row').contains('button', 'Forget history').click();
    cy.get('@row').contains('button', 'Yes, forget').click();
    cy.contains('History forgotten').should('be.visible');
    shoot('cards/history-forgotten');
  });

  it('Delete card: the confirm open, then deleted', () => {
    prepare('cards');
    seed({ jobs: [{ volume: 'seed-gone', status: 'success', count: 1, files: 3 }] });
    cy.visit('/cards');
    cy.contains('li', 'seed-gone').as('row');
    cy.get('@row').contains('button', 'Delete card').click();
    cy.get('@row').contains('button', 'Yes, delete').should('be.visible');
    shoot('cards/delete-confirm');
    cy.get('@row').contains('button', 'Yes, delete').click();
    cy.contains('Card deleted').should('be.visible');
    shoot('cards/deleted');
  });

  it('a card with rules wears the rules tag on the Dashboard', () => {
    cardsWithBasic('cards');
    cy.get('@row').contains('summary', 'Rules').click();
    cy.get('@row').contains('label', 'nas · Folder template').find('input').clear().type('{{}YYYY}/{{}card}');
    cy.get('@row').contains('button', 'Save').click();
    cy.get('@row').contains('[data-tone]', /^rules$/).should('be.visible');
    cy.visit('/');
    cy.contains('li', 'basic').contains('[data-tone]', /^rules$/).should('be.visible');
    shoot('dashboard/card-rules-tag');
  });
});
