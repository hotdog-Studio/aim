// The Settings page in the browser (Sprint 4–6 carry-overs): a section saved through the form and
// read back, the layout preview and the root browser, a notifier's test and its failed last
// delivery (R117), and an rclone instance's form filled from rclone.conf.
import type { NotifierInstance } from '@aim/core/settings';
import { BASIC_MEDIA, exportRoot } from '../support/stack.ts';

/** A port nothing in the container listens on: every delivery to it is refused at once. */
const REFUSED_URL = 'http://127.0.0.1:9/hook';
/** Inside the container, the web's logout: a cookie-less POST always gets its 204. */
const ANSWERING_URL = 'http://127.0.0.1:8000/api/auth/logout';

/** The section under the h2 `title`. */
const section = (title: string) => cy.contains('h2', title).closest('section');

/** A webhook notifier `hook` to `url` for `events`, added to the stored settings. */
function addWebhook(url: string, events: NotifierInstance['events']): void {
  cy.readSettings().then((settings) => {
    const hook: NotifierInstance = {
      id: 'hook',
      type: 'webhook',
      name: 'hook',
      enabled: true,
      events,
      title: 'AIM: {card}',
      body: '',
      config: { url },
    };
    cy.saveSettings({ ...settings, notifiers: [...settings.notifiers, hook] });
  });
}

interface NotifierHealth {
  ok: boolean;
  at: string;
  error?: string;
}

/** How often `lastDelivery` asks, and for how long: a refused delivery is retried after 1, 5 and 20 s. */
const DELIVERY_POLL_MS = 500;
const DELIVERY_TIMEOUT_MS = 60_000;

/** The worker's last delivery result for notifier `id` once it has one (`/api/state` `health.notifiers`). */
function lastDelivery(id: string, deadline = Date.now() + DELIVERY_TIMEOUT_MS): Cypress.Chainable<NotifierHealth> {
  return cy
    .request<{ health: { notifiers: Record<string, NotifierHealth> } }>({ url: '/api/state', log: false })
    .then(({ body }) => {
      const last = body.health.notifiers[id];
      if (last !== undefined) return cy.wrap(last);
      if (Date.now() > deadline) throw new Error(`No delivery result for ${id} within ${DELIVERY_TIMEOUT_MS} ms`);
      cy.wait(DELIVERY_POLL_MS, { log: false });
      return lastDelivery(id, deadline);
    });
}

