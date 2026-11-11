// Flow 8 (spec "E2E", core flows): pick the `basic` card's files in the Dashboard's upload panel,
// watch the upload's row receive, then the job in the catalogue with the right counts and the files
// on disk; pick them again: nothing new.
import { BASIC_DATED, BASIC_PICK, exportRoot } from '../support/stack.ts';

const out = exportRoot('14-upload');

describe('upload', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('uploads the picked files as a job with a receiving row, then finds nothing new in them', () => {
    // Nothing is sent until the row has been seen receiving.
    cy.holdUpload();
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.visit('/');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');

    cy.contains('button', 'Upload photos…').click();
    cy.contains('h2', 'Upload photos').closest('section').as('panel');
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('p', /^7 files · /).should('be.visible');
    cy.get('@panel').contains('p', /^5 new · 0 already imported · /).should('be.visible');
    cy.get('@panel').contains('button', 'Start upload').should('be.enabled').click();

    // The row names the sending browser (its label is the e2e browser's), its model "Upload".
    cy.contains('li span', /^Upload$/).closest('li').as('row');
    cy.get('@row').contains('[data-tone]', 'Importing').should('be.visible');
    cy.get('@row').contains('p', /^receiving · 0\/5 · /).should('be.visible');
    cy.releaseUpload();

    cy.waitForJob().should('include', { status: 'success', files_done: 5, files_ignored: 2 });
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);
    // An upload's row exists only while its job runs.
    cy.contains('li span', /^Upload$/).should('not.exist');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');

    // The same photos again: the card knows every one of them by its hash.
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('p', /^7 files · /).should('be.visible');
    cy.get('@panel').contains('p', /^0 new · 5 already imported · /).should('be.visible');
    cy.get('@panel').contains('button', 'Start upload').should('be.disabled');
    cy.get('@panel').contains('Nothing new to upload').should('be.visible');
  });

  // SC-09: the upload goes on sending while the user moves between pages. The engine lives in the app layout, so a client-side
  // navigation (no reload) keeps it; the status line under the top bar follows to the other page.
  it('SC-09: keeps sending across a client-side navigation to Jobs: the status line reads Uploading there, and the job finishes while on Jobs', () => {
    const pages = exportRoot('14-upload-pages');
    cy.holdUpload();
    cy.addFolderExporter('nas', `${pages.stack}/nas`);
    cy.visit('/');

    cy.contains('button', 'Upload photos…').click();
    cy.contains('h2', 'Upload photos').closest('section').as('panel');
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('p', /^5 new · 0 already imported · /).should('be.visible');
    cy.get('@panel').contains('button', 'Start upload').should('be.enabled').click();
    cy.contains('li span', /^Upload$/).closest('li').should('be.visible');
    cy.contains('a', /^Uploading · 0\/5 · /).should('be.visible');

    // A mark on this window: a full page load would lose it, a client-side navigation keeps it.
    cy.window().then((win) => {
      (win as unknown as { __aimSameDocument: boolean }).__aimSameDocument = true;
    });
    cy.contains('header nav a', 'Jobs').click();
    cy.location('pathname').should('eq', '/jobs');
    cy.window().should((win) => {
      expect((win as unknown as { __aimSameDocument?: boolean }).__aimSameDocument).to.eq(true);
    });
    // The upload is still receiving, and says so on the other page too.
    cy.contains('a', /^Uploading · 0\/5 · /).should('be.visible');

    cy.releaseUpload();
    cy.waitForJob().should('include', { status: 'success', files_done: 5, files_ignored: 2 });
    cy.location('pathname').should('eq', '/jobs');
    cy.contains('a', /^Uploading/).should('not.exist');
    cy.task('readTree', `${pages.repo}/nas`).should('deep.equal', BASIC_DATED);
  });
});
