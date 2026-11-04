// The dashboard in the browser (Sprint 2, 4 and 5 carry-overs): a card imported by hand with auto-
// import off and its exporters narrowed (the import override), two cards importing at once, and the
// status strip fed by the worker's health, live.
import type { JobItem } from '../support/commands.ts';
import { BASIC_DATED, exportRoot } from '../support/stack.ts';

/** The second-camera card's three drone photos under the default layout. */
const DRONE_DATED = ['2026/2026-10-24/DJI_0001.JPG', '2026/2026-10-24/DJI_0002.JPG', '2026/2026-10-24/DJI_0003.JPG'];

/** Whether the two jobs ran at the same time for a while. */
function overlap(a: JobItem, b: JobItem): boolean {
  const span = (j: JobItem) => [Date.parse(j.started_at ?? ''), Date.parse(j.finished_at ?? '')];
  const [aStart, aEnd] = span(a);
  const [bStart, bEnd] = span(b);
  return aStart < bEnd && bStart < aEnd;
}

describe('dashboard', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('imports a card by hand with auto-import off, to the one exporter left checked (the import override)', () => {
    const out = exportRoot('13-dashboard-override');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.addFolderExporter('backup', `${out.stack}/backup`);
    cy.visit('/');
    cy.contains('label', 'Auto-import').find('input').as('auto').uncheck();
    cy.get('@auto').should('not.be.checked').and('be.enabled'); // saved
    cy.readSettings().its('general.auto_import').should('equal', false);

    cy.intercept('POST', '/api/devices/fake-basic/import').as('import');
    cy.plug('basic');
    cy.contains('li', 'basic').as('card');
    cy.get('@card').contains('[data-tone]', /^Waiting$/).should('be.visible');
    cy.get('@card').contains('p', 'Auto-import is off').should('be.visible');
    cy.get('@card').contains('button', 'Import ▾').click();
    cy.get('@card').contains('label', 'backup').find('input').uncheck();
    cy.get('@card').contains('button', /^Import$/).click();
    cy.wait('@import').then(({ request, response }) => {
      expect(request.body).to.deep.equal({ exporters: ['nas'] });
      expect(response?.statusCode).to.be.within(200, 299);
    });

    cy.waitForJob().should('include', { status: 'success', trigger: 'manual', exporters: '["nas"]', files_done: 5 });
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);
    cy.task('exists', `${out.repo}/backup`).should('equal', false);
  });

  it('imports two cards at once, both to the end', () => {
    const out = exportRoot('13-dashboard-two-cards');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    // Each job then lasts a second or two (R185), so the two run side by side.
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: 500 });
    cy.visit('/');
    cy.plug('basic');
    cy.plug('second-camera');
    for (const card of ['basic', 'second-camera']) {
      cy.contains('li', card).contains('[data-tone="ok"]', 'Safe to remove', { timeout: 30_000 }).should('be.visible');
    }

    cy.jobs().should((jobs) => {
      expect(jobs.map((j) => [j.volume_id, j.status])).to.deep.equal([
        ['fake-second-camera', 'success'],
        ['fake-basic', 'success'],
      ]);
      expect(overlap(jobs[0] as JobItem, jobs[1] as JobItem), 'the jobs overlap').to.equal(true);
    });
    cy.task<string[]>('readTree', `${out.repo}/nas`).should('deep.equal', [...BASIC_DATED, ...DRONE_DATED]);
  });

  it("shows the service and each folder root's free space, a root added meanwhile arriving without a reload", () => {
    cy.visit('/');
    cy.contains('span', /^Service/).find('[data-tone="ok"]').should('have.text', 'ok');
    cy.contains('span.font-mono', /^\/import$/).should('not.exist');
    cy.window().then((win) => {
      (win as Window & { stillThisPage?: boolean }).stillThisPage = true;
    });

    // The allowed root itself, a mounted volume with real free space; nothing is exported here.
    // The settings reload re-checks health at once, and the change reaches the open page as a state frame.
    cy.addFolderExporter('nas', '/import');
    cy.contains('span.font-mono', /^\/import$/)
      .parent()
      .find('[data-tone="muted"]')
      .invoke('text')
      .should('match', /^\d+(\.\d+)? [KMGT]?B free$/)
      .and('not.match', /^0 B/);
    cy.window().its('stillThisPage').should('equal', true);
  });
});
