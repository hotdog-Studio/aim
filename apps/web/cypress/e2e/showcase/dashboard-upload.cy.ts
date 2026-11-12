// Showcase: the browser upload (inventory rows 14, 62, 63, 65-71, 73-75). Rows 64 (hashing), 72 (waiting for the browser) and 76
// (kept folders) are not produced (see the report).
import { BASIC_PICK } from '../../support/stack.ts';
import { cardRow, insert, prepare, setGeneral, shoot, showcaseRoot } from '../../support/showcase.ts';

/** The panel, opened as a person does. */
function openPanel(): void {
  cy.visit('/');
  cy.contains('button', 'Upload photos…').click();
  cy.contains('h2', 'Upload photos').closest('section').as('panel');
}

describe('showcase: dashboard upload', () => {
  beforeEach(() => {
    prepare('upload');
  });

  it('the panel open with nothing picked', () => {
    openPanel();
    cy.get('@panel').contains('Nothing picked yet.').should('be.visible');
    cy.get('@panel').contains('button', 'Start upload').should('be.disabled');
    shoot('dashboard-upload/panel-empty', { base: true });
  });

  it('the files checked', () => {
    openPanel();
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('p', /^5 new · 0 already imported · /).should('be.visible');
    cy.get('@panel').contains('2 ignored: hidden files, or types the import list leaves out').should('be.visible');
    shoot('dashboard-upload/panel-checked');
  });

  it('the exporters menu open', () => {
    openPanel();
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('p', /^5 new · /).should('be.visible');
    cy.get('@panel').contains('button', 'change').click();
    cy.get('@panel').contains('label', 'nas').find('input[type=checkbox]').should('be.checked');
    shoot('dashboard-upload/panel-exporters-menu');
  });

  it('an upload receiving, and its status line on another page', () => {
    cy.holdUpload();
    openPanel();
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('button', 'Start upload').click();
    cy.contains('li span', /^Upload$/).closest('li').contains('p', /^receiving · 0\/5 · /).should('be.visible');
    cy.get('@panel').contains('p', /^Uploading · 0\/5 · /).should('be.visible');
    shoot('dashboard-upload/receiving');
    cy.contains('a', 'Jobs').click();
    cy.contains('a', /^Uploading · 0\/5 · /).should('be.visible');
    shoot('jobs/upload-status-line');
    cy.releaseUpload();
    cy.waitForJob({ timeout: 120_000 }).its('status').should('eq', 'success');
  });

  it('an upload sent, and the same files checked again', () => {
    openPanel();
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('button', 'Start upload').click();
    cy.get('@panel').contains('Upload sent.', { timeout: 120_000 }).should('be.visible');
    shoot('dashboard-upload/sent');
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('p', /^0 new · /).should('be.visible');
    shoot('dashboard-upload/nothing-new');
  });

  it('files dragged over the panel: the ring', () => {
    openPanel();
    cy.window()
      .then((win) => {
        const transfer = new win.DataTransfer();
        transfer.items.add(new win.File(['x'], 'IMG_0001.JPG', { type: 'image/jpeg' }));
        return transfer;
      })
      .then((dataTransfer) => cy.get('@panel').trigger('dragover', { dataTransfer }));
    cy.get('@panel').should('have.class', 'ring-blue-600');
    shoot('dashboard-upload/drag-over');
  });

  it('a check the server refused: "Try again"', () => {
    cy.intercept('POST', '/api/uploads/check', { statusCode: 500, body: { error: 'The check could not run' } });
    openPanel();
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('button', 'Try again').should('be.visible');
    shoot('dashboard-upload/check-refused');
  });

  it('an upload queued behind other imports', () => {
    const out = showcaseRoot('upload');
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: 2000 });
    setGeneral({ max_concurrent_jobs: 1 });
    insert('big');
    openPanel();
    cardRow('big').contains('[data-tone]', 'Importing', { timeout: 40_000 }).should('be.visible');
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('button', 'Start upload').click();
    cy.get('@panel').contains('Queued behind other imports').should('be.visible');
    shoot('dashboard-upload/queued');
  });

  it('an upload that cannot reach AIM: reconnecting', () => {
    cy.intercept('PUT', /\/api\/uploads\/\d+\/files\/\d+$/, { forceNetworkError: true });
    openPanel();
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('button', 'Start upload').click();
    cy.get('@panel').find('output', { timeout: 60_000 }).should('be.visible');
    shoot('dashboard-upload/reconnecting');
  });

  it('a page reloaded mid-upload offers to resume', () => {
    cy.holdUpload();
    openPanel();
    cy.uploadFiles(BASIC_PICK);
    cy.get('@panel').contains('button', 'Start upload').click();
    cy.contains('li span', /^Upload$/).closest('li').contains('p', /^receiving · /).should('be.visible');
    cy.reload();
    cy.contains('button', 'Upload photos…').click();
    cy.contains('Pick the same photos again to resume').should('be.visible');
    shoot('dashboard-upload/resume-prompt');
  });
});
