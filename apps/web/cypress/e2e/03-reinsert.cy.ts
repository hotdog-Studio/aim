// Flow 3 (spec "E2E", core flows): plug the same card again: zero new files. The spec runs flow
// 2's import itself (R184), then pulls the card and plugs it back in. A check that finds nothing
// leaves no job (Task w10empty): the card's row says it was checked and the job list does not grow.
import type { JobItem } from '../support/commands.ts';
import { BASIC_DATED, exportRoot } from '../support/stack.ts';

const out = exportRoot('03-reinsert');
/** The slow drop-in's wait before each file (R185): the first job runs for about 1.5 s. */
const SLOW_MS = 300;

describe('re-insert', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('imports nothing the second time, leaves no job, and says on the card that it was checked', () => {
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: SLOW_MS });
    cy.plug('basic');
    // Straight after the plug the job is still running (the slow drop-in), so this polls it to its end.
    cy.waitForJob()
      .as('first', { type: 'static' })
      .should('include', { status: 'success', files_total: 5, files_done: 5, files_ignored: 2 });
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);

    cy.unplug('basic');
    cy.plug('basic');
    // The card is checked at once and has nothing new: its row says so, and it is safe to pull.
    cy.visit('/');
    cy.contains('li', 'basic').as('card');
    cy.get('@card').contains('Checked: nothing new to import').should('be.visible');
    cy.get('@card').contains('0 new files').should('be.visible');
    cy.get('@card').contains('Safe to remove').should('be.visible');
    // Nothing new was written.
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);

    // The check left no job: the list holds the first import alone, and the newest job is still the first.
    cy.visit('/jobs');
    cy.get('tbody tr').should('have.length', 1);
    cy.get('tbody tr').first().contains('td', /^5 \/ 5 \/ 0 \/ 2 \/ 0$/).should('be.visible');
    cy.get<JobItem>('@first').then((first) => cy.jobs().its(0).its('id').should('eq', first.id));
  });
});
