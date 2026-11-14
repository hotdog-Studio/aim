// Flow 19 (SC-05, e2e half): "changes apply to the next job, not to a running one" (spec, Settings).
// A job is copying; Settings are saved (the Folder destination's layout changed, the slow one
// disabled); the running job finishes as it started, the next job uses the new settings.
// The slow drop-in is first in order, so while it waits the Folder destination has not begun: the
// layout it then uses for all twenty files is the one it was prepared with at the job's start.
// The card's own count (`copying · 3/20`) is of files every destination has settled, so it stays at
// 0 for the whole slow pass and counts up only while the Folder destination, last in order, runs: a
// pass of well under a second on a fast disk. What holds for ten seconds is the destinations' lines.
import type { StackSqlResult } from '../tasks.ts';
import { exportRoot } from '../support/stack.ts';

const SLOW_MS = 500;
/** The card's line while a job copies, `copying · 0/20 · …`: its count is of the files every destination has settled. */
const COPYING = /^copying · \d+\/20 · /;
/** `slow: running · 3/20 · 6.3 MB`: the slow destination has copied at least one file and is still at it. */
const SLOW_COPYING = /^slow: running · [1-9]\d*\/20 · /;
/** `nas: pending · 0/20 · 0 B`: the Folder destination, after it in order, has not begun. */
const NAS_PENDING = /^nas: pending · 0\/20 · /;
const YEAR_MONTH = '{YYYY}/{MM}';
/** The Folder's layout at the job's start, set explicitly so the snapshot has a value to compare. */
const YEAR_DATE = '{YYYY}/{YYYY}-{MM}-{DD}';

/** The exporters of job `id`'s settings snapshot: id, whether enabled and the Folder's template. */
interface SnapshotExporter {
  id: string;
  enabled: boolean;
  folder_template: string | undefined;
}

function snapshotOf(id: number): Cypress.Chainable<SnapshotExporter[]> {
  return cy
    .task<StackSqlResult>('stackSql', { sql: 'select settings_snapshot from jobs where id = ?', params: [id] })
    .then(({ rows }) => {
      const snapshot = JSON.parse((rows[0] as { settings_snapshot: string }).settings_snapshot) as {
        exporters: Array<{ id: string; enabled: boolean; config: { folder_template?: string } }>;
      };
      return snapshot.exporters.map((e) => ({ id: e.id, enabled: e.enabled, folder_template: e.config.folder_template }));
    });
}

describe('settings and the running job', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('leaves a running job as it started and applies a saved change to the next one', () => {
    const out = exportRoot('19-next-job');
    // Slow first, so the 20 files take about ten seconds before the Folder destination starts.
    cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: SLOW_MS });
    cy.addFolderExporter('nas', `${out.stack}/nas`, { folder_template: YEAR_DATE });
    cy.visit('/');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');
    cy.plug('big');
    cy.contains('li', 'big').as('card');
    cy.get('@card').contains('p', COPYING, { timeout: 30_000 }).should('be.visible');
    // Mid-pass of the slow destination, which holds for ten seconds, with the Folder destination still waiting.
    cy.get('@card').contains('li', SLOW_COPYING, { timeout: 30_000 }).should('be.visible');
    cy.get('@card').contains('li', NAS_PENDING).should('be.visible');

    // Mid-job: the Folder layout becomes Year / Month and the slow destination is switched off.
    cy.readSettings().then((settings) => {
      cy.saveSettings({
        ...settings,
        exporters: settings.exporters.map((e) =>
          e.id === 'slow'
            ? { ...e, enabled: false }
            : { ...e, config: { ...e.config, preset: 'year_month', folder_template: YEAR_MONTH } },
        ),
      });
    });

    // The save returned while the job was still copying, so what follows is a job that went on after it.
    cy.jobs().should(($jobs) => {
      expect($jobs[0]?.status).to.equal('running');
      expect($jobs[0]?.files_done).to.be.lessThan(20);
    });

    cy.waitForJob({ timeout: 90_000 }).as('first', { type: 'static' }).should('include', { status: 'success', files_total: 20, files_done: 20 });
    // The running job went on with both destinations and the layout it started with.
    cy.task<string[]>('readTree', `${out.repo}/slow`).should('have.length', 20);
    cy.task<string[]>('readTree', `${out.repo}/nas`).should('have.length', 20).and(($files) => {
      expect($files.filter((f) => f.startsWith('2026/2026-10-23/'))).to.have.length(20);
    });
    cy.get<{ id: number }>('@first').then(({ id }) => {
      snapshotOf(id).should(($exporters) => {
        expect($exporters.filter((e) => e.enabled).map((e) => e.id)).to.deep.equal(['slow', 'nas']);
        expect($exporters.find((e) => e.id === 'nas')?.folder_template).to.equal(YEAR_DATE);
      });
      // The next job: only the Folder destination, by the new layout.
      cy.plug('second-camera');
      cy.waitForJob({ after: id }).as('second', { type: 'static' }).should('include', { status: 'success', files_total: 3, files_done: 3 });
    });
    cy.task('readTree', `${out.repo}/nas`).should('include.members', [
      '2026/10/DJI_0001.JPG',
      '2026/10/DJI_0002.JPG',
      '2026/10/DJI_0003.JPG',
    ]);
    // Nothing of the second job reached the destination that was switched off.
    cy.task<string[]>('readTree', `${out.repo}/slow`).should('have.length', 20);
    cy.get<{ id: number }>('@second').then(({ id }) => {
      snapshotOf(id).should(($exporters) => {
        expect($exporters.filter((e) => e.enabled).map((e) => e.id)).to.deep.equal(['nas']);
        expect($exporters.find((e) => e.id === 'nas')?.folder_template).to.equal(YEAR_MONTH);
      });
    });
  });
});
