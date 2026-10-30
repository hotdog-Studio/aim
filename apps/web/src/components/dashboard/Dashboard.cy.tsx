import type { DeviceView, HealthView, JobView, StateSnapshot } from '@aim/core/events';
import { defaultSettings } from '@aim/core/settings';
import { FakeEventSource, installFakeEventSource, streamsOpened } from '../../../cypress/support/fake-event-source.ts';
import { WithRouter, stubRouter } from '../../../cypress/support/router.tsx';
import { emptyState } from '../../hooks/applyEvent.ts';
import type { ExporterRef } from '../../lib/types.ts';
import type { JobListItem } from '../../server/queries.ts';
import { Dashboard } from './Dashboard.tsx';
import type { DashboardProps } from './Dashboard.tsx';

const nas: ExporterRef = { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0 };
const card: DeviceView = { id: 'SONY-1', state: 'waiting', sourceKind: 'fake', label: 'SONY_A7', hasRules: false };
const running: JobView = {
  id: 12,
  volume_id: 'SONY-1',
  status: 'running',
  phase: 'copying',
  files_done: 1,
  files_total: 2,
  bytes_done: 0,
  bytes_total: 0,
  rate_bps: 0,
  eta_s: null,
  exporters: [],
};
const state = (o: Partial<StateSnapshot> = {}): StateSnapshot => ({ ...emptyState, ...o });

const recent = (o: Partial<JobListItem> = {}): JobListItem => ({
  id: 3,
  volume_id: 'SONY-1',
  trigger: 'auto',
  exporters: '["nas"]',
  status: 'partial',
  phase: 'finishing',
  files_total: 340,
  files_done: 330,
  files_skipped: 0,
  files_failed: 10,
  files_ignored: 0,
  files_partial: 0,
  bytes_total: 6e9,
  bytes_done: 5.9e9,
  photos: 300,
  videos: 40,
  date_min: null,
  date_max: null,
  message: null,
  started_at: '2026-10-27T18:42:10.000Z',
  finished_at: '2026-10-27T18:50:00.000Z',
  retry_of: null,
  nickname: 'Holiday card',
  label: 'SONY_A7',
  exporter_summary: [],
  ...o,
});

function mountDashboard(props: Partial<DashboardProps> = {}): void {
  cy.mount(
    <WithRouter router={stubRouter()}>
      <Dashboard initial={state()} recent={[]} exporters={[nas]} autoImport serviceOk tz="UTC" {...props} />
    </WithRouter>,
  );
}

/** The health the worker reports (`HealthView`): one Immich instance, one destination root, one notifier. */
const health: HealthView = {
  worker_version: '1.5.0',
  schema: 7,
  immich: { photos: { ok: true, message: 'Immich v1.135.3', checked_at: '2026-10-29T10:00:00.000Z' } },
  roots: { nas: { path: '/mnt/nas', free_bytes: 412e9, mounted: true } },
  notifiers: { phone: { ok: true, at: '2026-10-29T09:58:00.000Z' } },
};

