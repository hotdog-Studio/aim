// Showcase: the job page (inventory rows 84-87, 89-99, 103). Rows 88 (queued then running with "Live only"), 100-102 and 104 are not
// produced here (see the report).
import type { JobItem } from '../../support/commands.ts';
import type { ExportRoot } from '../../support/stack.ts';
import { addDemo, addTransform, eject, insert, prepare, seed, shoot, showcaseRoot, visitJob } from '../../support/showcase.ts';

const WEB_BASE = 'https://photos.example.test/';
const BUILT_IN = ['proxy', 'heif', 'preview', 'share', 'stamp', 'timelapse', 'hdr', 'panorama', 'focus'];

/** `basic` imported to the folder exporter; yields the job. */
function importBasic(): Cypress.Chainable<JobItem> {
  insert('basic');
  return cy.waitForJob().should('include', { status: 'success', files_done: 5 });
}

/** A folder exporter `backup` that refuses (its root is not a mount point): the next import ends partial. */
function addBackup(root: Cypress.Chainable<ExportRoot>): void {
  root.then((r) => cy.addFolderExporter('backup', `${r.stack}/backup`, { require_mountpoint: true }));
}

/** A slow exporter, so a card is seen mid-copy. */
function addSlow(root: Cypress.Chainable<ExportRoot>): void {
  root.then((r) => cy.addExporter('slow-exporter', 'slow', { root: `${r.stack}/slow`, delay_ms: 2000 }));
}

/** The newest job's page. */
function visitNewest(): void {
  cy.jobs().then((jobs) => visitJob(jobs[0]!.id));
}

