import type { DeviceView, HealthView, JobView, StateSnapshot } from '@aim/core/events';
import { defaultSettings } from '@aim/core/settings';
import type { UploadCheck } from '@aim/core/upload';
import { useState } from 'react';
import type { ReactElement } from 'react';
import { FakeEventSource, holdStateFetches, installFakeEventSource, streamsOpened } from '../../../cypress/support/fake-event-source.ts';
import { WithRouter, stubRouter } from '../../../cypress/support/router.tsx';
import { emptyState } from '../../hooks/applyEvent.ts';
import { EventsProvider, useUnreadCount } from '../../hooks/EventsProvider.tsx';
import type { ExporterRef } from '../../lib/types.ts';
import { UploadEngine } from '../../lib/upload/engine.ts';
import type { JobListItem, VolumeListItem } from '../../server/queries.ts';
import { UploadProvider } from '../upload/UploadProvider.tsx';
import { Dashboard } from './Dashboard.tsx';
import type { DashboardProps } from './Dashboard.tsx';

const nas: ExporterRef = { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0 };
const card: DeviceView = { id: 'SONY-1', state: 'waiting', sourceKind: 'fake', sourceName: 'Fake cards', capabilities: { mounts: false, camera: false, cameraFolders: true, removable: true }, label: 'SONY_A7', hasRules: false };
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
  audio: 0,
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

const EMPTY = 'Plug in a camera or card reader, or upload photos.';
const RESUME = 'Pick the same photos again to resume; what already arrived is kept.';
/** The engine's storage key: this browser's id, its card and a remembered upload (R250). */
const KEY = 'aim.upload';
/** The session flag a Close of the upload panel leaves (D14). */
const CLOSED = 'aim.upload.closed';
const WAITING = 'An upload is waiting — Open';
const KITCHEN = 'b'.repeat(32);
const PIXEL = 'c'.repeat(32);

/** A row of GET /api/volumes. */
const volume = (o: Partial<VolumeListItem> = {}): VolumeListItem => ({
  id: 'SONY-1',
  label: 'SONY_A7',
  vendor: 'Sony',
  model: 'ILCE-7M4',
  fstype: 'exfat',
  size: 64e9,
  nickname: null,
  ignored: 0,
  rules: null,
  first_seen: '2026-10-20T10:00:00.000Z',
  last_seen: '2026-11-04T10:00:00.000Z',
  source_state: null,
  history_floor: null,
  job_count: 3,
  file_count: 340,
  last_job_at: null,
  rules_errors: [],
  ...o,
});
/** A camera card and two upload cards, one renamed on Cards. */
const VOLUMES: VolumeListItem[] = [
  volume(),
  volume({ id: `upload-${KITCHEN}`, label: 'iPad · Safari', nickname: 'Kitchen iPad', vendor: null, model: 'Upload', fstype: 'upload' }),
  volume({ id: `upload-${PIXEL}`, label: 'Android · Chrome', vendor: null, model: 'Upload', fstype: 'upload' }),
];

const CHECKED: UploadCheck = { send: [0], skipped: [], ignored: [], bytes_to_send: 4 };
const reply = (body: unknown): Promise<Response> => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

/**
 * The app shell's engine behind a stubbed fetch, as `UploadPanel.cy.tsx` drives it: the check sends
 * the one file picked; job 7's offsets say receiving, its file 0 not arrived yet.
 */
function stubEngine(): UploadEngine {
  const fetch = (input: RequestInfo | URL): Promise<Response> =>
    String(input) === '/api/uploads/check'
      ? reply(CHECKED)
      : reply({ job_id: 7, status: 'running', phase: 'receiving', files: [{ n: 0, offset: 0, done: false }] });
  return new UploadEngine({ fetch });
}

/** One 4-byte photo, as the panel's photo input hands it over. */
function pickOne(): void {
  cy.get('input[type=file][multiple]').selectFile({ contents: Cypress.Buffer.from('ph0!'), fileName: 'IMG_0001.JPG' }, { force: true });
}

