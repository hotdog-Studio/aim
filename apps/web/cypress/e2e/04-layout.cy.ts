// Flow 4 (spec "E2E", core flows): change the layout preset in Settings, plug a new card, and the
// folder tree on disk follows it.
import { exportRoot } from '../support/stack.ts';

const out = exportRoot('04-layout');

describe('layout', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('files the next card by the preset picked and saved in Settings', () => {
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.visit('/settings');
    cy.get('li[aria-label="nas"]').as('nas');
    cy.get('@nas').contains('label', 'Preset').find('select').select('Year / Month');
    // Picking a preset writes its template.
    cy.get('@nas').contains('label', 'Folder template').find('input').should('have.value', '{YYYY}/{MM}');
    cy.contains('h2', 'Pipeline').closest('section').as('pipeline');
    cy.get('@pipeline').contains('button', 'Save').click();
    cy.get('@pipeline').contains('output', /^Saved$/).should('be.visible');
    cy.readSettings()
      .its('exporters')
      .should('have.length', 1)
      .its(0)
      .its('config')
      .should('include', { preset: 'year_month', folder_template: '{YYYY}/{MM}' });

    cy.plug('second-camera');
    cy.waitForJob().should('include', { status: 'success', files_total: 3, files_done: 3 });
    // The drone's photos are dated 2026-10-24.
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', [
      '2026/10/DJI_0001.JPG',
      '2026/10/DJI_0002.JPG',
      '2026/10/DJI_0003.JPG',
    ]);
  });
});