describe('settings', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('saves a section through its form and keeps it over a reload; a value out of range is refused at its field', () => {
    cy.visit('/settings');
    section('Import behaviour').as('general');
    cy.get('@general').contains('label', 'Poll interval (seconds)').find('input').clear().type('7');
    cy.get('@general').contains('label', 'Thumbnails').find('input[type=checkbox]').uncheck();
    cy.get('@general').contains('button', 'Save').click();
    cy.get('@general').contains('output', /^Saved$/).should('be.visible');
    cy.readSettings().its('general').should('include', { poll_interval_s: 7, thumbnails: false });

    cy.reload();
    section('Import behaviour').as('general');
    cy.get('@general').contains('label', 'Poll interval (seconds)').find('input').should('have.value', '7');
    cy.get('@general').contains('label', 'Thumbnails').find('input[type=checkbox]').should('not.be.checked');

    cy.get('@general').contains('label', 'Poll interval (seconds)').find('input').as('poll').clear().type('99');
    cy.get('@general').contains('button', 'Save').click();
    cy.get('@general').find('[role=alert]').should('contain.text', 'Not saved.');
    cy.get('@poll').should('have.attr', 'aria-invalid', 'true');
    cy.get('@poll')
      .invoke('attr', 'aria-describedby')
      .then((ids) => {
        const errorId = String(ids).split(' ').at(-1);
        cy.get(`[id="${errorId}"]`).invoke('text').should('match', /30/);
      });
    cy.readSettings().its('general.poll_interval_s').should('equal', 7);
  });

  it('previews the layout as the preset changes, and browses the root among the allowed folders', () => {
    const out = exportRoot('11-settings-layout');
    cy.addFolderExporter('nas', `${out.stack}/nas`);
    // Something to browse under the root: an import makes nas/2026/2026-10-23.
    cy.plug('basic');
    cy.waitForJob().its('status').should('eq', 'success');
    cy.intercept('POST', '/api/layout/preview').as('preview');
    cy.visit('/settings');
    cy.get('li[aria-label="nas"]').as('nas');

    // The last import's five files as samples, under the default Year / Date layout, then under Year / Month.
    const dated = (folder: string) => BASIC_MEDIA.map((name) => `${out.stack}/nas/${folder}/${name}`);
    cy.wait('@preview').its('response.body.paths').should('deep.equal', dated('2026/2026-10-23'));
    cy.get('@nas').contains('h4', 'Preview').parent().as('preview');
    cy.get('@preview').contains('p', 'Preview of 5 sample files').should('be.visible');
    cy.get('@preview').contains('li', /^2026-10-23\//).should('be.visible');
    cy.get('@nas').contains('label', 'Preset').find('select').select('Year / Month');
    cy.wait('@preview').then(({ request, response }) => {
      expect(request.body.layout).to.include({ folder_template: '{YYYY}/{MM}' });
      expect(response?.body.paths).to.deep.equal(dated('2026/10'));
    });
    cy.get('@preview').contains('li', /^10\//).should('be.visible');
    cy.get('@preview').contains('li', /^2026-10-23\//).should('not.exist');

    // The root browser: from the root as set, into its 2026 folder, back up, then the allowed roots.
    cy.get('@nas').contains('span', /^Root$/).closest('label').as('rootField');
    cy.get('@rootField').parent().contains('button', 'Browse').click();
    cy.get('@nas').find('[data-dirs]').as('dirs');
    cy.get('@dirs').contains('span', `${out.stack}/nas`).should('be.visible');
    cy.get('@dirs').contains('not a mountpoint').should('be.visible');
    cy.get('@dirs').contains('button', /^2026$/).click();
    cy.get('@rootField').find('input').should('have.value', `${out.stack}/nas/2026`);
    cy.get('@dirs').contains('button', /^2026-10-23$/).should('be.visible');
    cy.get('@dirs').contains('button', /^\.\.$/).click();
    cy.get('@rootField').find('input').should('have.value', `${out.stack}/nas`);
    cy.get('@dirs').contains('button', 'Allowed roots').click();
    cy.get('@dirs').contains('span', 'Allowed roots').should('be.visible');
    // AIM_ALLOWED_ROOTS=/import: the one root, by its path.
    cy.get('@dirs')
      .find('li button')
      .should(($dirs) => expect($dirs.toArray().map((b) => b.textContent)).to.deep.equal(['/import']));
  });

  it("tests a notifier against a stub that refuses and one that answers, and badges a failed last delivery (R117)", () => {
    addWebhook(REFUSED_URL, ['card.detected']);
    cy.visit('/settings');
    cy.get('li[aria-label="hook"]').as('hook');
    cy.get('@hook').contains('last delivery failed').should('not.exist');
    cy.get('@hook').contains('button', 'Send test').click();
    cy.get('@hook').find('output').as('result').find('[data-tone="fail"]').should('have.text', 'failed');
    cy.get('@result').invoke('text').should('equal', 'failedfetch failed');
    // The test runs on the config as the form holds it, saved or not.
    cy.get('@hook').contains('label', /^Url/).find('input').clear().type(ANSWERING_URL);
    cy.get('@hook').contains('button', 'Send test').click();
    cy.get('@hook').find('output [data-tone="ok"]').should('have.text', 'ok');

    // A real delivery: the card's arrival, to the refusing address (retried, then given up on).
    cy.plug('basic');
    lastDelivery('hook').should('include', { ok: false });
    cy.visit('/settings');
    cy.get('li[aria-label="hook"]').as('hook');
    cy.get('@hook').contains('[data-tone="fail"]', 'last delivery failed').should('be.visible');
    // When it was, in the container's zone (UTC here), and the error.
    cy.get('@hook')
      .contains('p', /fetch failed/)
      .invoke('text')
      .should('match', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} · fetch failed$/);
  });

  it("fills a new rclone instance's remote select from rclone.conf, and offers no root, collision, verify or sidecars", () => {
    cy.intercept('GET', '/api/rclone/remotes').as('remotes');
    cy.visit('/settings');
    section('Pipeline').as('pipeline');
    cy.get('@pipeline').find('select[aria-label="Exporter type"]').select('rclone');
    cy.get('@pipeline').contains('button', 'Add exporter').click();
    cy.wait('@remotes').its('response.body').should('deep.equal', { remotes: ['e2e-disk', 'e2e-memory'] });
    cy.get('@pipeline').find('li[aria-label]').last().as('rclone');
    cy.get('@rclone')
      .contains('label', 'Remote')
      .find('select option')
      .should(($options) => {
        expect($options.toArray().map((o) => o.textContent)).to.deep.equal(['Choose…', 'e2e-disk', 'e2e-memory']);
      });
    cy.get('@rclone').contains('label', 'Remote').find('select').as('remote');
    cy.get('@remote').select('e2e-memory').should('have.value', 'e2e-memory');
    cy.get('@rclone').contains('legend', 'Folder layout').should('be.visible');
    for (const absent of [/^Root$/, /^Videos root$/, /^Collision$/, /^Verify$/, /^Sidecars$/]) {
      cy.get('@rclone').contains('label', absent).should('not.exist');
    }
  });
});