/** Mounted as the app shell has it: under the upload provider, in the page's centred column. */
function mountDashboard(props: Partial<DashboardProps> = {}, engine: UploadEngine = stubEngine()): void {
  cy.mount(
    <WithRouter router={stubRouter()}>
      <UploadProvider engine={engine}>
        <div className="mx-auto max-w-5xl px-4">
          <Dashboard initial={state()} recent={[]} exporters={[nas]} autoImport serviceOk tz="UTC" {...props} />
        </div>
      </UploadProvider>
    </WithRouter>,
  );
}

/** The provider over a page that comes and goes, as moving to Jobs and back does in the app shell. */
function Shell({ engine }: Readonly<{ engine: UploadEngine }>): ReactElement {
  const [onDashboard, setOnDashboard] = useState(true);
  return (
    <UploadProvider engine={engine}>
      <button type="button" onClick={() => setOnDashboard(!onDashboard)}>
        {onDashboard ? 'To Jobs' : 'To Dashboard'}
      </button>
      {onDashboard && <Dashboard initial={state()} recent={[]} exporters={[nas]} autoImport serviceOk tz="UTC" />}
    </UploadProvider>
  );
}

/** The box of the first `selector` whose text includes `text`. */
function boxOf(doc: Document, selector: string, text: string): DOMRect {
  const el = Array.from(doc.querySelectorAll(selector)).find((e) => e.textContent?.includes(text));
  if (el === undefined) throw new Error(`No ${selector} holding "${text}"`);
  return el.getBoundingClientRect();
}

/** The health the worker reports (`HealthView`): one Immich instance, one destination root, one notifier. */
const health: HealthView = {
  worker_version: '1.5.0',
  schema: 7,
  immich: { photos: { ok: true, message: 'Immich v1.135.3', checked_at: '2026-10-29T10:00:00.000Z' } },
  roots: { nas: { path: '/mnt/nas', free_bytes: 412e9, mounted: true } },
  notifiers: { phone: { ok: true, at: '2026-10-29T09:58:00.000Z' } },
  settings_repairs: [],
  tools: [],
  tools_checked: true,
};

