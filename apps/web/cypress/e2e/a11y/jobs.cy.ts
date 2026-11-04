// Accessibility of the jobs catalogue (plan Task 64): empty, and with rows including a partial job
// (flow 06's unmounted share, R183) and its retry; axe in every look, then every control by Tab.
import type { JobItem } from '../../support/commands.ts';
import { checkEveryLook, tabThroughBothSizes } from '../../support/looks.ts';
import { exportRoot } from '../../support/stack.ts';

/** The first stops of every signed-in page: the skip link, the top bar's links and Log out, the theme toggle. */
const TOP_BAR = ['Skip to content', 'Dashboard', 'Jobs', 'Cards', 'Settings', 'Log out', 'System', 'Light', 'Dark'];
/** The filter form's controls. axe names the empty Filename field after its label and its placeholder. */
const FILTERS = ['Status', 'Card', 'Exporter', 'From', 'To', 'Filename Filename contains…', 'Apply', 'Reset'];

describe('accessibility: jobs', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('/jobs, empty', () => {
    cy.visit('/jobs');
    cy.contains('h1', 'Jobs').should('be.visible');
    cy.contains('p', 'No imports yet').should('be.visible');
    cy.title().should('equal', 'Jobs · AIM');
    cy.get('h1').should('have.length', 1);
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 17 }).should('deep.equal', [...TOP_BAR, ...FILTERS]);
  });

  it('/jobs with a partial job and the retry that succeeded', () => {
    const out = exportRoot('a11y-jobs');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.addFolderExporter('backup', `${out.stack}/backup`, { require_mountpoint: true });
    cy.plug('basic');
    cy.waitForJob().as('first', { type: 'static' }).its('status').should('eq', 'partial');
    // The share is back, and the failed files go again.
    cy.readSettings().then((settings) => {
      const exporters = settings.exporters.map((e) =>
        e.id === 'backup' ? { ...e, config: { ...e.config, require_mountpoint: false } } : e,
      );
      cy.saveSettings({ ...settings, exporters });
    });
    cy.get<JobItem>('@first').then((first) => {
      cy.apiRequest('POST', `/api/jobs/${first.id}/retry`).its('status').should('eq', 202);
      cy.waitForJob({ after: first.id }).should('include', { status: 'success', retry_of: first.id });
    });

    cy.visit('/jobs');
    cy.get('tbody tr').should('have.length', 2);
    cy.get('tbody tr').first().contains('div', /^retry of #\d+$/).should('be.visible');
    cy.get('tbody tr').last().contains('[data-tone]', /^partial$/).should('be.visible');
    checkEveryLook();
    // After the filters: each row's date, linking to its job, and the retry's note to the job it retried.
    cy.get<JobItem>('@first').then((first) => {
      tabThroughBothSizes({ atLeast: 20 }).should((stops) => {
        expect(stops.slice(0, 17)).to.deep.equal([...TOP_BAR, ...FILTERS]);
        expect(stops.slice(17)).to.have.length(3);
        expect(stops[18]).to.equal(`#${first.id}`);
      });
    });
  });
});
