// Flow 5 (spec "E2E", core flows): a second folder exporter, an import, then each exporter's
// results in the job detail and its files on disk.
import type { JobItem } from '../support/commands.ts';
import { BASIC_DATED, exportRoot } from '../support/stack.ts';

const out = exportRoot('05-two-exporters');

describe('two exporters', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('exports every file to both folder exporters and shows the results of each on the job page', () => {
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.addFolderExporter('backup', `${out.stack}/backup`);
    cy.plug('basic');
    cy.waitForJob()
      .as('job', { type: 'static' })
      .should('include', { status: 'success', files_total: 5, files_done: 5, files_failed: 0 });

    cy.get<JobItem>('@job').then((job) => cy.visit(`/jobs/${job.id}`));
    // One chip per instance in the header; its title spells out the exporter's counts.
    for (const name of ['nas', 'backup']) {
      cy.get('h1')
        .find(`[title="${name}: 5 done · 0 skipped · 0 failed"]`)
        .should('be.visible')
        .and('not.have.class', 'text-red-700');
    }
    // And a file's detail has a result from each, in pipeline order.
    cy.contains('tr[id^="file-"]', 'DCIM/100MSDCF/DSC00001.JPG').as('row');
    cy.get('@row').contains('summary', 'See details…').click();
    cy.get('@row').contains('th', 'Exporter').closest('table').find('tbody tr').as('results');
    cy.get('@results').should('have.length', 2);
    cy.get('@results').eq(0).find('td').eq(0).should('have.text', 'nas');
    cy.get('@results').eq(0).find('td').eq(1).should('have.text', 'done');
    cy.get('@results').eq(1).find('td').eq(0).should('have.text', 'backup');
    cy.get('@results').eq(1).find('td').eq(1).should('have.text', 'done');

    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);
    cy.task('readTree', `${out.repo}/backup`).should('deep.equal', BASIC_DATED);
  });
});