describe('<Dashboard>', () => {
  installFakeEventSource();
  holdStateFetches();

  beforeEach(() => {
    localStorage.removeItem(KEY);
    sessionStorage.removeItem(CLOSED);
    cy.intercept('GET', '/api/volumes', { body: VOLUMES }).as('volumes');
  });

  afterEach(() => {
    cy.document().then((doc) => doc.head.querySelector('meta[name="aim-csrf"]')?.remove());
  });

  it('shows only the upload button and the empty state with no devices and the panel closed, and no recent jobs', () => {
    mountDashboard();
    cy.contains('button', 'Upload photos…').should('be.visible').and('have.class', 'bg-blue-600'); // the primary look
    cy.contains('p', EMPTY).should('be.visible');
    cy.get('button').should(($buttons) => {
      expect($buttons.toArray().map((b) => b.textContent)).to.deep.equal(['Upload photos…']);
    });
    cy.get('ul').should('not.exist');
    cy.contains('h2', 'Upload photos').should('not.exist');
    cy.contains('No imports yet').should('be.visible');
    cy.contains('Imports are paused').should('not.exist');
    cy.get('@volumes.all').should('have.length', 0); // the cards are read only when the panel opens
  });

  it('opens the upload panel inline under the button and above the rows, with the upload cards read as it opens', () => {
    mountDashboard({ initial: state({ devices: [card] }) });
    cy.contains('button', 'Upload photos…').click();
    cy.wait('@volumes');
    cy.contains('h2', 'Upload photos').should('be.visible');
    cy.document().should((doc) => {
      const button = boxOf(doc, 'button', 'Upload photos…');
      const panel = boxOf(doc, 'section', 'Upload as');
      const row = boxOf(doc, 'li', 'SONY_A7');
      expect(panel.top, 'the panel under the button').to.be.at.least(button.bottom);
      expect(row.top, 'the rows under the panel').to.be.at.least(panel.bottom);
    });
    cy.get('dialog, [role=dialog], [aria-modal]').should('not.exist'); // inline, never a modal
    // "Upload as": the upload cards by nickname, else label; never the camera card.
    cy.contains('label', 'Upload as')
      .find('option')
      .should(($options) => {
        expect($options.toArray().map((o) => o.textContent)).to.deep.equal(['Kitchen iPad', 'Android · Chrome', 'New device…']);
      });
    cy.contains('li', 'SONY_A7').should('be.visible');
  });

  it('leaves an ignored upload card out of "Upload as" (R270)', () => {
    const ignored = volume({ id: `upload-${'e'.repeat(32)}`, label: 'Old laptop', vendor: null, model: 'Upload', fstype: 'upload', ignored: 1 });
    cy.intercept('GET', '/api/volumes', { body: [...VOLUMES, ignored] }).as('volumes');
    mountDashboard();
    cy.contains('button', 'Upload photos…').click();
    cy.wait('@volumes');
    cy.contains('label', 'Upload as')
      .find('option')
      .should(($options) => {
        expect($options.toArray().map((o) => o.textContent)).to.deep.equal(['Kitchen iPad', 'Android · Chrome', 'New device…']);
      });
    cy.contains('option', 'Old laptop').should('not.exist');
  });

  it('says in the panel when the device list cannot be read, until a later opening reads it', () => {
    const unread = "The device list could not be read; uploading as this browser's own device.";
    cy.intercept('GET', '/api/volumes', { statusCode: 503, body: { error: 'Import service restarting' } }).as('down');
    mountDashboard();
    cy.contains('button', 'Upload photos…').click();
    cy.wait('@down');
    cy.contains('section', 'Upload as').contains('p', unread).should('be.visible');
    cy.intercept('GET', '/api/volumes', { body: VOLUMES }).as('volumes');
    cy.contains('button', 'Close').click();
    cy.contains('button', 'Upload photos…').click();
    cy.wait('@volumes');
    cy.contains('label', 'Upload as').find('option').first().should('have.text', 'Kitchen iPad');
    cy.contains(unread).should('not.exist');
  });

  it("hands the panel the Import ▾ exporters, and reads the cards again each time it opens", () => {
    const photos: ExporterRef = { id: 'photos', type: 'immich', name: 'Immich', enabled: true, order: 1 };
    mountDashboard({ exporters: [nas, photos] });
    cy.contains('button', 'Upload photos…').click();
    pickOne();
    cy.contains('1 new · 0 already imported · 4 B to send').should('be.visible');
    cy.contains('inherits card rules: NAS, Immich').should('be.visible');
    cy.contains('button', 'Close').click();
    cy.contains('h2', 'Upload photos').should('not.exist');
    cy.contains('button', 'Upload photos…').click();
    cy.contains('1 new · 0 already imported · 4 B to send').should('be.visible'); // the engine kept the pick
    cy.get('@volumes.all').should('have.length', 2);
  });

  it('keeps the panel open, with its pick, when the page is left and come back to', () => {
    cy.mount(
      <WithRouter router={stubRouter()}>
        <Shell engine={stubEngine()} />
      </WithRouter>,
    );
    cy.contains('button', 'Upload photos…').click();
    pickOne();
    cy.contains('1 file · 4 B').should('be.visible');
    cy.contains('button', 'To Jobs').click();
    cy.contains('h2', 'Upload photos').should('not.exist');
    cy.contains('button', 'To Dashboard').click();
    cy.contains('h2', 'Upload photos').should('be.visible');
    cy.contains('1 file · 4 B').should('be.visible');
  });

  it('opens the panel by itself when a reloaded page finds its upload waiting, so the resume prompt shows (R250)', () => {
    localStorage.setItem(KEY, JSON.stringify({ id: KITCHEN, cardId: KITCHEN, job: { jobId: 7, files: [[0, 'd'.repeat(32), 4]] } }));
    mountDashboard();
    cy.contains(RESUME).should('be.visible');
    cy.contains('label', 'Upload as').find('option:selected').should('have.text', 'Kitchen iPad (this device)');
    // Closed by hand, it stays closed.
    cy.contains('button', 'Close').click();
    cy.contains(RESUME).should('not.exist');
    cy.contains('button', 'Upload photos…').should('be.visible');
  });

  describe('a Close that sticks for the browser session (D14)', () => {
    const remember = (): void =>
      localStorage.setItem(KEY, JSON.stringify({ id: KITCHEN, cardId: KITCHEN, job: { jobId: 7, files: [[0, 'd'.repeat(32), 4]] } }));

    it('shows one line, "An upload is waiting — Open", after the Close, and Open brings the panel back with the resume prompt', () => {
      remember();
      mountDashboard();
      cy.contains(RESUME).should('be.visible');
      cy.contains(WAITING).should('not.exist'); // open: no line
      cy.contains('button', 'Close').click();
      cy.contains(RESUME).should('not.exist');
      cy.contains('p', WAITING).should('be.visible').find('button').should('have.text', 'Open').and('have.length', 1);
      cy.contains('p', WAITING).should('have.length', 1);
      cy.wrap(null).should(() => {
        expect(sessionStorage.getItem(CLOSED)).to.equal('1');
      });
      cy.contains('button', 'Open').click();
      cy.contains(RESUME).should('be.visible');
      cy.contains(WAITING).should('not.exist');
      cy.wrap(null).should(() => {
        // Chai property assertion (Sonar S5906 asks for .to.be.null); the rule below flags every such property.
        // eslint-disable-next-line @typescript-eslint/no-unused-expressions
        expect(sessionStorage.getItem(CLOSED)).to.be.null;
      });
    });

    it('never shows the line, not even for a frame, on its way to opening the panel by itself', () => {
      remember();
      let seen = false;
      const watcher = new MutationObserver((records) => {
        if (records.some((r) => Array.from(r.addedNodes).some((n) => n.textContent?.includes('An upload is waiting')))) seen = true;
      });
      watcher.observe(document.body, { childList: true, subtree: true });
      mountDashboard();
      cy.contains(RESUME).should('be.visible');
      cy.wrap(null).should(() => {
        expect(seen, 'the line was in the page at some point').to.equal(false);
      });
      cy.then(() => watcher.disconnect());
    });

    it('does not open the panel by itself on a later visit of the same session, and shows the line instead', () => {
      remember();
      sessionStorage.setItem(CLOSED, '1');
      mountDashboard();
      cy.contains('p', WAITING).should('be.visible');
      cy.contains('button', 'Upload photos…').should('be.visible');
      cy.contains('h2', 'Upload photos').should('not.exist');
      cy.contains(RESUME).should('not.exist');
    });

    it('shows no line when no upload waits, closed or not', () => {
      sessionStorage.setItem(CLOSED, '1');
      mountDashboard();
      cy.contains('p', EMPTY).should('be.visible');
      cy.contains(WAITING).should('not.exist');
    });

    it('lets the "Upload photos…" button reopen it as well, and the line goes', () => {
      remember();
      sessionStorage.setItem(CLOSED, '1');
      mountDashboard();
      cy.contains('button', 'Upload photos…').click();
      cy.contains(RESUME).should('be.visible');
      cy.contains(WAITING).should('not.exist');
    });

    describe('where sessionStorage is blocked', () => {
      let own: PropertyDescriptor | undefined;

      beforeEach(() => {
        own = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
      });

      afterEach(() => {
        Reflect.deleteProperty(window, 'sessionStorage');
        if (own !== undefined) Object.defineProperty(window, 'sessionStorage', own);
      });

      it('renders right: opens by itself as before, and a Close shows the line for this page', () => {
        remember();
        Object.defineProperty(window, 'sessionStorage', {
          configurable: true,
          get: () => {
            throw new DOMException('denied', 'SecurityError');
          },
        });
        mountDashboard();
        cy.contains(RESUME).should('be.visible');
        cy.contains('button', 'Close').click();
        cy.contains(RESUME).should('not.exist');
        cy.contains('p', WAITING).should('be.visible'); // this page remembers the Close in memory, not in storage
      });
    });
  });

  it("posts an upload row's Go on without the rest to its job's finish route, with the page's CSRF token (R248b)", () => {
    cy.document().then((doc) => {
      const meta = doc.createElement('meta');
      meta.name = 'aim-csrf';
      meta.content = 'csrf-80b';
      doc.head.appendChild(meta);
    });
    cy.intercept('POST', '/api/uploads/21/finish', { statusCode: 204 }).as('finish');
    const upload: DeviceView = {
      id: `upload-${KITCHEN}`,
      state: 'importing',
      sourceKind: 'upload',
      sourceName: 'Upload',
      capabilities: { mounts: false, camera: false, cameraFolders: false, removable: false },
      label: 'iPad · Safari',
      nickname: 'Kitchen iPad',
      model: 'Upload',
      hasRules: false,
      jobId: 21,
    };
    const waiting: JobView = {
      ...running,
      id: 21,
      volume_id: upload.id,
      phase: 'receiving',
      waiting: { reason: 'browser', gives_up_at: new Date(Date.now() + 28 * 60_000).toISOString() },
    };
    mountDashboard({ initial: state({ devices: [upload], jobs: [waiting] }) });
    cy.contains('li', 'Kitchen iPad').contains('[data-tone]', 'Waiting for the browser').should('be.visible');
    cy.contains('button', 'Go on without the rest').click();
    cy.wait('@finish').its('request.headers').should('have.property', 'x-aim-csrf', 'csrf-80b');
    cy.get('[role=alert]').should('not.exist');
  });

  it('offers Go on without the rest only on an upload, whose browser the job waits for', () => {
    const waiting: JobView = { ...running, waiting: { reason: 'browser', gives_up_at: new Date(Date.now() + 60_000).toISOString() } };
    mountDashboard({ initial: state({ devices: [{ ...card, state: 'importing', jobId: 12 }], jobs: [waiting] }) });
    cy.contains('li', 'SONY_A7').find('button').should(($buttons) => {
      expect($buttons.toArray().map((b) => b.textContent)).to.deep.equal(['Cancel']);
    });
  });

  it('fits a phone: the button and the open panel stay inside the page, with no sideways scroll', () => {
    cy.viewport(375, 812);
    mountDashboard({ initial: state({ devices: [card] }) });
    cy.contains('button', 'Upload photos…').click();
    cy.wait('@volumes'); // the chooser has its longest names
    pickOne();
    cy.contains('inherits card rules: NAS').should('be.visible');
    cy.get('button, select').each(($el) => {
      expect($el[0]!.getBoundingClientRect().right).to.be.at.most(375 - 16); // inside the page's gutter
    });
    cy.document().should((doc) => {
      expect(doc.documentElement.scrollWidth).to.be.at.most(doc.documentElement.clientWidth);
    });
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

  it('imports a "No camera folders" card by hand through the same route as a camera card (D54)', () => {
    cy.intercept('POST', '/api/devices/SONY-1/import', { statusCode: 202, body: { job_id: 13 } }).as('import');
    mountDashboard({ initial: state({ devices: [{ ...card, state: 'not_camera' }] }) });
    cy.contains('A manual Import imports everything on this card').should('be.visible');
    cy.contains('button', 'Import ▾').click();
    cy.contains('button', /^Import$/).click();
    cy.wait('@import').its('request.body').should('deep.equal', {});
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

  it('saves with the revision it read (Task 148, 104)', () => {
    const settings = defaultSettings();
    cy.intercept('GET', '/api/settings', { body: { settings, revision: 7, plugins: [], plugin_errors: [] } });
    cy.intercept('PUT', '/api/settings', { body: { ok: true, reloaded: true, revision: 8 } }).as('put');
    mountDashboard();
    cy.contains('label', 'Auto-import').find('input').uncheck();
    cy.wait('@put')
      .its('request.body')
      .should('deep.equal', { ...settings, general: { ...settings.general, auto_import: false }, revision: 7 });
    cy.contains('label', 'Auto-import').find('input').should('not.be.checked').and('be.enabled');
    cy.get('[role=alert]').should('not.exist');
  });

  it('re-reads and applies its one key again after a 409, then saves (Task 148, 104)', () => {
    const first = defaultSettings();
    const moved = { ...defaultSettings(), general: { ...first.general, inbox_events: ['elsewhere'] } };
    let reads = 0;
    cy.intercept('GET', '/api/settings', (req) => {
      reads += 1;
      req.reply({ body: { settings: reads === 1 ? first : moved, revision: reads === 1 ? 3 : 4, plugins: [], plugin_errors: [] } });
    }).as('get');
    let writes = 0;
    cy.intercept('PUT', '/api/settings', (req) => {
      writes += 1;
      if (writes === 1) req.reply({ statusCode: 409, body: { error: 'stale', settings: moved, revision: 4 } });
      else req.reply({ body: { ok: true, reloaded: true, revision: 5 } });
    }).as('put');
    mountDashboard();
    cy.contains('label', 'Auto-import').find('input').uncheck();
    cy.wait('@put');
    cy.wait('@put')
      .its('request.body')
      .should('deep.equal', { ...moved, general: { ...moved.general, auto_import: false }, revision: 4 });
    cy.get('@get.all').should('have.length', 2);
    cy.contains('label', 'Auto-import').find('input').should('not.be.checked').and('be.enabled');
    cy.get('[role=alert]').should('not.exist');
  });

  it('puts the toggle back and says why after two 409s in a row (Task 148, 104)', () => {
    cy.intercept('GET', '/api/settings', { body: { settings: defaultSettings(), revision: 3, plugins: [], plugin_errors: [] } }).as('get');
    cy.intercept('PUT', '/api/settings', { statusCode: 409, body: { error: 'stale', settings: defaultSettings(), revision: 4 } }).as('put');
    mountDashboard();
    cy.contains('label', 'Auto-import').find('input').uncheck();
    cy.get('[role=alert]').should('have.text', 'Auto-import not saved: settings changed elsewhere; try again.');
    cy.contains('label', 'Auto-import').find('input').should('be.checked').and('be.enabled');
    cy.get('@put.all').should('have.length', 2);
    cy.get('@get.all').should('have.length', 2);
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
    // The CT dev server's own HMR client may log at any time; nothing else may.
    cy.get('@consoleError')
      .its('args')
      .should((args: unknown[][]) => {
        const logged = args.map((a) => a.map(String).join(' ')).filter((line) => !line.startsWith('[webpack-dev-server]'));
        expect(logged).to.deep.equal([]);
      });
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

  it('shows "N tools missing" from a state frame and drops it when the tool is found (Task 190)', () => {
    cy.intercept('GET', '/api/state', { body: state() }).as('state');
    mountDashboard();
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    cy.wait('@state');
    cy.contains('tools missing').should('not.exist');
    const needing = (found: boolean): HealthView['tools'] => [
      { name: 'ffmpeg', found, ...(found ? { path: '/usr/bin/ffmpeg' } : {}), neededBy: [{ kind: 'core', typeId: 'thumbnails', enabled: true }] },
      { name: 'dnglab', found: false, neededBy: [{ kind: 'transform', typeId: 'dng', enabled: true }] },
    ];
    cy.then(() => FakeEventSource.latest().emit({ type: 'state', state: state({ health: { ...health, tools: needing(false) } }) }));
    cy.contains('[data-tone="warn"]', '2 tools missing').parent().contains('a', 'see Tools').should('have.attr', 'href', '/settings#tools');
    cy.then(() => FakeEventSource.latest().emit({ type: 'state', state: state({ health: { ...health, tools: needing(true) } }) }));
    cy.contains('1 tool missing').should('be.visible');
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
    cy.contains(EMPTY).should('not.exist');
    cy.then(() => FakeEventSource.latest().fail());
    cy.contains('Service').find('[data-tone]').should('have.text', 'down');
  });

  it('reads "down" when the stream fails before it ever opened, and "ok" once it opens (W4f)', () => {
    cy.intercept('GET', '/api/state', { statusCode: 503, body: { error: 'Import service restarting' } });
    mountDashboard();
    cy.contains('Service').find('[data-tone]').should('have.text', 'ok'); // the server's word, until the stream has said anything
    streamsOpened(1).then(() => FakeEventSource.latest().fail());
    cy.contains('Service').find('[data-tone]').should('have.text', 'down');
    cy.then(() => FakeEventSource.latest().open());
    cy.contains('Service').find('[data-tone]').should('have.text', 'ok');
  });

  it('reads "down" when the stream opens and fails in the same tick (W4f)', () => {
    cy.intercept('GET', '/api/state', { statusCode: 503, body: { error: 'Import service restarting' } });
    mountDashboard();
    streamsOpened(1).then(() => {
      const es = FakeEventSource.latest();
      es.open();
      es.fail();
    });
    cy.contains('Service').find('[data-tone]').should('have.text', 'down');
  });

  it('reads "down" when the stream goes silent for 45 s, and "ok" again when it reconnects', () => {
    cy.intercept('GET', '/api/state', { body: state() }).as('state');
    cy.clock(Date.now(), ['setTimeout', 'clearTimeout']); // the hub's silence watchdog and its backoff
    // The delays of the timers the page starts, as EventsProvider.cy.tsx's fakeBackoff records them: the 1 s backoff is armed once the session probe is answered.
    const delays: number[] = [];
    cy.window({ log: false }).then((win) => {
      const set = win.setTimeout;
      win.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
        delays.push(delay ?? 0);
        return Reflect.apply(set, win, [handler, delay, ...args]);
      }) as typeof win.setTimeout;
    });
    mountDashboard();
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    cy.wait('@state');
    cy.contains('Service').find('[data-tone]').should('have.text', 'ok');
    cy.tick(40_000);
    cy.then(() => FakeEventSource.latest().emit({ type: 'ping' })); // a ping is a sign of life
    cy.tick(40_000);
    cy.contains('Service').find('[data-tone]').should('have.text', 'ok');
    cy.tick(5_000); // 45 s since the ping
    cy.contains('Service').find('[data-tone]').should('have.text', 'down');
    const armed = (n: number) =>
      cy.wrap(delays, { log: false }).should((started) => {
        expect(started.filter((ms) => ms === 1_000)).to.have.length(n);
      });
    armed(1); // the session probe waits a second after the stream is lost (design 6.7)
    cy.tick(1_000);
    cy.wait('@state'); // the session probe; its answer arms the 1 s backoff
    armed(2);
    cy.tick(1_000);
    streamsOpened(2).then(() => FakeEventSource.latest().open());
    cy.contains('Service').find('[data-tone]').should('have.text', 'ok');
  });

  it('holds one stream per tab inside the events provider, and still follows it (R322)', () => {
    function Bell(): ReactElement {
      return <output data-cy="unread">{useUnreadCount()}</output>;
    }
    // The answer's count (1, not the provider's 0) shows when the hub has applied the snapshot: an applied
    // snapshot replaces the devices, so the device frame below must come after it, not after the request alone.
    cy.intercept('GET', '/api/state', { body: state({ unread_notifications: 1 }) }).as('state');
    cy.mount(
      <WithRouter router={stubRouter()}>
        <EventsProvider initialUnread={0}>
          <UploadProvider engine={stubEngine()}>
            <Bell />
            <Dashboard initial={state()} recent={[]} exporters={[nas]} autoImport serviceOk tz="UTC" />
          </UploadProvider>
        </EventsProvider>
      </WithRouter>,
    );
    streamsOpened(1).then(() => FakeEventSource.latest().open());
    cy.wait('@state');
    cy.get('[data-cy=unread]').should('have.text', '1');
    cy.then(() => {
      FakeEventSource.latest().emit({ type: 'device', device: { ...card, newFiles: 42 } });
      FakeEventSource.latest().emit({ type: 'notifications_read', unread: 3 });
    });
    cy.contains('42 new files');
    cy.get('[data-cy=unread]').should('have.text', '3');
    cy.then(() => expect(FakeEventSource.instances).to.have.length(1));
    cy.get('@state.all').should('have.length', 1);
  });
});
