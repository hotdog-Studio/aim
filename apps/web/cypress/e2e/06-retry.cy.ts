// Flow 6 (spec "E2E", core flows): a failed exporter goes red, then "Retry failed" succeeds once
// the fault is gone. The fault is the real-world one of an unmounted NAS share (R183): `backup`
// requires its root to be a mountpoint, which a folder under /import is not.
import type { JobItem } from '../support/commands.ts';
import { BASIC_DATED, exportRoot } from '../support/stack.ts';

const out = exportRoot('06-retry');
const BACKUP_ROOT = `${out.repo}/backup`;

describe('retry', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('shows the failed exporter red on a partial job, then retries its files once the fault is cleared', () => {
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.addFolderExporter('backup', `${out.stack}/backup`, { require_mountpoint: true });
    cy.plug('basic');
    cy.waitForJob()
      .as('first', { type: 'static' })
      .should('include', { status: 'partial', files_done: 0, files_partial: 5 });
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);
    // The root was created before the mountpoint check refused it; nothing landed there.
    cy.task('exists', BACKUP_ROOT).should('equal', true);
    cy.task('readTree', BACKUP_ROOT).should('deep.equal', []);

    cy.visit('/jobs');
    cy.get('tbody tr').first().as('job');
    cy.get('@job').contains('td', /^partial$/).should('be.visible');
    cy.get('@job')
      .find('[title^="backup:"]')
      .should('have.class', 'text-red-700')
      .and('have.attr', 'title', 'backup: 0 done · 0 skipped · 5 failed');
    cy.get('@job').find('[title^="nas:"]').should('not.have.class', 'text-red-700');

    // The share is back: planRetry reads the settings in force when the retry runs.
    cy.readSettings().then((settings) => {
      const exporters = settings.exporters.map((e) =>
        e.id === 'backup' ? { ...e, config: { ...e.config, require_mountpoint: false } } : e,
      );
      cy.apiPut('/api/settings', { ...settings, exporters })
        .its('body')
        .should('deep.include', { ok: true, reloaded: true });
    });
    cy.get<JobItem>('@first').then((first) => cy.visit(`/jobs/${first.id}`));
    cy.contains('button', 'Retry failed').should('be.enabled').click();
    cy.get<JobItem>('@first')
      .then((first) => cy.waitForJob({ after: first.id }).should('include', { retry_of: first.id }))
      .as('retry', { type: 'static' })
      .should('include', { status: 'success', files_done: 5, files_failed: 0, files_partial: 0 });
    // The page moved on to the new job.
    cy.get<JobItem>('@retry').then((retry) => cy.location('pathname').should('eq', `/jobs/${retry.id}`));
    cy.task('readTree', BACKUP_ROOT).should('deep.equal', BASIC_DATED);

    cy.visit('/jobs');
    cy.get('tbody tr').should('have.length', 2);
    cy.get('tbody tr').first().contains('td', /^success$/).should('be.visible');
    cy.get<JobItem>('@first').then((first) => {
      cy.get('tbody tr')
        .first()
        .contains('div', `retry of #${first.id}`)
        .find('a')
        .should('have.attr', 'href', `/jobs/${first.id}`);
    });
  });
});
