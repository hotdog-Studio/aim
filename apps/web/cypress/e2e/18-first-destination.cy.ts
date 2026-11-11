// Flow 18 (SC-06): the README's first run, through the UI against the real worker. A fresh stack
// imports nothing until a destination exists: Settings > Pipeline > Folder > Add exporter > check
// the root > Save, then a card imports. Every other spec adds its exporters with PUT /api/settings;
// this is the one that proves the document the form builds for a new instance (id, order, default
// config, enabled) is accepted by the worker's validate and used by an import.
import { BASIC_DATED, exportRoot } from '../support/stack.ts';

describe('the first destination', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('is added in Settings with the Folder type, saved, and then imports the next card', () => {
    const out = exportRoot('18-first-destination');
    cy.visit('/');
    // Nothing is set up yet: the dashboard says imports are paused.
    cy.contains('output', 'No exporters enabled. Imports are paused.').should('be.visible');

    cy.visit('/settings');
    cy.contains('h2', 'Pipeline').closest('section').as('pipeline');
    cy.get('@pipeline').find('select[aria-label="Exporter type"]').select('Folder');
    cy.get('@pipeline').contains('button', 'Add exporter').click();
    cy.get('@pipeline').find('li[aria-label]').last().as('folder');
    // The root a new Folder starts with is the allowed root; point it at this spec's own folder.
    cy.get('@folder').contains('span', /^Root$/).closest('label').find('input').as('root');
    cy.get('@root').should('have.value', '/import');
    cy.get('@root').clear();
    cy.get('@root').type(`${out.stack}/nas`);
    cy.get('@pipeline').contains('button', 'Save').click();
    cy.get('@pipeline').contains('output', /^Saved$/).should('be.visible');

    // What the worker accepted and stored.
    cy.readSettings()
      .its('exporters')
      .should('have.length', 1)
      .its(0)
      .should('include', { type: 'folder', enabled: true, order: 0 })
      .its('config')
      .should('include', { root: `${out.stack}/nas` });

    cy.visit('/');
    // The dashboard has rendered (its empty state shows) before the banner's absence means anything.
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');
    cy.contains('output', 'Imports are paused').should('not.exist');
    cy.plug('basic');
    cy.contains('li', 'basic').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 30_000 }).should('be.visible');
    cy.waitForJob().should('include', { status: 'success', files_total: 5, files_done: 5, files_failed: 0 });
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);
  });
});
