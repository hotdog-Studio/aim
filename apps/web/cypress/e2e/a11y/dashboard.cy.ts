// Accessibility of the dashboard (plan Task 64): no card (and no exporter: the paused banner), a
// card importing (the slow drop-in, R185), a card safe to remove, the Cancel prompt open, and a drop
// folder imported (flow 9); axe in every look, then the keyboard: the skip link, every control by
// Tab, Enter and Space.
import { checkEveryLook, tabThroughBothSizes } from '../../support/looks.ts';
import { exportRoot } from '../../support/stack.ts';

/** The slow drop-in's wait before each file: `big`'s 20 files take 40 s, longer than any test here. */
const SLOW_MS = 2000;
/** `copying · 3/20 · 2.1 MB/s · ETA 17 s`, once the scan is done. */
const COPYING = /^copying · \d+\/20 · /;

/** `big` importing through the slow drop-in alone, as its row on the dashboard shows it. */
function importBig(spec: string): void {
  const out = exportRoot(spec);
  cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: SLOW_MS });
  cy.visit('/');
  cy.plug('big');
  cy.contains('li', 'big').as('card');
  cy.get('@card').contains('[data-tone]', 'Importing').should('be.visible');
  cy.get('@card').contains('p', COPYING, { timeout: 30_000 }).should('be.visible');
}

describe('accessibility: dashboard', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('no card and no exporter: the paused banner; the skip link and every control by keyboard', () => {
    cy.visit('/');
    cy.contains('output', 'No exporters enabled. Imports are paused.').should('be.visible');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');
    // Named in the tab, and one h1 for a screen reader (the top bar shows where you are).
    cy.title().should('equal', 'Dashboard · AIM');
    cy.get('h1').should('have.length', 1).and('have.text', 'Dashboard').and('have.class', 'sr-only');
    checkEveryLook();

    tabThroughBothSizes({ atLeast: 14 }).should('deep.equal', [
      'Skip to content',
      'Dashboard',
      'Jobs',
      'Cards',
      'Settings',
      'Notifications',
      'Log out',
      'System',
      'Light',
      'Dark',
      'Auto-import',
      'Settings',
      'Upload photos…',
      'All jobs',
    ]);
    // The skip link passes over the top bar and the theme toggle: the next stop is the page's own first control.
    cy.visit('/');
    cy.press(Cypress.Keyboard.Keys.TAB);
    cy.focused().should('have.text', 'Skip to content').and('be.visible');
    cy.pressKey('Enter');
    cy.location('hash').should('equal', '#main');
    cy.press(Cypress.Keyboard.Keys.TAB);
    cy.focused().should('have.attr', 'type', 'checkbox').closest('main').should('exist');
  });

  it('a card importing', () => {
    importBig('a11y-dashboard-importing');
    cy.get('@card').find('progress[aria-label="Import of big"]').should('be.visible');
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 8 }).should('include', 'Cancel');
  });

  it('the Cancel prompt open, by keyboard: Enter opens it on No, Space on No closes it', () => {
    importBig('a11y-dashboard-cancel');
    cy.get('@card').contains('button', 'Cancel').focus();
    cy.pressKey('Enter');
    cy.get('@card').contains('Cancel this import?').should('be.visible');
    cy.focused().should('have.text', 'No');
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 9 }).should('include.members', ['Yes, cancel', 'No']);

    cy.get('@card').contains('button', 'No').focus();
    cy.pressKey('Space');
    cy.get('@card').contains('Cancel this import?').should('not.exist');
    cy.focused().should('have.text', 'Cancel');
  });

  it('a card safe to remove, with a recent job; its Import menu opened by keyboard', () => {
    const out = exportRoot('a11y-dashboard-done');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.plug('basic');
    cy.waitForJob().its('status').should('eq', 'success');
    cy.visit('/');
    cy.contains('li', 'basic').as('card').contains('[data-tone="ok"]', 'Safe to remove').should('be.visible');
    cy.contains('h2', 'Recent jobs').parent().next().find('tbody tr').should('have.length', 1);
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 12 }).should('include.members', ['Import ▾', 'Unmount', 'Ignore']);

    cy.get('@card').contains('button', 'Import ▾').as('menu').focus();
    cy.pressKey('Space');
    cy.get('@menu').should('have.attr', 'aria-expanded', 'true');
    cy.get('@card').contains('label', 'nas').find('input[type=checkbox]').should('be.checked');
    checkEveryLook();
  });

  it('a drop folder imported: "Imported", Import ▾ and Ignore, nothing to unmount', () => {
    const out = exportRoot('a11y-dashboard-drop');
    // The shortest settle, not the default minute.
    cy.readSettings().then((settings) => cy.saveSettings({ ...settings, general: { ...settings.general, drop_settle_s: 5 } }));
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.dropCard({ name: 'nodcim', folder: 'camera-roll' });
    cy.waitForJob().its('status').should('eq', 'success');
    cy.visit('/');
    cy.contains('li span', /^camera-roll$/).closest('li').as('row');
    cy.get('@row').contains('[data-tone="ok"]', 'Imported').should('be.visible');
    cy.get('@row').contains('Drop folder').should('be.visible');
    cy.get('@row')
      .find('button')
      .should(($buttons) => {
        expect($buttons.toArray().map((b) => b.textContent?.trim())).to.deep.equal(['Import ▾', 'Ignore']);
      });
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 11 }).should('include.members', ['Import ▾', 'Ignore']).and('not.include', 'Unmount');
  });
});
