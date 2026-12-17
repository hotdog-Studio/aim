// Showcase: the job page (inventory rows 84-103: every state of the page, and every reason a file can carry that a stack can produce).
// Row 104 (no settings snapshot) cannot be produced on a fresh database (see the report).
import type { JobItem } from '../../support/commands.ts';
import { BASIC_PICK, type ExportRoot } from '../../support/stack.ts';
import { addDemo, addTransform, dropFileInto, dropInto, eject, insert, prepare, seed, shoot, showcaseRoot, visitJob } from '../../support/showcase.ts';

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
    // The fixture card's capture date is fixed, so it shows (a seeded job's would move with the day and stays masked).
    shoot('job-page/success', { base: true, unmask: ['[data-capture]'] });
    cy.contains('button', 'Open destination folder').click();
    cy.get('input[aria-label="Destination folder"]').should('be.visible');
    shoot('job-page/destination-open');
  });

  it('the Files tab: Skipped pressed and a row opened, already at the destination', () => {
    prepare('job');
    cy.visit('/');
    importBasic().then((first) => {
      // The card forgotten and put in again: its files are at the destination already (a card with nothing new leaves no job).
      cy.apiRequest('DELETE', '/api/volumes/demo-basic/history').its('status').should('be.oneOf', [200, 204]);
      cy.contains('li', 'basic').contains('Safe to remove').should('be.visible');
      eject('basic');
      cy.contains('li', 'basic').should('not.exist');
      insert('basic');
      cy.waitForJob({ after: first.id }).should('include', { files_skipped: 5 }).then((job) => visitJob(job.id));
    });
    cy.contains('button', 'Skipped 5').click();
    cy.get('tr[id^="file-"]').should('have.length', 5).first().find('summary').click();
    cy.get('tr[id^="file-"]').first().contains('at_destination').should('be.visible');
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

  // Seeded: how many files a real cancel had copied depends on timing, so a real one would differ in every picture. The prompt that
  // starts a cancel is shot on the Dashboard (dashboard/card-cancel-prompt).
  it('a cancelled job', () => {
    prepare('job');
    seed({ jobs: [{ volume: 'seed-a', status: 'cancelled', count: 1, files: 4 }] });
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

  // What the app calls a suspicious date (apps/worker/src/dates.ts): a capture date before 2001 that it could still use (an EXIF date, or a file
  // time from 1990). `noexif` is no example: its 1970 time is "no usable date" and the file goes to the Unsorted folder with no date at all. The
  // same card with its file time set to 1999 has a usable date the app flags.
  it('suspicious dates under the tiles', () => {
    prepare('job');
    insert({ name: 'noexif', mtime: '1999-06-15T12:00:00Z' });
    cy.waitForJob().then((job) => visitJob(job.id));
    cy.contains('p', '1 file has a suspicious date').should('be.visible');
    // The header's capture range and the row's capture date both read the date the file was filed under: 1999-06-15, a fixed date here.
    cy.contains('captured').find('[data-capture]').should('have.text', '1999-06-15');
    cy.get('tr[id^="file-"] summary').click();
    cy.contains('dt', 'Capture date').next('dd').should('contain.text', '1999-06-15');
    shoot('job-page/suspicious-dates', { unmask: ['[data-capture]'] });
  });

  it('60 thumbnails and the rest as the strip scrolls', () => {
    prepare('job');
    insert('many');
    cy.waitForJob({ timeout: 180_000 }).should('include', { status: 'success' }).then((job) => visitJob(job.id));
    cy.get('section[aria-label="Thumbnails"]').as('strip').find('li').should('have.length.at.least', 60);
    // The 61st tile loads when the strip's end scrolls into view (R170); a full-page picture would scroll it in during the first look only.
    cy.get('@strip').find('li').eq(59).scrollIntoView();
    cy.get('@strip').find('li').should('have.length', 61);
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

  it('a job queued behind another, with a log line only the stream has', () => {
    const out = prepare('job', { general: { max_concurrent_jobs: 1 } });
    out.then((root) => cy.addExporter('slow-exporter', 'slow', { root: `${root.stack}/slow`, delay_ms: 4000 }));
    cy.visit('/');
    insert('basic');
    cy.contains('li', 'basic').contains('[data-tone]', 'Importing').should('be.visible');
    insert('big');
    cy.contains('li', 'big').contains('[data-tone]', 'Importing').should('be.visible');
    cy.jobs().then((jobs) => {
      const big = jobs.find((j) => j.volume_id === 'demo-big');
      expect(big?.status, 'held by max_concurrent_jobs 1 behind the first').to.equal('queued');
      cy.intercept('GET', `/api/jobs/${big?.id}/log*`, []);
      if (big !== undefined) visitJob(big.id);
    });
    cy.get('h1').contains('[data-tone]', /^queued$/).should('be.visible');
    cy.contains('[data-log] li[data-pending]', 'Live only', { timeout: 90_000 }).should('be.visible');
    shoot('job-page/live-only');
  });

  it('the Files filters: Ignored, then Imported pressed', () => {
    prepare('job');
    importBasic().then((job) => visitJob(job.id));
    cy.contains('button', /^Ignored \d+/).click();
    cy.contains('button', /^Ignored \d+/).should('have.attr', 'aria-pressed', 'true');
    shoot('job-page/files-filter-ignored');
    cy.contains('button', /^Imported \d+/).click();
    cy.contains('button', /^Imported \d+/).should('have.attr', 'aria-pressed', 'true');
    shoot('job-page/files-filter-imported');
  });

  it('the Files filter: Partial pressed on a partial job', () => {
    addBackup(prepare('job'));
    insert('basic');
    cy.waitForJob().its('status').should('eq', 'partial');
    visitNewest();
    cy.contains('button', /^Partial \d+/).click();
    cy.contains('button', /^Partial \d+/).should('have.attr', 'aria-pressed', 'true');
    shoot('job-page/files-filter-partial');
  });

  it('a drop job: "Listed N" and "Skipped 1 (not listed)"', () => {
    prepare('job', { sources: ['inbox'], general: { drop_rescan_s: 30 } });
    cy.visit('/');
    dropInto('inbox', 'nodcim', 'phone');
    cy.waitForJob({ timeout: 120_000 }).as('first', { type: 'static' }).its('status').should('eq', 'success');
    dropFileInto('inbox', 'second-camera', 'DCIM/100DJI/DJI_0001.JPG', 'phone', 'DJI_0001.JPG');
    cy.get<JobItem>('@first')
      .then((first) => cy.waitForJob({ after: first.id, timeout: 240_000 }))
      .then((second) => visitJob(second.id));
    cy.contains('span', /^Skipped 1 \(not listed\)$/).should('be.visible');
    shoot('job-page/drop-listed');
  });

  it('the reasons a file was not copied: a sidecar pair, and duplicate names', () => {
    prepare('job');
    insert('pair-sidecar');
    cy.waitForJob().then((job) => visitJob(job.id));
    cy.get('tr[id^="file-"] summary').each(($s) => cy.wrap($s).click());
    cy.contains(/sidecar/i).should('be.visible');
    shoot('job-page/reasons-sidecar');
    insert('dupes');
    cy.jobs().its(0).its('id').then((last) => cy.waitForJob({ after: last }).then((job) => visitJob(job.id)));
    cy.get('tr[id^="file-"] summary').each(($s) => cy.wrap($s).click());
    shoot('job-page/reasons-dupes');
  });

  it('the log still loading', () => {
    prepare('job');
    importBasic().then((job) => {
      cy.intercept('GET', `/api/jobs/${job.id}/log*`, { delay: 120_000, body: [] });
      visitJob(job.id);
    });
    cy.contains('Loading…').should('be.visible');
    shoot('job-page/log-loading', { loading: true });
  });

  /**
   * The newest job's page, its file rows' details all open, and `reason` shown in the Reason column. "Hide skipped"
   * is unchecked first: several reasons (at_destination, not_taken) are those of skipped files, which the page hides by default.
   */
  function openReasons(reason: string): void {
    visitNewest();
    cy.contains('label', 'Hide skipped').find('input[type=checkbox]').uncheck();
    cy.contains('tr[id^="file-"]', reason).should('be.visible');
    cy.get('tr[id^="file-"] summary').each(($s) => cy.wrap($s).click());
  }

  it('the reason "support": a card with support files', () => {
    prepare('job');
    insert('sony-xavc');
    cy.waitForJob().its('status').should('be.oneOf', ['success', 'partial']);
    openReasons('support');
    shoot('job-page/reasons-support');
  });

  it('the reason "at_destination": the files are already where they would go', () => {
    prepare('job');
    cy.visit('/');
    importBasic().then((first) => {
      // The card forgotten and put in again: nothing remembers it, but its files are in the destination already.
      cy.apiRequest('DELETE', '/api/volumes/demo-basic/history').its('status').should('be.oneOf', [200, 204]);
      cy.contains('li', 'basic').contains('Safe to remove').should('be.visible');
      eject('basic');
      cy.contains('li', 'basic').should('not.exist');
      insert('basic');
      cy.waitForJob({ after: first.id }).should('include', { files_skipped: 5 });
    });
    openReasons('at_destination');
    shoot('job-page/reasons-at-destination');
  });

  it('the reason "not_taken": no exporter of the job takes the kind of file', () => {
    prepare('job', { folder: false });
    addDemo('exporters', 'immich');
    insert('zoom-recorder');
    cy.waitForJob().its('status').should('be.oneOf', ['success', 'partial']);
    openReasons('not_taken');
    cy.contains('No exporter of this job takes this kind of file.').should('be.visible');
    shoot('job-page/reasons-not-taken');
  });

  it('the reason "not_received": an upload that went on without its files', () => {
    cy.holdUpload();
    prepare('job');
    cy.visit('/');
    cy.contains('button', 'Upload photos…').click();
    cy.contains('h2', 'Upload photos').closest('section').as('panel');
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('button', 'Start upload').click();
    cy.contains('li span', /^Upload$/).closest('li').contains('p', /^receiving · /).should('be.visible');
    cy.get('@panel').contains('button', 'Import what arrived').click();
    cy.releaseUpload();
    cy.waitForJob({ timeout: 120_000 }).its('status').should('be.oneOf', ['success', 'partial', 'failed']);
    openReasons('not_received');
    shoot('job-page/reasons-not-received');
  });

  // How many files had been copied when the card was pulled depends on timing: the counts differ from run to run, the reason does not.
  it('the reason "read_error": the card was pulled mid-copy', () => {
    const out = prepare('job');
    out.then((root) => cy.addExporter('slow-exporter', 'slow', { root: `${root.stack}/slow`, delay_ms: 2000 }));
    cy.visit('/');
    insert('big');
    cy.contains('li', 'big').contains('p', /^copying · /, { timeout: 40_000 }).should('be.visible');
    eject('big');
    cy.waitForJob().its('status').should('be.oneOf', ['failed', 'partial']);
    openReasons('read_error');
    shoot('job-page/reasons-read-error', { blackout: ['dl.flex-wrap > div > dd'] });
  });

  it('the reason "merged": a timelapse that replaced its frames with one video', () => {
    prepare('job');
    // With "keep original" off the grouped frames are dropped for the merged file, and each frame's row says so.
    addDemo('transforms', 'timelapse', { keep_original: false });
    insert({ name: 'brackets', from: 'demo' });
    cy.waitForJob({ timeout: 300_000 }).its('status').should('be.oneOf', ['success', 'partial']);
    openReasons('merged');
    // In the Files table's scroll box: present, though the box may clip it, and the picture shows the open row.
    cy.contains('Merged into').should('exist');
    shoot('job-page/reasons-merged');
  });
});
