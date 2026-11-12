// Showcase: the Dashboard and its card rows (inventory rows 22-25, 27-33, 35-42, 45, 46). The camera, drop folders and upload
// panel have their own specs. Row 26 (service down) is shot in shell.cy.ts; row 34 (sub-second phases) is not produced (see the report).
import { addDemo, cardRow, insert, prepare, shoot, showcaseRoot } from '../../support/showcase.ts';

const SLOW_MS = 2000;
const HOLD_MS = 120_000;

/** An exporter that waits before each file, so the row is seen mid-import. */
function addSlow(spec: string, delay = SLOW_MS): void {
  const out = showcaseRoot(spec);
  cy.addExporter('slow-exporter', 'slow', { root: `${out.stack}/slow`, delay_ms: delay });
}

describe('showcase: dashboard cards', () => {
  it('no card and no exporter: paused banner and the empty text', () => {
    prepare('dash', { folder: false });
    cy.visit('/');
    cy.contains('output', 'No exporters enabled. Imports are paused.').should('be.visible');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');
    shoot('dashboard/empty-no-exporter', { base: true });
  });

  it('an exporter on, no card, no imports yet', () => {
    prepare('dash');
    cy.visit('/');
    cy.contains('Plug in a camera or card reader, or upload photos.').should('be.visible');
    cy.contains('No imports yet').should('be.visible');
    shoot('dashboard/empty-with-exporter');
  });

  it('status strip: Immich reachable', () => {
    prepare('dash');
    addDemo('exporters', 'immich');
    cy.visit('/');
    cy.contains('span', /^Immich/).find('[data-tone="ok"]').should('have.text', 'reachable');
    shoot('dashboard/strip-immich-reachable');
  });

  it('status strip: Immich unreachable', () => {
    prepare('dash');
    addDemo('exporters', 'immich', { config: { url: 'http://127.0.0.1:9', api_key: 'demo-immich-key', album_template: '{card}' } });
    cy.visit('/');
    cy.contains('span', /^Immich/).find('[data-tone="fail"]').should('have.text', 'unreachable');
    shoot('dashboard/strip-immich-unreachable');
  });

  it('status strip: a root that is not mounted', () => {
    prepare('dash', { folder: false });
    // /tmp is on the container's own disk (the hooks overlay allows it as a root): not a mount, whereas /import/<folder> is on one.
    cy.addFolderExporter('nas', '/tmp', { require_mountpoint: true });
    cy.visit('/');
    cy.contains('[data-tone="warn"]', 'not mounted').should('be.visible');
    shoot('dashboard/strip-not-mounted');
  });

  it('auto-import not saved', () => {
    prepare('dash');
    cy.visit('/');
    cy.intercept('PUT', '/api/settings', { statusCode: 500, body: { error: 'The settings could not be saved' } });
    cy.contains('label', 'Auto-import').find('input').uncheck();
    cy.contains('Auto-import not saved').should('be.visible');
    shoot('dashboard/auto-import-not-saved');
  });

  it('a card detected with auto-import off', () => {
    prepare('dash', { general: { auto_import: false } });
    cy.visit('/');
    insert('basic');
    cardRow('basic').contains('[data-tone]', /^Waiting$/).should('be.visible');
    cardRow('basic').contains('p', 'Auto-import is off').should('be.visible');
    shoot('dashboard/card-detected-auto-off');
  });

  it('a card waiting for rules (ask on a new card)', () => {
    prepare('dash', { general: { ask_on_new_card: true } });
    cy.visit('/');
    insert('basic');
    cardRow('basic').contains('Set rules first').should('be.visible');
    shoot('dashboard/card-set-rules-first');
  });

  it('a card with no camera folders', () => {
    prepare('dash');
    cy.visit('/');
    insert('usb-stick');
    cardRow('usb-stick').contains('No camera folders').should('be.visible');
    shoot('dashboard/card-not-camera');
  });

  it('an ignored card', () => {
    prepare('dash', { general: { auto_import: false } });
    cy.visit('/');
    insert('basic');
    cardRow('basic').contains('button', 'Ignore').click();
    cardRow('basic').contains('[data-tone]', /^Ignored$/).should('be.visible');
    shoot('dashboard/card-ignored');
  });

  it('no exporter enabled: the way to Settings replaces Import', () => {
    prepare('dash', { folder: false });
    cy.visit('/');
    insert('basic');
    cardRow('basic').should('be.visible');
    cardRow('basic').contains('No exporters enabled').should('be.visible');
    shoot('dashboard/card-no-exporter');
  });

  it('a failed action inline: Cannot reach AIM', () => {
    prepare('dash', { general: { auto_import: false } });
    cy.visit('/');
    cy.intercept('POST', '/api/devices/*/import', { forceNetworkError: true });
    insert('basic');
    cardRow('basic').contains('button', 'Import ▾').click();
    cardRow('basic').contains('button', /^Import$/).click();
    cardRow('basic').contains('Cannot reach AIM. Try again.').should('be.visible');
    shoot('dashboard/card-action-failed');
  });

  it('a card importing with two exporters, then its Cancel prompt', () => {
    prepare('dash');
    addSlow('dash');
    cy.visit('/');
    insert('big');
    cardRow('big').contains('[data-tone]', 'Importing').should('be.visible');
    cardRow('big').contains('p', /^copying · \d+\/\d+ · /, { timeout: 30_000 }).should('be.visible');
    cardRow('big').find('progress[aria-label="Import of big"]').should('be.visible');
    shoot('dashboard/card-importing');
    cardRow('big').contains('button', 'Cancel').click();
    cardRow('big').contains('Cancel this import?').should('be.visible');
    shoot('dashboard/card-cancel-prompt');
  });

  it('a card in the transforming phase', () => {
    prepare('dash');
    addDemo('transforms', 'proxy', { id: 'slow', type: 'slow-transform', name: 'Slow transform', apply_to: { kinds: ['photo'] }, config: { delay_ms: HOLD_MS } });
    cy.visit('/');
    insert('basic');
    cardRow('basic').contains('p', /^transforming · /, { timeout: 30_000 }).should('be.visible');
    shoot('dashboard/card-transforming');
  });

  it('a card in the uploading phase', () => {
    prepare('dash', { folder: false });
    cy.addExporter('slow-upload-exporter', 'slowup', { delay_ms: HOLD_MS });
    cy.visit('/');
    insert('basic');
    cardRow('basic').contains('p', /^uploading · /, { timeout: 30_000 }).should('be.visible');
    shoot('dashboard/card-uploading');
  });

  it('a second card queued behind max_concurrent_jobs 1', () => {
    prepare('dash', { general: { max_concurrent_jobs: 1 } });
    addSlow('dash');
    cy.visit('/');
    insert('big');
    cardRow('big').contains('[data-tone]', 'Importing').should('be.visible');
    insert('basic');
    cardRow('basic').contains('p', /^(queued|mounting) · /).should('be.visible');
    shoot('dashboard/card-queued');
  });

  it('two cards importing at once', () => {
    prepare('dash');
    addSlow('dash');
    cy.visit('/');
    insert('big');
    insert('many');
    cy.contains('li', 'many', { timeout: 30_000 }).should('be.visible');
    cardRow('big').contains('[data-tone]', 'Importing').should('be.visible');
    cardRow('many').contains('[data-tone]', 'Importing').should('be.visible');
    shoot('dashboard/two-cards-importing');
  });

  it('a card safe to remove, the Import menu open, a recent job', () => {
    prepare('dash');
    cy.visit('/');
    insert('basic');
    cardRow('basic').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 60_000 }).should('be.visible');
    cy.contains('h2', 'Recent jobs').parent().next().find('tbody tr').should('have.length', 1);
    cardRow('basic').contains('button', 'Import ▾').click();
    cardRow('basic').contains('label', 'nas').find('input[type=checkbox]').should('be.checked');
    shoot('dashboard/card-done-import-menu');
  });

  it('a card unmounted', () => {
    prepare('dash');
    cy.visit('/');
    insert('basic');
    cardRow('basic').contains('[data-tone="ok"]', 'Safe to remove', { timeout: 60_000 }).should('be.visible');
    cardRow('basic').contains('button', 'Unmount').click();
    cardRow('basic').contains('Unmounted').should('be.visible');
    shoot('dashboard/card-unmounted');
  });

  it('auto-import saved, but the worker did not reload', () => {
    prepare('dash');
    cy.visit('/');
    cy.intercept('PUT', '/api/settings', (req) => {
      req.continue((res) => {
        res.body = { ok: true, reloaded: false };
      });
    });
    cy.contains('label', 'Auto-import').find('input').uncheck();
    cy.contains(/did not reload/i).should('be.visible');
    shoot('dashboard/auto-import-not-reloaded');
  });
});
