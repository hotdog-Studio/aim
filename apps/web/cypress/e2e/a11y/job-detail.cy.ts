// Accessibility of a job's page (plan Task 64): a finished job (header, tiles, thumbnails, Settings
// used, files and log) with its destination folder open, the Files tab with the Skipped filter
// pressed and a row's details open, the tree view, a running job's log with Live only lines, and a
// partial job whose Retry failed the keyboard reaches and presses.
import type { JobItem } from '../../support/commands.ts';
import { checkEveryLook, focusOn, tabThroughBothSizes } from '../../support/looks.ts';
import { exportRoot } from '../../support/stack.ts';

/** The slow drop-in's wait before each file in the Live-only test: `basic`'s 5 files take about 20 s. */
const LIVE_SLOW_MS = 4000;
/** How long the Live-only line may take: the rest of `basic`'s copy, `big`'s scan and a 5 s poll, and room to spare. */
const LIVE_ONLY_TIMEOUT_MS = 60_000;

/** The job's page once it has rendered its header. */
function visitJob(job: JobItem): void {
  cy.visit(`/jobs/${job.id}`);
  cy.contains('h1', `Job #${job.id}`).should('be.visible');
}

/** `basic` imported to a folder exporter `nas` under this test's own root; yields the job. */
function importBasic(spec: string): Cypress.Chainable<JobItem> {
  const out = exportRoot(spec);
  cy.addFolderExporter('nas', `${out.stack}/nas`);
  cy.plug('basic');
  return cy.waitForJob().should('include', { status: 'success', files_done: 5 });
}

