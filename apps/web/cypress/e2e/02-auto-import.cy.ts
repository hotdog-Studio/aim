// Flow 2 (spec "E2E", core flows): plug a card, auto-import with live progress, "Safe to remove",
// then the job in the catalogue with the right counts and the files on disk.
import { exportRoot } from '../support/stack.ts';

const out = exportRoot('02-auto-import');
// The fixture card `basic`: five importable files dated 2026-10-23 (UTC) and two the import ignores.
const DATED = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.ARW', 'DSC00003.JPG', 'MOV00004.MP4'].map(
  (name) => `2026/2026-10-23/${name}`,
);
/** The slow drop-in's wait before each file (R185): about five seconds of `Importing` to watch. */
const SLOW_MS = 1000;

describe('auto-import', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('imports a plugged card with live progress, then shows it safe to remove and in the catalogue', () => {
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    // Second in order, so the job's files settle one a second (R185); it writes its own root.
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: SLOW_MS });
    cy.visit('/');
    cy.contains('Plug in a camera or card reader.').should('be.visible');
    cy.plug('basic');

    cy.contains('li', 'basic').as('card');
    cy.get('@card').contains('[data-tone]', 'Importing').should('be.visible');
    cy.get('@card').find('progress[aria-label="Import of basic"]').should('be.visible');
    // Some but not all files done: the row moves while the job runs.
    cy.get('@card').contains('p', /^copying · [1-4]\/5 · /).should('be.visible');
    cy.get('@card').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 30_000 }).should('be.visible');
    cy.waitForJob().should('include', { status: 'success', files_total: 5, files_done: 5, files_ignored: 2 });
    cy.jobs().should('have.length', 1);

    cy.visit('/jobs');
    // Files: to import / imported / skipped / ignored / failed (R180).
    cy.get('tbody tr').first().as('job');
    cy.get('@job').contains('td', /^basic$/).should('be.visible');
    cy.get('@job').contains('td', /^success$/).should('be.visible');
    cy.get('@job').contains('td', /^5 \/ 5 \/ 0 \/ 2 \/ 0$/).should('be.visible');
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', DATED);
  });
});
