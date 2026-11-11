// The nightly Immich lane (plan Task 60, spec "E2E" nightly; R193–R195): the fixture card imported
// into a real Immich v3.3.5 (docker-compose.e2e.immich.yml), its album and assets checked through
// Immich's own API; after Forget history the card goes to Immich again and is skipped there as
// duplicates; and an ntfy notifier's non-ASCII title, sent as an RFC 2047 encoded word, read back
// from a real ntfy server as it decoded it. Runs on a fresh stack (scripts/preflight-nightly.mjs).
import type { NotifierInstance } from '@aim/core/settings';
import type { JobItem } from '../../support/commands.ts';
import { IMMICH_START_MS, taskTimeout } from '../../support/stack.ts';
import type { ImmichKey, NtfyMessage, NtfyPoll } from '../../tasks.ts';

/** Where AIM, inside the stack, reaches Immich and ntfy: by their service names. */
const IMMICH_IN_STACK = 'http://e2e-immich:2283';
const NTFY_IN_STACK = 'http://e2e-ntfy';
/** Where this run reaches them (cypress.config.ts `expose`). */
const immichUrl = (): string => String(Cypress.expose('immichUrl'));
const ntfyUrl = (): string => String(Cypress.expose('ntfyUrl'));

/** The fixture card `basic` as the worker knows it (a fake card's id is `fake-<dirname>`). */
const BASIC_ID = 'fake-basic';
/** `{date}` is each file's capture date: 2026-10-23 for all five of `basic`'s. */
const ALBUM_TEMPLATE = '{date} Fixture';
const ALBUM = '2026-10-23 Fixture';
/** A literal title with two-, three- and four-byte UTF-8 in it, so AIM sends it RFC 2047 encoded. */
const TITLE = 'AIM: import terminé ✓ 📷';
/** This run's own topic: the server keeps a topic's messages for 12 h. */
const TOPIC = `aim-nightly-${Date.now().toString(36)}`;
/** How long the two job notifications may take to arrive, and how often ntfy is asked. */
const NTFY_POLL_MS = 500;
const NTFY_TIMEOUT_MS = 60_000;
/** How long immichBootstrap may wait for Immich's ping, and its requests after that. */
const BOOTSTRAP_TIMEOUT_MS = taskTimeout(IMMICH_START_MS);

interface ImmichAlbum {
  id: string;
  albumName: string;
  assetCount: number;
}

/**
 * `GET route` of Immich's API with the key; yields the JSON body. Not logged, and a refusal fails
 * the test naming the route and the status only, so the key reaches no log or report.
 */
function immichGet<T extends object>(apiKey: string, route: string): Cypress.Chainable<NonNullable<T>> {
  const url = `${immichUrl()}${route}`;
  return cy
    .request<T>({ url, headers: { 'x-api-key': apiKey }, failOnStatusCode: false, log: false })
    .then((res) => {
      expect(res.status, `GET ${route} of Immich`).to.eq(200);
    })
    .its('body', { log: false });
}

/** Each album Immich holds, as [name, asset count]. */
function albums(apiKey: string): Cypress.Chainable<Array<[string, number]>> {
  return immichGet<ImmichAlbum[]>(apiKey, '/api/albums').then((list) =>
    list.map((a): [string, number] => [a.albumName, a.assetCount]),
  );
}

/** An Immich exporter `immich` with this key and the album template, PUT without the key in any log or report. */
function addImmich(apiKey: string): void {
  cy.readSettings().then((settings) => {
    const immich = {
      id: 'immich',
      type: 'immich',
      name: 'immich',
      enabled: true,
      order: settings.exporters.length,
      config: { url: IMMICH_IN_STACK, api_key: apiKey, album_template: ALBUM_TEMPLATE },
    };
    const doc = { ...settings, exporters: [...settings.exporters, immich] };
    cy.apiRequest('PUT', '/api/settings', doc, { failOnStatusCode: false, log: false }).then((res) => {
      expect(res.status, `PUT /api/settings: ${JSON.stringify(res.body)}`).to.eq(200);
      expect(res.body).to.deep.include({ ok: true, reloaded: true });
    });
  });
}

/** An ntfy notifier with the literal TITLE, posting this run's TOPIC on every finished job. */
function addNtfy(): void {
  cy.readSettings().then((settings) => {
    const ntfy: NotifierInstance = {
      id: 'ntfy',
      type: 'ntfy',
      name: 'ntfy',
      enabled: true,
      events: ['job.finished'],
      title: TITLE,
      body: '{card}: {files_done} files',
      config: { server: NTFY_IN_STACK, topic: TOPIC },
    };
    cy.saveSettings({ ...settings, notifiers: [...settings.notifiers, ntfy] });
  });
}