describe('accessibility: job page', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('a finished job: header, tiles, thumbnails, Settings used, files and log; its destination folder opened by keyboard', () => {
    importBasic('a11y-job-finished').then((job) => {
      visitJob(job);
      // The tab names the job, and the page has one h1 (WCAG 2.4.2).
      cy.title().should('equal', `Job #${job.id} · AIM`);
    });
    cy.get('h1').should('have.length', 1);
    // Four thumbnails and the raw file's plain tile.
    cy.get('section[aria-label="Thumbnails"] a').should('have.length', 5);
    cy.contains('h2', 'Settings used').should('be.visible');
    cy.get('tr[id^="file-"]').should('have.length', 7);
    cy.get('[data-log] li').should('have.length.at.least', 1);
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 30 }).should('include.members', [
      'Open destination folder',
      'DCIM/100MSDCF/DSC00001.JPG',
      'photo DCIM/100MSDCF/DSC00003.ARW',
      // The table scrolls on a phone and holds no control: its region takes the focus instead.
      'Settings used',
      'All 7',
      'Download CSV',
      // Each row's summary names its file, so a list of the controls tells them apart.
      'See details… of DCIM/100MSDCF/DSC00001.JPG',
      'Download log',
    ]);

    cy.contains('button', 'Open destination folder').as('open').focus();
    cy.pressKey('Enter');
    cy.get('@open').should('have.attr', 'aria-expanded', 'true');
    cy.get('input[aria-label="Destination folder"]').should('be.visible');
    checkEveryLook();
  });

  it('the Files tab: the Skipped filter pressed and a row\'s details opened, by keyboard', () => {
    importBasic('a11y-job-skipped').then((first) => {
      // The card forgotten and put in again: its files are at the destination already, so the job lists them skipped (a card with nothing new leaves no job).
      cy.apiRequest('DELETE', '/api/volumes/fake-basic/history').its('status').should('be.oneOf', [200, 204]);
      cy.unplug('basic');
      cy.plug('basic');
      cy.waitForJob({ after: first.id }).should('include', { files_skipped: 5 }).then(visitJob);
    });
    cy.contains('button', 'Skipped 5').as('skipped').focus();
    cy.pressKey('Space');
    cy.get('@skipped').should('have.attr', 'aria-pressed', 'true');
    cy.get('tr[id^="file-"]').should('have.length', 5).first().as('row');
    cy.get('@row').find('summary').then(focusOn);
    cy.pressKey('Enter');
    cy.get('@row').find('details').should('have.attr', 'open');
    cy.get('@row').contains('dt', 'Capture date').should('be.visible');
    checkEveryLook();
  });

  it('the Files tab as a tree', () => {
    importBasic('a11y-job-tree').then(visitJob);
    cy.contains('button', /^Tree$/).as('tree').focus();
    cy.pressKey('Enter');
    cy.get('@tree').should('have.attr', 'aria-pressed', 'true');
    cy.contains('li', /^DCIM\//).should('be.visible');
    checkEveryLook();
  });

  it('a running job whose streamed log lines the stored log never gets: Live only', () => {
    const out = exportRoot('a11y-job-live');
    // One job at a time (R215): `big` cannot start while `basic` runs, however slow the machine,
    // so it is queued until then. The slow drop-in (R185) at 4 s a file makes `basic` take about
    // 20 s, far longer than the setup below (two badge waits, `big`'s detection at the 3 s poll,
    // the page's render), then `big` takes about 80 s, longer than the checks.
    cy.readSettings().then((settings) => {
      cy.apiPut('/api/settings', { ...settings, general: { ...settings.general, max_concurrent_jobs: 1 } })
        .its('body')
        .should('deep.include', { ok: true, reloaded: true });
    });
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: LIVE_SLOW_MS });
    cy.visit('/');
    cy.plug('basic');
    cy.contains('li', 'basic').contains('[data-tone]', 'Importing').should('be.visible');
    cy.plug('big');
    cy.contains('li', 'big').contains('[data-tone]', 'Importing').should('be.visible');
    cy.jobs().then((jobs) => {
      const big = jobs.find((j) => j.volume_id === 'fake-big');
      expect(big?.status, 'the second job, held by max_concurrent_jobs 1 behind the first').to.equal('queued');
      // A line only streamed, as a queue-level one is (58c item i): the page's reads of the stored
      // log find nothing, so the lines `big` logs as it starts stay unstored, then Live only.
      cy.intercept('GET', `/api/jobs/${big?.id}/log*`, []);
      if (big !== undefined) visitJob(big);
    });
    // The header as the page was rendered; the log is live, and `big` starts once `basic` is done:
    // its first lines stream then, and the next 5 s poll marks them Live only.
    cy.get('h1').contains('[data-tone]', /^queued$/).should('be.visible');
    cy.contains('[data-log] li[data-pending]', 'Live only', { timeout: LIVE_ONLY_TIMEOUT_MS }).should('be.visible');
    checkEveryLook();
  });

  it('a partial job: Retry failed reached by Tab and pressed with Enter', () => {
    const out = exportRoot('a11y-job-partial');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.addFolderExporter('backup', `${out.stack}/backup`, { require_mountpoint: true });
    cy.plug('basic');
    cy.waitForJob().as('first', { type: 'static' }).its('status').should('eq', 'partial');
    cy.get<JobItem>('@first').then(visitJob);
    cy.contains('button', 'Retry failed').should('be.enabled');
    // The exporter that failed says so by a mark as well as its red (WCAG 1.4.1).
    cy.get('h1').find('[title^="backup:"]').should('contain.text', '✕').and('contain.text', 'failed');
    cy.get('h1').find('[title^="nas:"]').should('have.text', 'N');
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 30 }).should('include', 'Retry failed');

    cy.readSettings().then((settings) => {
      const exporters = settings.exporters.map((e) =>
        e.id === 'backup' ? { ...e, config: { ...e.config, require_mountpoint: false } } : e,
      );
      cy.saveSettings({ ...settings, exporters });
    });
    cy.contains('button', 'Retry failed').focus();
    cy.pressKey('Enter');
    cy.get<JobItem>('@first').then((first) => {
      cy.waitForJob({ after: first.id }).then((retry) => {
        cy.location('pathname').should('eq', `/jobs/${retry.id}`);
      });
    });
  });
});