describe('<Dashboard>', () => {
  installFakeEventSource();

  it('shows the empty state and no recent jobs', () => {
    mountDashboard();
    cy.contains('Plug in a camera or card reader.').should('be.visible');
    cy.contains('No imports yet').should('be.visible');
    cy.contains('Imports are paused').should('not.exist');
  });

  it('shows the paused banner with a link to Settings when no exporter is enabled', () => {
    mountDashboard({ exporters: [{ ...nas, enabled: false }] });
    cy.contains('No exporters enabled. Imports are paused.').find('a').should('have.attr', 'href', '/settings');
  });

  it('shows the paused banner when the worker reports paused', () => {
    mountDashboard({ initial: state({ paused: true }) });
    cy.contains('No exporters enabled. Imports are paused.').should('be.visible');
  });

  it('lists recent jobs linking into the catalogue', () => {
    mountDashboard({
      recent: [recent(), recent({ id: 2, nickname: null, status: 'success', started_at: '2026-10-26T09:00:00Z' })],
      tz: 'Europe/Berlin', // the container's zone: CET, one hour ahead of UTC on these dates
    });
    cy.contains('a', '2026-10-27 19:42').should('have.attr', 'href', '/jobs/3');
    cy.contains('tr', '2026-10-27 19:42').within(() => {
      cy.contains('Holiday card');
      cy.contains('[data-tone]', 'partial').should('have.attr', 'data-tone', 'warn');
      cy.contains('330/340');
      cy.contains('5.9 GB').should('have.css', 'font-family').and('match', /monospace/);
    });
    cy.contains('tr', '2026-10-26 10:00').within(() => {
      cy.contains('SONY_A7');
      cy.contains('[data-tone]', 'success').should('have.attr', 'data-tone', 'ok');
    });
    cy.contains('a', 'All jobs').should('have.attr', 'href', '/jobs');
  });

  it('sends each device command to its route', () => {
    cy.intercept('POST', '/api/devices/SONY-1/import', { statusCode: 202, body: { job_id: 12 } }).as('import');
    cy.intercept('POST', '/api/devices/SONY-1/unmount', { statusCode: 204 }).as('unmount');
    cy.intercept('PATCH', '/api/volumes/SONY-1', { statusCode: 200, body: {} }).as('ignore');
    mountDashboard({ initial: state({ devices: [card] }) });
    cy.contains('button', 'Import ▾').click();
    cy.contains('button', /^Import$/).click();
    cy.wait('@import').its('request.body').should('deep.equal', {});
    cy.contains('button', 'Unmount').click();
    cy.wait('@unmount');
    cy.contains('button', 'Ignore').click();
    cy.wait('@ignore').its('request.body').should('deep.equal', { ignored: true });
  });

  it('sends an exporter override and shows a refusal inline', () => {
    const photos: ExporterRef = { id: 'photos', type: 'immich', name: 'Immich', enabled: true, order: 1 };
    cy.intercept('POST', '/api/devices/SONY-1/import', { statusCode: 409, body: { error: 'Already importing' } }).as('import');
    mountDashboard({ initial: state({ devices: [card] }), exporters: [nas, photos] });
    cy.contains('button', 'Import ▾').click();
    cy.contains('label', 'NAS').find('input').uncheck();
    cy.contains('button', /^Import$/).click();
    cy.wait('@import').its('request.body').should('deep.equal', { exporters: ['photos'] });
    cy.get('[role=alert]').should('have.text', 'Already importing');
  });

  it('cancels the running job of an importing card', () => {
    cy.intercept('POST', '/api/jobs/12/cancel', { statusCode: 204 }).as('cancel');
    mountDashboard({ initial: state({ devices: [{ ...card, state: 'importing', jobId: 12 }], jobs: [running] }) });
    cy.contains('copying · 1/2').should('be.visible');
    cy.contains('button', 'Cancel').click();
    cy.contains('button', 'Yes, cancel').click();
    cy.wait('@cancel').its('request.method').should('equal', 'POST');
  });

  it('turns auto-import off by saving the whole settings document', () => {
    const settings = { ...defaultSettings(), exporters: [{ ...nas, config: { root: '/mnt/nas' } }] };
    cy.intercept('GET', '/api/settings', { body: { settings, plugins: [], plugin_errors: [] } }).as('get');
    cy.intercept('PUT', '/api/settings', { body: { ok: true, reloaded: true } }).as('put');
    mountDashboard();
    cy.contains('label', 'Auto-import').find('input').uncheck();
    cy.wait('@get');
    cy.wait('@put')
      .its('request.body')
      .should('deep.equal', { ...settings, general: { ...settings.general, auto_import: false } });
    cy.contains('label', 'Auto-import').find('input').should('not.be.checked').and('be.enabled');
    cy.get('[role=alert]').should('not.exist');
    cy.contains('did not reload').should('not.exist');
  });

  it('holds the toggle disabled while its save is in flight', () => {
    cy.intercept('GET', '/api/settings', { body: { settings: defaultSettings(), plugins: [], plugin_errors: [] } });
    cy.intercept('PUT', '/api/settings', (req) => req.reply({ delay: 500, body: { ok: true, reloaded: true } })).as('put');
    mountDashboard();
    cy.contains('label', 'Auto-import').find('input').uncheck();
    cy.contains('label', 'Auto-import').find('input').should('be.disabled').and('not.be.checked');
    cy.wait('@put');
    cy.contains('label', 'Auto-import').find('input').should('be.enabled').and('not.be.checked');
    cy.get('@put.all').should('have.length', 1);
  });

  it('says when auto-import is saved but the worker did not reload it (R85)', () => {
    cy.intercept('GET', '/api/settings', { body: { settings: defaultSettings(), plugins: [], plugin_errors: [] } });
    cy.intercept('PUT', '/api/settings', { body: { ok: true, reloaded: false } }).as('put');
    mountDashboard();
    cy.contains('label', 'Auto-import').find('input').uncheck();
    cy.wait('@put');
    cy.contains('output', 'Saved, but the worker did not reload; it picks the change up at its next start.').should('have.class', 'text-amber-700');
    cy.contains('label', 'Auto-import').find('input').should('not.be.checked');
    cy.get('[role=alert]').should('not.exist');
  });

  it('puts the toggle back and says why when the save fails', () => {
    cy.intercept('GET', '/api/settings', { body: { settings: defaultSettings(), plugins: [], plugin_errors: [] } });
    cy.intercept('PUT', '/api/settings', { statusCode: 503, body: { error: 'Import service restarting' } }).as('put');
    mountDashboard();
    cy.contains('label', 'Auto-import').find('input').uncheck();
    cy.wait('@put');
    cy.get('[role=alert]').should('have.text', 'Auto-import not saved: Import service restarting');
    cy.contains('label', 'Auto-import').find('input').should('be.checked').and('be.enabled');
  });

  it("names a refusal's reasons, not the word validation", () => {
    cy.intercept('GET', '/api/settings', { body: { settings: defaultSettings(), plugins: [], plugin_errors: [] } });
    cy.intercept('PUT', '/api/settings', {
      statusCode: 400,
      body: { error: 'validation', errors: [{ path: 'exporters.1.type', message: 'Unknown exporter type "gone"' }] },
    }).as('put');
    mountDashboard();
    cy.contains('label', 'Auto-import').find('input').uncheck();
    cy.wait('@put');
    cy.get('[role=alert]').should('have.text', 'Auto-import not saved: exporters.1.type: Unknown exporter type "gone"');
    cy.contains('label', 'Auto-import').find('input').should('be.checked');
  });

  it('shows both rows when two cards share an id, the held one with its warning', () => {
    const held = { ...card, nickname: 'Second card', warning: 'Another connected card has the same ID' };
    cy.spy(window.console, 'error').as('consoleError'); // React reports duplicate keys here
    mountDashboard({ initial: state({ devices: [card, held] }) });
    cy.contains('li', 'SONY_A7').should('be.visible');
    cy.contains('li', 'Second card').should('contain', 'Another connected card has the same ID');
    cy.get('@consoleError').should('not.have.been.called');
  });

  it('refreshes the page when any job finishes, so Recent jobs lists it', () => {
    const other: JobView = { ...running, id: 13, volume_id: 'GOPRO-1' };
    cy.intercept('GET', '/api/state', { body: state({ jobs: [running, other] }) }).as('state');
    mountDashboard({ initial: state({ jobs: [running, other] }) });
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    cy.wait('@state');
    cy.get('@refresh').should('not.have.been.called');
    cy.then(() => FakeEventSource.latest().emit({ type: 'job', job: { ...running, status: 'partial', files_done: 2 } }));
    cy.get('@refresh').should('have.been.calledOnce');
    cy.then(() => FakeEventSource.latest().emit({ type: 'job', job: { ...other, status: 'success', files_done: 2 } }));
    cy.get('@refresh').should('have.been.calledTwice');
  });

  it("follows the worker's paused flag and health from its state frames", () => {
    cy.intercept('GET', '/api/state', { body: state() }).as('state');
    mountDashboard();
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    cy.wait('@state');
    cy.contains('Imports are paused').should('not.exist');
    // The worker sends a state frame when paused or health changes (its own `paused`: no exporter enabled).
    cy.then(() => FakeEventSource.latest().emit({ type: 'state', state: state({ paused: true, health }) }));
    cy.contains('No exporters enabled. Imports are paused.').should('be.visible');
    cy.contains('[title]', 'Immich').should('have.attr', 'title', 'Immich v1.135.3').find('[data-tone]').should('have.text', 'reachable');
    cy.contains('.font-mono', '/mnt/nas').parent().find('[data-tone]').should('have.text', '412 GB free');
    cy.then(() => FakeEventSource.latest().emit({ type: 'state', state: state({ paused: false, health }) }));
    cy.contains('Imports are paused').should('not.exist');
    cy.get('@refresh').should('not.have.been.called');
  });

  it('follows the live stream: new device rows and the service status', () => {
    cy.intercept('GET', '/api/state', { statusCode: 503, body: { error: 'Import service restarting' } });
    mountDashboard({ serviceOk: false });
    cy.contains('Service').find('[data-tone]').should('have.text', 'down');
    streamsOpened(1).then(() => {
      const es = FakeEventSource.latest();
      es.open();
      es.emit({ type: 'device', device: { ...card, newFiles: 42 } });
    });
    cy.contains('Service').find('[data-tone]').should('have.text', 'ok');
    cy.contains('SONY_A7');
    cy.contains('42 new files');
    cy.contains('Plug in a camera or card reader.').should('not.exist');
    cy.then(() => FakeEventSource.latest().fail());
    cy.contains('Service').find('[data-tone]').should('have.text', 'down');
  });
});