/** The job page's chip for the Immich exporter: its title spells out the counts. */
function immichChip(job: JobItem): Cypress.Chainable<JQuery<HTMLElement>> {
  cy.visit(`/jobs/${job.id}`);
  return cy.get('h1').find('[title^="immich:"]');
}

describe('immich (nightly)', () => {
  beforeEach(() => {
    cy.resetAim();
    cy.setupAndLogin();
  });

  it('imports the card into an Immich album, skips it there after Forget history, and notifies ntfy with the title decoded', () => {
    // Never logged or put in an alias: it lives in this closure.
    let apiKey = '';
    cy.task<ImmichKey>('immichBootstrap', immichUrl(), { log: false, timeout: BOOTSTRAP_TIMEOUT_MS }).then((key) => {
      apiKey = key.apiKey;
    });
    // A fresh Immich (`down -v`): the asserted counts are this run's alone.
    cy.then(() => immichGet(apiKey, '/api/assets/statistics')).should('deep.equal', { images: 0, videos: 0, total: 0 });
    cy.then(() => addImmich(apiKey));
    addNtfy();

    cy.plug('basic');
    cy.waitForJob()
      .as('first', { type: 'static' })
      .should('include', { status: 'success', files_total: 5, files_done: 5, files_failed: 0 });
    // One album, by the template, with the five assets: four photos (the ARW and its JPEG apart) and the clip.
    cy.then(() => albums(apiKey)).should('deep.equal', [[ALBUM, 5]]);
    cy.then(() => immichGet(apiKey, '/api/assets/statistics')).should('deep.equal', { images: 4, videos: 1, total: 5 });
    cy.get<JobItem>('@first').then(immichChip).should('have.attr', 'title', 'immich: 5 done · 0 skipped · 0 failed');

    // R110: an Immich result links the asset's page under the instance's url, and that asset is this file.
    cy.contains('tr[id^="file-"]', 'DCIM/100MSDCF/DSC00001.JPG').as('row');
    cy.get('@row').contains('summary', 'See details…').click();
    cy.get('@row').contains('th', 'Exporter').closest('table').find('tbody tr').as('results');
    cy.get('@results').should('have.length', 1);
    cy.get('@results').find('td').eq(0).should('have.text', 'immich');
    cy.get('@results').find('td').eq(1).should('have.text', 'done');
    cy.get('@results')
      .find('a')
      .should(($a) => {
        expect($a.text()).to.match(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/);
        expect($a.attr('href')).to.eq(`${IMMICH_IN_STACK}/photos/${$a.text()}`);
      })
      .then(($a) => immichGet<{ originalFileName: string }>(apiKey, `/api/assets/${$a.text()}`))
      .its('originalFileName')
      .should('eq', 'DSC00001.JPG');

    // R193: with its dedupe records forgotten the card goes to Immich again, which already has every file.
    cy.unplug('basic');
    cy.apiRequest('DELETE', `/api/volumes/${BASIC_ID}/history`).its('body').should('deep.equal', { deleted: 5 });
    cy.plug('basic');
    cy.get<JobItem>('@first')
      .then((first) => cy.waitForJob({ after: first.id }))
      .as('second', { type: 'static' })
      .its('status')
      .should('eq', 'success');
    cy.get<JobItem>('@second').then(immichChip).should('have.attr', 'title', 'immich: 0 done · 5 skipped · 0 failed');
    cy.then(() => albums(apiKey)).should('deep.equal', [[ALBUM, 5]]);
    cy.then(() => immichGet(apiKey, '/api/assets/statistics')).its('total').should('eq', 5);

    // R195: one message per finished job, each title as ntfy decoded AIM's encoded word.
    const poll: NtfyPoll = {
      server: ntfyUrl(),
      topic: TOPIC,
      count: 2,
      intervalMs: NTFY_POLL_MS,
      timeoutMs: NTFY_TIMEOUT_MS,
    };
    cy.task<NtfyMessage[]>('ntfyMessages', poll, { timeout: taskTimeout(NTFY_TIMEOUT_MS) })
      .then((messages) => messages.map((m) => m.title))
      .should('deep.equal', [TITLE, TITLE]);
  });
});
