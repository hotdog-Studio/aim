// Showcase: the browser upload (inventory rows 14, 62, 65-67, 70, 74, 75). Rows 63 (drag-over), 64 (hashing), 68, 71 (reconnecting),
// 72 (waiting for the browser) and 76 (kept folders) need a stub or a minute of waiting and are not produced here (see the report).
import { BASIC_PICK } from '../../support/stack.ts';
import { prepare, shoot } from '../../support/showcase.ts';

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
});
