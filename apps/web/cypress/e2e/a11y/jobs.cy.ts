// Accessibility of the jobs catalogue (plan Task 64): empty, and with rows including a partial job
// (flow 06's unmounted share, R183) and its retry; axe in every look, then every control by Tab.
import type { JobItem } from '../../support/commands.ts';
import { checkEveryLook, tabThroughBothSizes } from '../../support/looks.ts';
import { exportRoot } from '../../support/stack.ts';

/**
 * The first stops of every signed-in page: the skip link, the top bar's links, the bell and Log out, the
 * theme toggle. The bell is named "Notifications" with nothing unread, "Notifications, N unread" otherwise.
 */
const topBar = (bell = 'Notifications'): string[] => [
  'Skip to content',
  'Dashboard',
  'Jobs',
  'Cards',
  'Settings',
  bell,
  'Log out',
  'System',
  'Light',
  'Dark',
];
/** The bell with some entries unread: the count is the notifications' business, not this page's. */
const UNREAD_BELL = /^Notifications, \d+ unread$/;
/**
 * The Filename field's name as axe computes it for an input inside its label: the label's text, then the
 * input's own placeholder (JobFilters.tsx). The two parts are named here so a changed label or
 * placeholder reads as that, not as a doubled word in a pinned string.
 */
const FILENAME_LABEL = 'Filename';
const FILENAME_PLACEHOLDER = 'Filename contains…';
/** The filter form's controls. */
const FILTERS = [
  'Status',
  'Card',
  'Exporter',
  'From',
  'To',
  `${FILENAME_LABEL} ${FILENAME_PLACEHOLDER}`,
  'Apply',
  'Reset',
];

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
    tabThroughBothSizes({ atLeast: 18 }).should('deep.equal', [...topBar(), ...FILTERS]);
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
      // Both jobs ended before the visit, so their entries are unread: the bell says so, and no toast shows.
      tabThroughBothSizes({ atLeast: 21 }).should((stops) => {
        expect(stops[5], 'the bell').to.match(UNREAD_BELL);
        expect(stops.map((s) => (UNREAD_BELL.test(s) ? 'Notifications, N unread' : s)).slice(0, 18)).to.deep.equal([
          ...topBar('Notifications, N unread'),
          ...FILTERS,
        ]);
        expect(stops.slice(18)).to.have.length(3);
        expect(stops[19]).to.equal(`#${first.id}`);
      });
    });
  });
});
