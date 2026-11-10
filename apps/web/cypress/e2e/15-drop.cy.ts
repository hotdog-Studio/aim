// Flow 9 (spec "E2E", core flows): a fixture card copied into the stack's drop folder (`e2e/drop`,
// its `/drop`) settles into a job without DCIM; one more file lands and a second job
// imports only it, counting the rest as skipped without listing them; a file at the drop folder's
// top level imports as its own card, named after the drop folder; a folder holding `.aim-ready` is
// imported on the tick that sees it, however long the settle wait is; a card whose rule says "move"
// has its imported folder moved into the done folder (the stack mounts /drop read-write for it).
import type { JobItem } from '../support/commands.ts';
import { exportRoot } from '../support/stack.ts';

const out = exportRoot('15-drop');
/** The minimums: a folder settles once it has held still 5 s, and an imported one is walked again every 30 s. */
const DROP_TIMES = { drop_settle_s: 5, drop_rescan_s: 30 };
/** The slow drop-in's wait before each file (R185), so the row is seen Importing. */
const SLOW_MS = 2000;
/** The second job waits for the rescan (30 s), then the settle, then its own run. */
const RESCAN_JOB_MS = 120_000;
/** One file of `second-camera` (dated a day after `nodcim`'s clip), dropped flat, under its own name. */
const dji = (n: number, folder: string) => ({
  name: 'second-camera',
  relpath: `DCIM/100DJI/DJI_000${n}.JPG`,
  folder,
  as: `DJI_000${n}.JPG`,
});

describe('drop folder', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('settles a dropped folder into a job, imports a file that lands later on its own, and takes top-level files as the drop folder\'s card', () => {
    cy.readSettings().then((settings) => cy.saveSettings({ ...settings, general: { ...settings.general, ...DROP_TIMES } }));
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: SLOW_MS });
    cy.visit('/');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');

    // A card with no DCIM folder: a drop folder is always scanned whole.
    cy.dropCard({ name: 'nodcim', folder: 'phone' });
    cy.contains('li span', /^phone$/).closest('li').as('row');
    cy.get('@row').contains('p', 'Settling…').should('be.visible');
    // Importing shows up to ~12 s after the drop (the 5 s settle, 2 s walks, 3 s polls): past the default 10 s.
    cy.get('@row').contains('[data-tone]', 'Importing', { timeout: 20_000 }).should('be.visible');
    cy.get('@row').contains('[data-tone="ok"]', 'Imported').should('be.visible');
    cy.get('@row').contains('button', 'Unmount').should('not.exist');
    cy.waitForJob()
      .as('first', { type: 'static' })
      .should('include', { status: 'success', volume_id: 'drop-phone', files_done: 1, files_skipped: 0 });

    // Picked up at the next rescan; the clip already imported is skipped and not listed (R245).
    cy.dropFile(dji(1, 'phone'));
    cy.get<JobItem>('@first')
      .then((first) => cy.waitForJob({ after: first.id, timeout: RESCAN_JOB_MS }))
      .as('second', { type: 'static' })
      .should('include', { status: 'success', volume_id: 'drop-phone', files_done: 1, files_skipped: 1 });
    cy.get<JobItem>('@second').then((second) => cy.visit(`/jobs/${second.id}`));
    cy.contains('span', /^Skipped 1 \(not listed\)$/).should('be.visible');
    cy.get('tr[id^="file-"]').should('have.length', 1).and('contain.text', 'DJI_0001.JPG');

    // The top level's files are the card `drop-`, labelled with the drop folder's name.
    cy.visit('/');
    cy.dropFile(dji(2, ''));
    cy.get<JobItem>('@second')
      .then((second) => cy.waitForJob({ after: second.id }))
      .should('include', { status: 'success', volume_id: 'drop-', files_done: 1 });
    cy.contains('li span', /^drop$/).closest('li').contains('[data-tone="ok"]', 'Imported').should('be.visible');
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', [
      '2026/2026-10-23/REC001.MP4',
      '2026/2026-10-24/DJI_0001.JPG',
      '2026/2026-10-24/DJI_0002.JPG',
    ]);

    // A folder deleted on the sending side leaves the dashboard.
    cy.dropRemove({ folder: 'phone' });
    cy.contains('li span', /^phone$/).should('not.exist');
  });

  it('imports a folder holding .aim-ready at once, with an hour of settle wait, and does not list the marker', () => {
    // Its own export folder: the first case's REC001.MP4 is at `out`'s nas, and the same file there would read as skipped.
    const own = exportRoot('15-drop-marked');
    cy.readSettings().then((settings) => cy.saveSettings({ ...settings, general: { ...settings.general, drop_settle_s: 3600, drop_rescan_s: 30 } }));
    cy.addFolderExporter('nas', `${own.stack}/nas`);
    cy.visit('/');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');

    // The marker arrives with the folder: the first walk sees it, and the 3600 s settle never applies.
    cy.dropCard({ name: 'nodcim', folder: 'marked', marked: true });
    cy.contains('li span', /^marked$/).closest('li').as('row');
    cy.get('@row').contains('[data-tone="ok"]', 'Imported', { timeout: 30_000 }).should('be.visible');
    cy.waitForJob()
      .as('job', { type: 'static' })
      .should('include', { status: 'success', volume_id: 'drop-marked', files_done: 1, files_skipped: 0 });
    cy.get<JobItem>('@job').then((job) => cy.visit(`/jobs/${job.id}`));
    cy.get('tr[id^="file-"]').should('have.length', 1).and('contain.text', 'REC001.MP4').and('not.contain.text', '.aim-ready');
    cy.task('readTree', `${own.repo}/nas`).should('deep.equal', ['2026/2026-10-23/REC001.MP4']);
  });

  it("moves a folder into .aim-done once it is imported, when the card's rule says move, and removes the folder it emptied", () => {
    // Its own export folder, for the same reason.
    const own = exportRoot('15-drop-moved');
    // An hour of settle wait: the folder stays "Settling…" while its rule is set, then Import ▾ imports it at once.
    cy.readSettings().then((settings) => cy.saveSettings({ ...settings, general: { ...settings.general, drop_settle_s: 3600, drop_rescan_s: 30 } }));
    cy.addFolderExporter('nas', `${own.stack}/nas`);
    cy.visit('/');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');

    cy.dropCard({ name: 'nodcim', folder: 'moved' });
    cy.contains('li span', /^moved$/).closest('li').contains('p', 'Settling…').should('be.visible');
    cy.apiRequest('PATCH', '/api/volumes/drop-moved', { rules: { after_import: 'move' } }).its('status').should('eq', 200);
    cy.apiRequest('POST', '/api/devices/drop-moved/import', { exporters: ['nas'] }).its('status').should('eq', 202);
    cy.waitForJob().should('include', { status: 'success', volume_id: 'drop-moved', files_done: 1 });

    // The folder is gone from the dashboard once the step has emptied and removed it; the file is in the done folder.
    cy.contains('li span', /^moved$/).should('not.exist');
    cy.task('readTree', 'e2e/drop').should('deep.equal', ['.aim-done/moved/REC001.MP4']);
    cy.task('readTree', `${own.repo}/nas`).should('deep.equal', ['2026/2026-10-23/REC001.MP4']);
  });
});
