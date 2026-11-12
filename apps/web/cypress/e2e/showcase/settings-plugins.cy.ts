// Showcase: Settings, the plug-in parts (inventory rows 127-133, 136, 138, 139, 144): the form of each source, exporter, transform and
// notifier type, the tests of a notifier and of a destination, plug-in load errors, and the empty and odd lists.
import type { AppSettings } from '@aim/core/settings';
import { addDemo, prepare, shoot } from '../../support/showcase.ts';

const REFUSED = 'http://127.0.0.1:9/hook';

type Kind = 'Source' | 'Exporter' | 'Transform' | 'Notifier';

/** Adds an instance of the type whose id or name matches `type`, on the Settings page: it shows its form, unsaved. */
function addType(kind: Kind, type: RegExp): void {
  cy.get(`select[aria-label="${kind} type"]`).then(($select) => {
    const option = ([...$select.find('option')] as HTMLOptionElement[]).find((o) => type.test(o.value) || type.test(o.textContent));
    if (option === undefined) throw new Error(`No ${kind.toLowerCase()} type matches ${String(type)}`);
    cy.wrap($select).select(option.value);
  });
  cy.contains('button', `Add ${kind.toLowerCase()}`).click();
}

/** A page with a folder exporter, Settings open, then one more instance of the type added. */
function formOf(kind: Kind, type: RegExp, id: string): void {
  prepare('plugins');
  cy.visit('/settings');
  addType(kind, type);
  cy.get('li[aria-label]').last().should('be.visible');
  shoot(`settings-plugins/${id}`);
}

describe('showcase: settings sources', () => {
  for (const [id, type] of [['source-card-reader', /^block$/], ['source-camera', /^ptp$/], ['source-drop-folder', /^drop$/], ['source-rclone', /^rclone$/]] as const) {
    it(`the form of a source: ${id}`, () => formOf('Source', type, id));
  }
});

describe('showcase: settings exporters', () => {
  for (const [id, type] of [
    ['exporter-immich', /^immich$/],
    ['exporter-immich-cli', /cli/i],
    ['exporter-manifest', /^manifest$/],
    ['exporter-media-server', /^media_server$|media/i],
    ['exporter-restic', /^restic$/],
    ['exporter-script', /^script$/],
    ['exporter-webhook', /^webhook$/],
    ['exporter-rclone', /^rclone$/],
  ] as const) {
    it(`the form of an exporter: ${id}`, () => formOf('Exporter', type, id));
  }
});

describe('showcase: settings transforms', () => {
  for (const [id, type] of [
    ['transform-video', /^video$/],
    ['transform-heif', /^heif$/],
    ['transform-preview', /preview/i],
    ['transform-share', /^share$/],
    ['transform-metadata', /^metadata$/],
    ['transform-dng', /^dng$/],
    ['transform-timelapse', /^timelapse$/],
    ['transform-hdr', /^hdr$/],
    ['transform-panorama', /^panorama$/],
    ['transform-focus-stack', /focus/i],
  ] as const) {
    it(`the form of a transform: ${id}`, () => formOf('Transform', type, id));
  }
});

describe('showcase: settings notifiers', () => {
  for (const [id, type] of [['notifier-ntfy', /^ntfy$/], ['notifier-gotify', /^gotify$/], ['notifier-webhook', /^webhook$/]] as const) {
    it(`the form of a notifier: ${id}`, () => formOf('Notifier', type, id));
  }

  it('a notifier Test: failed, then ok', () => {
    prepare('plugins');
    cy.readSettings().then((settings) => {
      const hook = { id: 'hook', type: 'webhook', name: 'hook', enabled: true, events: ['job.finished'], title: 'AIM: {card}', body: '', config: { url: REFUSED } };
      cy.saveSettings({ ...settings, notifiers: [...settings.notifiers, hook] } as AppSettings);
    });
    cy.visit('/settings');
    cy.get('li[aria-label="hook"]').as('hook').contains('button', 'Send test').click();
    cy.get('@hook').find('output [data-tone="fail"]').should('have.text', 'failed');
    shoot('settings-plugins/notifier-test-failed');
    cy.get('@hook').contains('label', /^Url/).find('input').clear().type('http://demo-services:8092/notify');
    cy.get('@hook').contains('button', 'Send test').click();
    cy.get('@hook').find('output [data-tone="ok"]').should('have.text', 'ok');
    shoot('settings-plugins/notifier-test-ok');
  });
});

describe('showcase: settings odd lists', () => {
  it('plug-in load errors at the top of Sources', () => {
    prepare('plugins');
    cy.visit('/settings');
    cy.contains(/missing-create|throws-on-import/).should('be.visible');
    shoot('settings-plugins/plugin-load-errors');
  });

  it('no source enabled', () => {
    prepare('plugins');
    cy.readSettings().then((settings) => cy.saveSettings({ ...settings, sources: settings.sources.map((s) => ({ ...s, enabled: false })) }));
    cy.visit('/settings');
    cy.contains('No source is enabled: AIM will detect nothing.').should('be.visible');
    shoot('settings-plugins/no-source');
  });

  it('no exporter enabled', () => {
    prepare('plugins', { folder: false });
    cy.visit('/settings');
    cy.contains('No exporter is enabled: auto-import waits until one is.').should('be.visible');
    shoot('settings-plugins/no-exporter');
  });

  it('a select whose choices fail to load', () => {
    prepare('plugins');
    cy.intercept('GET', '/api/rclone/remotes', { statusCode: 500, body: { error: 'rclone could not be read' } });
    cy.visit('/settings');
    addType('Exporter', /^rclone$/);
    cy.contains('button', 'Try again').should('be.visible');
    shoot('settings-plugins/select-load-failed');
  });

  it('an exporter test: Immich reachable', () => {
    prepare('plugins');
    addDemo('exporters', 'immich');
    cy.visit('/settings');
    cy.get('li[aria-label="Immich (fake)"]').as('immich').contains('button', /^(Test|Send test)/).click();
    cy.get('@immich').find('output [data-tone="ok"]').should('exist');
    shoot('settings-plugins/exporter-test-ok');
  });

  it('a drop folder on a read-only mount: "after import" refused at save', () => {
    prepare('plugins');
    cy.visit('/settings');
    addType('Source', /^drop$/);
    // The new source is the last of the Sources section (the Pipeline's exporters come after it on the page).
    cy.contains('h2', 'Sources').closest('section').find('li[aria-label]').last().as('drop');
    cy.get('@drop').contains('label', /^Folder/).find('input').clear().type('/cards');
    cy.get('@drop').contains('label', 'After import').find('select').select('move');
    cy.contains('h2', 'Sources').closest('section').as('sources');
    cy.get('@sources').contains('button', 'Save').click();
    cy.contains('The drop folder is read-only').should('be.visible');
    shoot('settings-plugins/drop-after-import-refused');
  });

  it('an exporter test: Immich unreachable', () => {
    prepare('plugins');
    addDemo('exporters', 'immich', { config: { url: 'http://127.0.0.1:9', api_key: 'demo-immich-key', album_template: '{card}' } });
    cy.visit('/settings');
    cy.get('li[aria-label="Immich (fake)"]').as('immich').contains('button', /^(Test|Send test)/).click();
    cy.get('@immich').find('output [data-tone="fail"]').should('exist');
    shoot('settings-plugins/exporter-test-failed');
  });
});
