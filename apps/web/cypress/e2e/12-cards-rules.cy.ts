// A card's rules in the browser (Sprint 6 carry-over, R124): an override set on the Cards page tags
// the card on the dashboard and files its next import; the form refuses a template that cannot
// render, and the API a key the form never offers.
import { byCodePoint } from '../support/code-point.ts';
import type { JobItem } from '../support/commands.ts';
import { BASIC_DATED, BASIC_MEDIA, exportRoot } from '../support/stack.ts';

/** The fixture card `basic` as the worker knows it (a fake card's id is `fake-<dirname>`). */
const BASIC_ID = 'fake-basic';

/** The card's row on the Cards page with its Rules form open. */
function openRules(): void {
  cy.visit('/cards');
  cy.contains('li', BASIC_ID).as('row');
  cy.get('@row').contains('summary', 'Rules').click();
  cy.get('@row').contains('label', 'nas · Folder template').find('input').as('override');
}

describe('cards and rules', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it("tags the card on the dashboard once it has rules, and files its next import by the card's override", () => {
    const out = exportRoot('12-cards-rules-override');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.plug('basic');
    cy.waitForJob().as('first', { type: 'static' }).its('status').should('eq', 'success');
    cy.visit('/');
    cy.contains('li', 'basic').contains('[data-tone="ok"]', 'Safe to remove').should('be.visible');
    cy.contains('li', 'basic').contains('[data-tone]', /^rules$/).should('not.exist');

    openRules();
    // The instance stores no template of its own: it inherits the layout's default.
    cy.get('@override').should('have.attr', 'placeholder', 'inherits: (default)');
    cy.get('@override').type('{{}card}/{{}YYYY}');
    cy.get('@row').contains('button', 'Save').click();
    cy.get('@row').contains('output', /^Saved$/).should('be.visible');
    cy.get('@row').contains('[data-tone]', /^rules$/).should('be.visible');

    cy.visit('/');
    cy.contains('li', 'basic').contains('[data-tone="muted"]', /^rules$/).should('be.visible');

    // Imported again from scratch (its dedupe records forgotten), now by the override.
    cy.apiRequest('DELETE', `/api/volumes/${BASIC_ID}/history`).its('body').should('deep.equal', { deleted: 5 });
    cy.unplug('basic');
    cy.plug('basic');
    cy.get<JobItem>('@first').then((first) => {
      cy.waitForJob({ after: first.id }).should('include', { status: 'success', files_done: 5 });
    });
    cy.task('readTree', `${out.repo}/nas`).should(
      'deep.equal',
      [...BASIC_MEDIA.map((name) => `basic/2026/${name}`), ...BASIC_DATED].toSorted(byCodePoint),
    );
  });

  it('refuses an override template that cannot render in the form, and a key the form never offers through the API (R124)', () => {
    const out = exportRoot('12-cards-rules-refused');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.plug('basic');
    cy.waitForJob().its('status').should('eq', 'success');

    openRules();
    cy.get('@override').type('{{}YYYY');
    cy.get('@row').contains('button', 'Save').click();
    // The alert wraps a plain list (R983): a role on the <ul> itself would take away its list role.
    cy.get('@row')
      .find('[role=alert] > ul')
      .should('be.visible')
      .and('have.text', 'exporter_overrides.nas.folder_template: Unbalanced or malformed token near "{YYYY"');
    cy.get('@row').contains('output', /^Saved$/).should('not.exist');

    // Only `folder_template` is a folder exporter's override (core OVERRIDE_KEYS).
    cy.apiRequest('PATCH', `/api/volumes/${BASIC_ID}`, { rules: { exporter_overrides: { nas: { root: '/x' } } } }, {
      failOnStatusCode: false,
    }).then((res) => {
      expect(res.status).to.eq(400);
      expect(res.body).to.deep.equal({
        errors: [{ path: 'rules', message: 'Override "root" is not allowed for exporter "nas"' }],
      });
    });
    // Neither refusal stored anything: the card still has no rules.
    cy.visit('/cards');
    cy.contains('li', BASIC_ID).contains('[data-tone]', /^rules$/).should('not.exist');
  });
});
