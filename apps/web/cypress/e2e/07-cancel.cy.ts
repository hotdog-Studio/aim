// Flow 7 (spec "E2E", core flows): cancel mid-job keeps the completed files. The job runs the
// slow drop-in alone (R185), so it is still copying when the cancel lands, and its root then holds
// exactly the files the job reports done.
import type { JobItem } from '../support/commands.ts';
import { exportRoot } from '../support/stack.ts';

const out = exportRoot('07-cancel');
const SLOW_ROOT = `${out.repo}/slow`;
/** The slow drop-in's wait before each file: the 20 files of `big` would take 20 s. */
const SLOW_MS = 1000;
/** `copying · 3/20 · 2.1 MB/s · ETA 17 s`, once at least one file is done. */
const COPYING = /^copying · ([1-9]\d*)\/20 · /;

describe('cancel', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('stops the import mid-job on Cancel and keeps the files already copied', () => {
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: SLOW_MS });
    cy.visit('/');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');
    cy.plug('big');

    cy.contains('li', 'big').as('card');
    cy.get('@card').contains('[data-tone]', 'Importing').should('be.visible');
    // The scan reads 20 files' dates first; then the first file lands after SLOW_MS.
    cy.get('@card')
      .contains('p', COPYING, { timeout: 30_000 })
      .invoke('text')
      .then((text) => Number(COPYING.exec(text)?.[1]))
      .as('seen', { type: 'static' })
      .should('be.at.least', 1);
    cy.get('@card').contains('button', 'Cancel').click();
    cy.get('@card').contains('Cancel this import?').should('be.visible');
    cy.get('@card').contains('button', 'Yes, cancel').click();

    cy.waitForJob().as('job', { type: 'static' }).its('status').should('eq', 'cancelled');
    cy.get<number>('@seen').then((seen) => {
      cy.get<JobItem>('@job').its('files_done').should('be.at.least', seen).and('be.below', 20);
    });
    // readTree has nothing to say about a root that is not there: it must be.
    cy.task('exists', SLOW_ROOT).should('equal', true);
    cy.get<JobItem>('@job').then((job) => {
      cy.task<string[]>('readTree', SLOW_ROOT).should('have.length', job.files_done);
    });
    // The card is done with, its note the job's message.
    cy.get('@card').contains('[data-tone="ok"]', 'Safe to remove').should('be.visible');
    cy.get('@card').contains('p', /^Cancelled$/).should('be.visible');
  });
});
