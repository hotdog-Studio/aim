// Accessibility of the Settings page (plan Task 64): every section with an exporter, its layout
// editor previewing the last import and its root browser open, a field error, and a notifier's
// Test result; axe in every look, then every control by Tab.
import type { NotifierInstance } from '@aim/core/settings';
import { checkEveryLook, showLook, tabThroughBothSizes } from '../../support/looks.ts';
import { targetSizes } from '../../support/visual.ts';
import { exportRoot } from '../../support/stack.ts';

/** A port nothing in the container listens on: a test send to it fails at once. */
const REFUSED_URL = 'http://127.0.0.1:9/hook';

/** The section under the h2 `title`. */
const section = (title: string) => cy.contains('h2', title).closest('section');

/** A webhook notifier `hook` to REFUSED_URL for the end of a job, added to the stored settings. */
function addWebhook(): void {
  cy.readSettings().then((settings) => {
    const hook: NotifierInstance = {
      id: 'hook',
      type: 'webhook',
      name: 'hook',
      enabled: true,
      events: ['job.finished'],
      title: 'AIM: {card}',
      body: '',
      config: { url: REFUSED_URL },
    };
    cy.saveSettings({ ...settings, notifiers: [...settings.notifiers, hook] });
  });
}

describe('accessibility: settings', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('every section, the layout editor previewing the last import, and its root browser opened by keyboard', () => {
    const out = exportRoot('a11y-settings');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    cy.plug('basic');
    cy.waitForJob().its('status').should('eq', 'success');
    addWebhook();
    cy.visit('/settings');
    for (const title of ['Import behaviour', 'Sources', 'Pipeline', 'Notifications', 'Account']) {
      cy.contains('h2', title).should('be.visible');
    }
    cy.get('li[aria-label="nas"]').as('nas').contains('p', 'Preview of 5 sample files').should('be.visible');
    cy.title().should('equal', 'Settings · AIM');
    cy.get('h1').should('have.length', 1);
    checkEveryLook();
    tabThroughBothSizes({ atLeast: 40 }).should('include.members', [
      'Add source',
      'Preset',
      'Folder template',
      'Browse',
      'Send test',
    ]);

    cy.get('@nas').contains('button', 'Browse').focus();
    cy.pressKey('Enter');
    cy.get('@nas').find('[data-dirs]').contains('not a mountpoint').should('be.visible');
    checkEveryLook();
    // Every target, the layout's token chips and the browser's folders among them, at least
    // 24 × 24 px or spaced as if it were (WCAG 2.2's 2.5.8, axe's target-size), at both sizes.
    for (const viewport of ['desktop', 'phone'] as const) {
      showLook({ viewport, scheme: 'light' });
      cy.window().then(targetSizes).its('failed').should('deep.equal', []);
    }
  });

  it('a field error', () => {
    cy.visit('/settings');
    section('Import behaviour').as('general');
    cy.get('@general').contains('label', 'Poll interval (seconds)').find('input').as('poll').clear().type('99');
    cy.get('@general').contains('button', 'Save').click();
    cy.get('@general').find('[role=alert]').should('contain.text', 'Not saved.');
    cy.get('@poll').should('have.attr', 'aria-invalid', 'true');
    checkEveryLook();
  });

  it("a notifier's Test result, sent by keyboard", () => {
    addWebhook();
    cy.visit('/settings');
    cy.get('li[aria-label="hook"]').as('hook').contains('button', 'Send test').focus();
    cy.pressKey('Enter');
    cy.get('@hook').find('output [data-tone="fail"]').should('have.text', 'failed');
    checkEveryLook();
  });
});
