// Flow 3 (spec "E2E", core flows): plug the same card again: zero new files. The spec runs flow
// 2's import itself (R184), then pulls the card and plugs it back in.
import { byCodePoint } from '../support/code-point.ts';
import type { JobItem } from '../support/commands.ts';
import { BASIC_DATED, BASIC_MEDIA, exportRoot } from '../support/stack.ts';

const out = exportRoot('03-reinsert');
/** The slow drop-in's wait before each file (R185): the first job runs for about 1.5 s. */
const SLOW_MS = 300;
/** The importable files as the job's Files tab lists them: their paths on the card. */
const ON_CARD = BASIC_MEDIA.map((name) => `DCIM/100MSDCF/${name}`);

/** The text of each row's `n`-th cell. */
const column = ($rows: JQuery<HTMLElement>, n: number): string[] =>
  $rows.toArray().map((row) => (row as HTMLTableRowElement).cells[n]?.textContent?.trim() ?? '');

describe('re-insert', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('imports nothing the second time, and links each skipped file to the job that imported it', () => {
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: SLOW_MS });
    cy.plug('basic');
    // Straight after the plug the job is still running (the slow drop-in), so this polls it to its end.
    cy.waitForJob()
      .as('first', { type: 'static' })
      .should('include', { status: 'success', files_total: 5, files_done: 5, files_ignored: 2 });
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);

    cy.unplug('basic');
    cy.plug('basic');
    cy.get<JobItem>('@first')
      .then((first) => cy.waitForJob({ after: first.id }))
      .as('second', { type: 'static' })
      .should('include', { status: 'success', files_total: 0, files_done: 0, files_skipped: 5, files_ignored: 2 });
    // Nothing new was written.
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);

    cy.visit('/jobs');
    // Newest first. Files: to import / imported / skipped / ignored / failed (R180).
    cy.get('tbody tr').should('have.length', 2);
    cy.get('tbody tr').first().contains('td', /^0 \/ 0 \/ 5 \/ 2 \/ 0$/).should('be.visible');
    cy.get('tbody tr').last().contains('td', /^5 \/ 5 \/ 0 \/ 2 \/ 0$/).should('be.visible');

    cy.get<JobItem>('@second').then((second) => cy.visit(`/jobs/${second.id}`));
    // "Hide skipped" is on by default: the five tiles are left out of the grid, and the page says so once.
    cy.contains('5 skipped files hidden').should('be.visible');
    cy.contains('No thumbnails to show: every file was skipped.').should('be.visible');
    cy.contains('button', /^Skipped 5$/)
      .click()
      .should('have.attr', 'aria-pressed', 'true');
    // The filtered list: the five files, each skipped as already imported.
    cy.get('tr[id^="file-"]').should(($rows) => {
      expect(column($rows, 0).toSorted(byCodePoint)).to.deep.equal(ON_CARD);
      expect(column($rows, 2)).to.deep.equal(ON_CARD.map(() => 'skipped'));
      expect(column($rows, 3)).to.deep.equal(ON_CARD.map(() => 'already_imported'));
    });

    cy.get('tr[id^="file-"]').first().as('row').contains('summary', 'See details…').click();
    cy.get<JobItem>('@first').then((first) => {
      cy.get('@row')
        .contains('a', `Already imported in job #${first.id}`)
        .should('be.visible')
        .and('have.attr', 'href', `/jobs/${first.id}`)
        .click();
      cy.location('pathname').should('eq', `/jobs/${first.id}`);
      cy.contains('h1', `Job #${first.id}`).should('be.visible');
    });
  });
});