describe('showcase: job page', () => {
  it('a finished job, and its destination folder open', () => {
    prepare('job');
    importBasic().then((job) => visitJob(job.id));
    cy.get('section[aria-label="Thumbnails"] a').should('have.length', 5);
    cy.contains('h2', 'Settings used').should('be.visible');
    shoot('job-page/success', { base: true });
    cy.contains('button', 'Open destination folder').click();
    cy.get('input[aria-label="Destination folder"]').should('be.visible');
    shoot('job-page/destination-open');
  });

  it('the Files tab: Skipped pressed and a row opened, already imported', () => {
    prepare('job');
    cy.visit('/');
    importBasic().then((first) => {
      cy.contains('li', 'basic').contains('Safe to remove').should('be.visible');
      eject('basic');
      cy.contains('li', 'basic').should('not.exist');
      insert('basic');
      cy.waitForJob({ after: first.id }).should('include', { files_skipped: 5 }).then((job) => visitJob(job.id));
    });
    cy.contains('button', 'Skipped 5').click();
    cy.get('tr[id^="file-"]').should('have.length', 5).first().find('summary').click();
    cy.contains('a', /^Already imported in job #\d+$/).should('be.visible');
    shoot('job-page/files-skipped-details');
  });

  it('the Files tab as a tree', () => {
    prepare('job');
    importBasic().then((job) => visitJob(job.id));
    cy.contains('button', /^Tree$/).click();
    cy.contains('li', /^DCIM\//).should('be.visible');
    shoot('job-page/files-tree');
  });

  it('a partial job: an exporter failed, Retry failed on', () => {
    addBackup(prepare('job'));
    insert('basic');
    cy.waitForJob().its('status').should('eq', 'partial');
    visitNewest();
    cy.contains('button', 'Retry failed').should('be.enabled');
    cy.get('h1').find('[title^="backup:"]').should('contain.text', 'failed');
    shoot('job-page/partial-retry');
  });

  it('a retry: "retry of #N"', () => {
    addBackup(prepare('job'));
    insert('basic');
    cy.waitForJob().as('first', { type: 'static' }).its('status').should('eq', 'partial');
    cy.readSettings().then((settings) => {
      const exporters = settings.exporters.map((e) => (e.id === 'backup' ? { ...e, config: { ...e.config, require_mountpoint: false } } : e));
      cy.saveSettings({ ...settings, exporters });
    });
    cy.get<JobItem>('@first').then((first) => {
      cy.apiRequest('POST', `/api/jobs/${first.id}/retry`).its('status').should('eq', 202);
      cy.waitForJob({ after: first.id }).should('include', { retry_of: first.id }).then((retry) => visitJob(retry.id));
    });
    cy.contains('retry of').should('be.visible');
    shoot('job-page/retry-of');
  });

  it('a job partial from a transform alone: Retry off, with its reason', () => {
    prepare('job');
    addTransform('flaky-transform', 'flaky', ['photo']);
    insert('basic');
    cy.waitForJob().should('include', { status: 'partial', files_failed: 0 }).then((job) => visitJob(job.id));
    cy.contains('button', 'Retry failed').should('be.disabled').and('have.attr', 'title', 'No failed or partial files to retry');
    shoot('job-page/partial-transform-only');
  });

  it('a job failed with "Device removed"', () => {
    prepare('job');
    seed({ jobs: [{ volume: 'seed-a', status: 'failed', count: 1, files: 4, message: 'Device removed' }] });
    visitNewest();
    cy.contains('Device removed').should('be.visible');
    shoot('job-page/failed-device-removed');
  });

  it('a card pulled mid-copy', () => {
    addSlow(prepare('job'));
    cy.visit('/');
    insert('big');
    cy.contains('li', 'big').contains('p', /^copying · /, { timeout: 40_000 }).should('be.visible');
    eject('big');
    cy.waitForJob().its('status').should('be.oneOf', ['failed', 'partial']);
    visitNewest();
    shoot('job-page/card-pulled-mid-copy');
  });

  it('a cancelled job', () => {
    addSlow(prepare('job'));
    cy.visit('/');
    insert('big');
    cy.contains('li', 'big').contains('p', /^copying · /, { timeout: 40_000 }).should('be.visible');
    cy.contains('li', 'big').contains('button', 'Cancel').click();
    cy.contains('li', 'big').contains('button', 'Yes, cancel').click();
    cy.waitForJob().its('status').should('eq', 'cancelled');
    visitNewest();
    cy.get('h1').contains('[data-tone]', /^cancelled$/).should('be.visible');
    shoot('job-page/cancelled');
  });

  it('a job interrupted by a restart', () => {
    prepare('job');
    seed({ jobs: [{ volume: 'seed-a', status: 'interrupted', count: 1, files: 4 }] });
    visitNewest();
    cy.get('h1').should('contain.text', 'seed-a');
    cy.contains('interrupted').should('be.visible');
    shoot('job-page/interrupted');
  });

  it('suspicious dates under the tiles', () => {
    prepare('job');
    insert('noexif');
    cy.waitForJob().then((job) => visitJob(job.id));
    cy.contains(/suspicious date/i).should('be.visible');
    shoot('job-page/suspicious-dates');
  });

  it('60 thumbnails and the rest as the strip scrolls', () => {
    prepare('job');
    insert('many');
    cy.waitForJob({ timeout: 180_000 }).should('include', { status: 'success' }).then((job) => visitJob(job.id));
    cy.get('section[aria-label="Thumbnails"] li').should('have.length.at.least', 60);
    shoot('job-page/many-thumbnails');
  });

  it('derived results with web-address links', () => {
    const out = showcaseRoot('job');
    prepare('job', { folder: false });
    cy.addFolderExporter('nas', `${out.stack}/nas`, { folder_template: '{variant}/{YYYY}/{YYYY}-{MM}-{DD}' });
    cy.addExporter('url-exporter', 'web', { base: WEB_BASE });
    addTransform('proxy-transform', 'proxy', ['video']);
    insert('basic');
    cy.waitForJob().should('include', { status: 'success', files_done: 5 }).then((job) => visitJob(job.id));
    cy.contains('tr[id^="file-"]', 'MOV00004.MP4').contains('summary', 'See details…').click();
    cy.get('a[href^="https://"]').should('have.length', 2);
    shoot('job-page/derived-links');
  });

  it('the log empty', () => {
    prepare('job');
    importBasic().then((job) => {
      cy.intercept('GET', `/api/jobs/${job.id}/log*`, []);
      visitJob(job.id);
    });
    shoot('job-page/log-empty');
  });

  it('real thumbnails and video frames (the holiday card)', () => {
    prepare('job');
    addDemo('transforms', 'proxy');
    insert({ name: 'holiday', from: 'demo' });
    cy.waitForJob({ timeout: 240_000 }).its('status').should('be.oneOf', ['success', 'partial']);
    visitNewest();
    cy.get('section[aria-label="Thumbnails"] a').should('have.length.at.least', 20);
    shoot('job-page/holiday-thumbnails');
  });

  it("each built-in transform's variants (the brackets card)", () => {
    prepare('job');
    for (const id of BUILT_IN) addDemo('transforms', id);
    insert({ name: 'brackets', from: 'demo' });
    cy.waitForJob({ timeout: 900_000 }).its('status').should('be.oneOf', ['success', 'partial']);
    visitNewest();
    cy.get('section[aria-label="Thumbnails"] a').should('have.length.at.least', 1);
    shoot('job-page/brackets-variants');
  });
});
