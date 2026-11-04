// The nightly loop lane's flow 2 (plan Task 60, R197): the same auto-import, from a card that is a
// real block device. The stack (docker-compose.e2e.loop.yml) runs the image privileged with
// AIM_ALLOW_LOOP=1 and no fake devices, and its `loop` helper plugs a FAT32 image of the fixture
// card `basic` in as a loop device, which the worker finds through lsblk → blkid → mount -o ro.
// The test hooks need fake devices, so there is no reset: the spec runs once on a fresh stack
// (scripts/preflight-nightly.mjs, Jenkinsfile.nightly). Other loop devices of the host reach the
// worker too and are released as not cameras (R208): the card is told by its label and UUID.
import { BASIC_DATED, exportRoot } from '../../support/stack.ts';
import type { LoopCard } from '../../tasks.ts';

const out = exportRoot('nightly-loop-import');
/** The slow drop-in's wait before each file (R185): about five seconds of `Importing` to watch. */
const SLOW_MS = 1000;
/** The card image's FAT label (the helper's AIM_LOOP_LABEL): its name on the dashboard and in the catalogue. */
const LABEL = 'BASIC';

interface StateDevice {
  id: string;
  state: string;
  sourceKind: string;
  fstype?: string;
  label?: string;
}

/** The devices the worker reports (`/api/state`). */
const devices = (): Cypress.Chainable<StateDevice[]> =>
  cy.request<{ devices: StateDevice[] }>('/api/state').its('body.devices');

describe('loop import (nightly)', () => {
  beforeEach(() => {
    cy.setupAndLogin();
  });

  it('imports a card plugged in as a loop device with live progress, shows it safe to remove, and drops it once pulled', () => {
    cy.jobs().should('have.length', 0); // a fresh stack: no job but this test's
    // The exporters are set, not appended: the stack has no reset.
    cy.readSettings().then((settings) => {
      const nas = {
        id: 'nas',
        type: 'folder',
        name: 'nas',
        enabled: true,
        order: 0,
        config: { root: `${out.stack}/nas` },
      };
      // Second in order, so the job's files settle one a second (R185); it writes its own root.
      const slow = {
        id: 'slow',
        type: 'slow-exporter',
        name: 'slow',
        enabled: true,
        order: 1,
        config: { root: `${out.stack}/slow`, delay_ms: SLOW_MS },
      };
      cy.saveSettings({ ...settings, exporters: [nas, slow] });
    });
    cy.visit('/');
    cy.task<LoopCard>('loopPlug').as('card', { type: 'static' });

    cy.contains('li', LABEL).as('row');
    cy.get('@row').contains('[data-tone]', 'Importing').should('be.visible');
    cy.get('@row').find(`progress[aria-label="Import of ${LABEL}"]`).should('be.visible');
    // Some but not all files done: the row moves while the job runs.
    cy.get('@row').contains('p', /^copying · [1-4]\/5 · /).should('be.visible');
    cy.get('@row').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 30_000 }).should('be.visible');
    cy.get<LoopCard>('@card').then(({ uuid }) => {
      cy.waitForJob().should('include', {
        volume_id: uuid,
        status: 'success',
        files_total: 5,
        files_done: 5,
        files_ignored: 2,
      });
      // Through the block source, by its UUID: whatever else the host has bound is another device.
      devices()
        .then((list) => list.find((d) => d.id === uuid))
        .should('deep.include', { state: 'done', sourceKind: 'block', fstype: 'vfat', label: LABEL });
    });

    cy.visit('/jobs');
    // Files: to import / imported / skipped / ignored / failed (R180).
    cy.get('tbody tr').should('have.length', 1);
    cy.get('tbody tr').first().as('job');
    cy.get('@job').contains('td', new RegExp(`^${LABEL}$`)).should('be.visible');
    cy.get('@job').contains('td', /^success$/).should('be.visible');
    cy.get('@job').contains('td', /^5 \/ 5 \/ 0 \/ 2 \/ 0$/).should('be.visible');
    cy.task('readTree', `${out.repo}/nas`).should('deep.equal', BASIC_DATED);

    // Pulled: the loop device goes, and the card with it.
    cy.get<LoopCard>('@card').then(({ dev }) => cy.task('loopPull', dev));
    cy.visit('/');
    cy.contains('li', LABEL).should('not.exist');
    cy.get<LoopCard>('@card').then(({ uuid }) => {
      devices().then((list) => expect(list.map((d) => d.id)).not.to.include(uuid));
    });
  });
});
