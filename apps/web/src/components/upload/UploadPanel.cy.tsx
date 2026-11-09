import type { UploadCheck, UploadOffsets } from '@aim/core/upload';
import type { ExporterRef } from '../../lib/types.ts';
import { UploadEngine } from '../../lib/upload/engine.ts';
import { deviceLabel } from '../../lib/upload/label.ts';
import { UploadPanel } from './UploadPanel.tsx';
import { UploadProvider } from './UploadProvider.tsx';

const KEEP_OPEN = 'Keep this page open and your device awake until the upload finishes.';
const RESUME = 'Pick the same photos again to resume; what already arrived is kept.';
const UNREAD = "The device list could not be read; uploading as this browser's own device.";
const KEY = 'aim.upload';
const OWN = 'a'.repeat(32);
const KITCHEN = 'b'.repeat(32);
const PIXEL = 'c'.repeat(32);

const exporters: ExporterRef[] = [
  { id: 'immich', type: 'immich', name: 'Immich (home)', enabled: true, order: 0 },
  { id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 1 },
  { id: 'old', type: 'folder', name: 'Old', enabled: false, order: 2 },
];
const CHECKED: UploadCheck = {
  send: [0, 1],
  skipped: [{ n: 2, job_id: 4 }],
  ignored: [{ n: 3, reason: 'file_type' }],
  bytes_to_send: 1_700_000_000,
};

const reply = (status: number, body?: unknown): Promise<Response> =>
  Promise.resolve(new Response(body === undefined ? null : JSON.stringify(body), { status }));
const never = (): Promise<Response> => new Promise<Response>(() => undefined);

interface Call {
  method: string;
  path: string;
  json?: { card: { id: string; name: string }; exporters?: string[] };
}

interface StubOptions {
  check?: UploadCheck;
  offsets?: Partial<UploadOffsets>;
  chunk?: () => Promise<Response>;
  offsetsOnce?: boolean;
  /** The first this many checks answer 503, as a worker that is restarting does. */
  refuseChecks?: number;
  /** The checks after those answer once this settles. */
  checkHeld?: Promise<void>;
}

/**
 * AIM behind a stubbed fetch: the check answers `check` (a 503 for the first `refuseChecks`, the
 * rest once `checkHeld` settles), the create job 7, the offsets `offsets` (receiving by default); a
 * chunk's answer never comes unless `chunk` says otherwise, so a started upload stays receiving.
 * `calls` records every request.
 */
function stubAim(o: StubOptions = {}) {
  const calls: Call[] = [];
  let gets = 0;
  let refusals = o.refuseChecks ?? 0;
  const fetch = (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const call: Call = { method: init.method ?? 'GET', path: String(input) };
    if (typeof init.body === 'string') call.json = JSON.parse(init.body) as Call['json'];
    calls.push(call);
    if (call.path === '/api/uploads/check' && refusals > 0) {
      refusals -= 1;
      return reply(503, { error: 'Import service restarting' });
    }
    if (call.path === '/api/uploads/check') return (o.checkHeld ?? Promise.resolve()).then(() => reply(200, o.check ?? CHECKED));
    if (call.path === '/api/uploads') return reply(202, { job_id: 7, send: (o.check ?? CHECKED).send });
    if (call.method === 'GET') {
      gets += 1;
      if (o.offsetsOnce === true && gets > 1) return never();
      return reply(200, { job_id: 7, status: 'running', phase: 'receiving', files: [], ...o.offsets });
    }
    if (call.method === 'PUT') return (o.chunk ?? never)();
    return reply(204);
  };
  return { fetch, calls };
}

/** Four 4-byte photos as the file input hands them over. */
const FOUR = ['IMG_0001.JPG', 'IMG_0002.JPG', 'IMG_0003.HEIC', 'IMG_0004.LRV'].map((fileName, i) => ({
  contents: Cypress.Buffer.from(`ph${i}!`),
  fileName,
  lastModified: 1_700_000_000_000 + i,
}));

/** A file whose bytes never finish reading: hashing stops at it. */
class StalledFile extends File {
  override slice(): Blob {
    return { arrayBuffer: () => new Promise<ArrayBuffer>(() => undefined) } as unknown as Blob;
  }
}

/** A file whose bytes cannot be read (moved or deleted after the pick): it is left out of the manifest. */
class UnreadableFile extends File {
  override slice(): Blob {
    return { arrayBuffer: () => Promise.reject(new Error('NotReadableError')) } as unknown as Blob;
  }
}

function mountPanel(engine: UploadEngine, cards: Array<{ id: string; label: string }> = [], cardsUnread?: boolean): void {
  cy.mount(
    <UploadProvider engine={engine}>
      <UploadPanel cards={cards} exporters={exporters} cardsUnread={cardsUnread} />
    </UploadProvider>,
  );
}

function pickFour(): void {
  cy.get('input[type=file][multiple]').selectFile(FOUR, { force: true });
}

describe('<UploadPanel>', () => {
  beforeEach(() => {
    localStorage.removeItem(KEY);
  });

  it('opens empty: Upload as, both pickers, the warning, and Start disabled', () => {
    mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
    cy.contains('h2', 'Upload photos').should('be.visible');
    cy.contains('label', 'Upload as').find('select').should('be.visible');
    cy.contains('button', 'Choose photos…').should('be.visible');
    cy.contains('button', 'Choose a folder…').should('be.visible');
    // The import's own extensions too: Windows file dialogs filter by MIME type, and RAW files have none there (R273).
    cy.get('input[type=file][multiple]').should(
      'have.attr',
      'accept',
      'image/*,video/*,audio/*,.jpg,.jpeg,.heic,.heif,.png,.dng,.cr2,.cr3,.nef,.arw,.raf,.orf,.rw2,.mp4,.mov,.mts,.m2ts,.insv,.insp,' +
        '.mxf,.braw,.r3d,.crm,.nev,.avi,.mkv,.3gp,.360,.hif,.mpo,.gpr,.iiq,.3fr,.fff,.pef,.nrw,.srw,.rwl,.x3f,.wav,.bwf,.flac,.mp3,.m4a',
    );
    cy.get('input[type=file][webkitdirectory]').should('exist');
    cy.contains('Nothing picked yet.').should('be.visible');
    cy.contains(KEEP_OPEN).should('be.visible');
    cy.contains('button', 'Start upload').should('be.disabled');
    cy.contains('button', 'Cancel').should('not.exist');
    cy.contains(UNREAD).should('not.exist');
  });

  it('says under "Upload as" when the device list could not be read', () => {
    mountPanel(new UploadEngine({ fetch: stubAim().fetch }), [], true);
    cy.contains('label', 'Upload as').next('p').should('have.text', UNREAD).and('have.class', 'text-xs');
    cy.contains('label', 'Upload as').find('option').should('have.text', 'New device…');
  });

  it('counts the hashing up: Checking 118/218…', () => {
    const engine = new UploadEngine({ fetch: stubAim().fetch });
    mountPanel(engine);
    const files = Array.from({ length: 218 }, (_, i) =>
      i === 118 ? new StalledFile(['x'], 'IMG_0118.JPG') : new File([`p${i}`], `IMG_${String(i).padStart(4, '0')}.JPG`),
    );
    cy.then(() => {
      void engine.pick(files);
    });
    cy.contains('Checking 118/218…').should('be.visible');
    cy.contains(/^218 files · \d+ B$/).should('be.visible');
    cy.contains(KEEP_OPEN).should('be.visible');
    cy.contains('button', 'Start upload').should('be.disabled');
  });

  it('names sidecars in the ignored hint when the check answered one (M12)', () => {
    const aim = stubAim({ check: { ...CHECKED, ignored: [{ n: 3, reason: 'sidecar' }] } });
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    pickFour();
    cy.contains('1 ignored: hidden files, types the import list leaves out, or sidecars that travel with a clip').should('be.visible');
  });

  it('shows the checked counts, the ignored hint, the exporters line and an enabled Start', () => {
    const aim = stubAim();
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    pickFour();
    cy.contains('4 files · 16 B').should('have.class', 'font-mono');
    cy.contains('2 new · 1 already imported · 1.7 GB to send').should('have.class', 'font-mono');
    cy.contains('1 ignored').should('be.visible');
    cy.contains('inherits card rules: Immich (home), NAS').should('be.visible');
    cy.contains(KEEP_OPEN).should('be.visible');
    cy.contains('button', 'Start upload').should('be.enabled');
    cy.contains('button', 'Cancel').should('be.visible');
    cy.wrap(aim.calls).should('have.length', 1);
  });

  it('changes the exporters through the checkbox panel and checks again', () => {
    const aim = stubAim();
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    pickFour();
    cy.contains('button', 'change').should('have.attr', 'aria-expanded', 'false').click();
    cy.contains('label', 'Old').should('not.exist'); // a disabled exporter is never offered
    cy.contains('label', 'NAS').find('input[type=checkbox]').should('be.checked').uncheck();
    cy.contains('button', 'Apply').click();
    cy.contains('Exporters').parent().should('contain.text', 'Immich (home)').and('not.contain.text', 'NAS');
    cy.wrap(aim.calls).should((calls) => {
      expect(calls).to.have.length(2);
      expect(calls[1]!.json!.exporters).to.deep.equal(['immich']);
    });
  });

  it('offers Try again in the refusal of a check, and checks the same files again (R296)', () => {
    const aim = stubAim({ refuseChecks: 1 });
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    pickFour();
    cy.get('[role=alert]').should('contain.text', 'Import service restarting');
    cy.contains('button', 'Start upload').should('be.disabled');
    // In the middle of a sentence, it is told from its text by more than its colour (WCAG 1.4.1).
    cy.get('[role=alert]').contains('button', 'Try again').should('have.css', 'text-decoration-line', 'underline');
    cy.get('[role=alert]').contains('button', 'Try again').click();
    cy.get('[role=alert]').should('not.exist');
    cy.contains('2 new · 1 already imported · 1.7 GB to send').should('be.visible');
    cy.contains('button', 'Start upload').should('be.enabled');
    cy.focused().should('have.text', 'Start upload');
    cy.wrap(aim.calls).should((calls) => {
      expect(calls.map((c) => c.path)).to.deep.equal(['/api/uploads/check', '/api/uploads/check']);
    });
  });

  describe('the focus after Try again, whose alert goes as the check starts again', () => {
    it('lands on Start upload once the check passes, by keyboard', () => {
      const aim = stubAim({ refuseChecks: 1 });
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      pickFour();
      cy.get('[role=alert]').contains('button', 'Try again').focus();
      cy.pressKey('Enter');
      cy.contains('2 new · 1 already imported · 1.7 GB to send').should('be.visible');
      cy.focused().should('have.text', 'Start upload').and('be.enabled');
    });

    it('lands on the exporters’ change link when the check finds nothing new to send', () => {
      const aim = stubAim({ refuseChecks: 1, check: { send: [], skipped: [{ n: 0, job_id: 4 }], ignored: [], bytes_to_send: 0 } });
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      pickFour();
      cy.get('[role=alert]').contains('button', 'Try again').focus();
      cy.pressKey('Enter');
      cy.contains('Nothing new to upload').should('be.visible');
      cy.focused().should('have.attr', 'aria-label', 'Change exporters');
    });

    it('lands on the new Try again when the check is refused again', () => {
      const aim = stubAim({ refuseChecks: 2 });
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      pickFour();
      cy.get('[role=alert]').contains('button', 'Try again').focus();
      cy.pressKey('Enter');
      cy.wrap(aim.calls).should('have.length', 2);
      cy.get('[role=alert]').should('contain.text', 'Import service restarting');
      cy.focused().should('have.text', 'Try again').closest('[role=alert]').should('exist');
    });

    it('stays where the user put it while the check ran', () => {
      let answer = (): void => undefined;
      const checkHeld = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const aim = stubAim({ refuseChecks: 1, checkHeld });
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      pickFour();
      cy.get('[role=alert]').contains('button', 'Try again').focus();
      cy.pressKey('Enter');
      cy.contains('Checking 4/4…').should('be.visible');
      cy.contains('button', 'Choose photos…').focus();
      cy.then(() => answer());
      cy.contains('button', 'Start upload').should('be.enabled');
      cy.focused().should('have.text', 'Choose photos…');
    });
  });

  it('checks no exporter disabled since it was chosen when the checklist opens (R295)', () => {
    const aim = stubAim();
    const engine = new UploadEngine({ fetch: aim.fetch });
    mountPanel(engine);
    // Old was chosen while it was enabled; it is disabled now, and stays in the engine's choice.
    cy.then(() => engine.setExporters(['old']));
    pickFour();
    cy.contains('button', 'change').click();
    cy.contains('label', 'Old').should('not.exist');
    cy.get('input[type=checkbox]').should('have.length', 2).and('not.be.checked');
    cy.contains('button', 'Apply').should('be.disabled');
  });

  it('offers no Try again when no picked file could be read, as there is nothing to check', () => {
    const aim = stubAim();
    const engine = new UploadEngine({ fetch: aim.fetch });
    mountPanel(engine);
    cy.then(() => engine.pick([new UnreadableFile(['x'], 'IMG_0001.JPG')]));
    cy.get('[role=alert]').should('have.text', '1 file could not be read and will not be sent.');
    cy.contains('button', 'Try again').should('not.exist');
    cy.wrap(aim.calls).should('have.length', 0);
  });

  it('says there is nothing new to upload when the check sends nothing', () => {
    mountPanel(new UploadEngine({ fetch: stubAim({ check: { send: [], skipped: [{ n: 0, job_id: 4 }], ignored: [], bytes_to_send: 0 } }).fetch }));
    pickFour();
    cy.contains('0 new · 1 already imported · 0 B to send').should('be.visible');
    cy.contains('Nothing new to upload').should('be.visible');
    cy.contains('button', 'Start upload').should('be.disabled');
    cy.contains(KEEP_OPEN).should('be.visible');
  });

  it('says the job is queued behind other imports', () => {
    mountPanel(new UploadEngine({ fetch: stubAim({ offsets: { status: 'queued', phase: 'scanning' } }).fetch }));
    pickFour();
    cy.contains('button', 'Start upload').click();
    cy.contains('Queued behind other imports').should('be.visible');
    cy.contains('button', 'Cancel').should('be.visible');
    cy.contains('button', 'Choose photos…').should('not.exist');
    cy.contains('label', 'Upload as').find('select').should('be.disabled');
    cy.contains(KEEP_OPEN).should('be.visible');
  });

  it('shows the progress while receiving, and Cancel posts the job’s cancel', () => {
    const aim = stubAim();
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    pickFour();
    cy.contains('button', 'Start upload').click();
    cy.contains('Uploading · 0/2 · 0 B/s').should('have.class', 'font-mono');
    cy.contains(KEEP_OPEN).should('be.visible');
    cy.contains('button', 'Start upload').should('not.exist');
    cy.contains('button', 'Cancel').click();
    cy.contains('Nothing picked yet.').should('be.visible');
    cy.wrap(aim.calls).should((calls) => {
      expect(calls.at(-1)).to.deep.include({ method: 'POST', path: '/api/jobs/7/cancel' });
    });
  });

  it("shows the engine's message while it reconnects", () => {
    const aim = stubAim({ chunk: () => Promise.reject(new TypeError('Failed to fetch')), offsetsOnce: true });
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    pickFour();
    cy.contains('button', 'Start upload').click();
    cy.contains('output', 'Reconnecting…').should('be.visible'); // a status line in amber, not an alert (R294)
    cy.contains('Uploading · paused').should('be.visible');
    cy.contains(KEEP_OPEN).should('be.visible');
  });

  it('asks for the same photos again after a reload, and matches them against the paused upload', () => {
    localStorage.setItem(KEY, JSON.stringify({ id: OWN, cardId: OWN, job: { jobId: 7, files: [[0, 'd'.repeat(32), 4]] } }));
    const aim = stubAim({ offsets: { files: [{ n: 0, offset: 0, done: false }] } });
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    cy.contains(RESUME).should('be.visible');
    cy.contains('button', 'Choose photos…').should('be.visible');
    cy.contains('button', 'Cancel').should('be.visible');
    cy.contains(KEEP_OPEN).should('be.visible');
    pickFour();
    // None of the four has the remembered hash: still paused, nothing sent, and the panel says why.
    cy.contains('None of these files are in the paused upload; pick the same photos again.').should('be.visible');
    cy.wrap(aim.calls).should((calls) => {
      expect(calls.map((c) => c.path)).to.deep.equal(['/api/uploads/7']);
    });
  });

  it('lists this browser’s card first, offers no New device… once it exists, and uploads it under its listed label', () => {
    localStorage.setItem(KEY, JSON.stringify({ id: OWN, cardId: KITCHEN }));
    const aim = stubAim();
    const engine = new UploadEngine({ fetch: aim.fetch });
    mountPanel(engine, [
      { id: `upload-${PIXEL}`, label: 'Pixel · Chrome' },
      { id: `upload-${KITCHEN}`, label: 'Kitchen iPad' },
    ]);
    cy.contains('label', 'Upload as')
      .find('option')
      .should(($options) => {
        expect($options.toArray().map((o) => o.textContent)).to.deep.equal(['Kitchen iPad (this device)', 'Pixel · Chrome']);
      });
    cy.contains('label', 'Upload as').find('select').should('have.value', KITCHEN);
    // The engine names the card by its label, never by the user agent (the worker would write it over the label).
    cy.wrap(engine).its('state.card').should('deep.equal', { id: KITCHEN, name: 'Kitchen iPad', isNew: false });
    pickFour();
    cy.wrap(aim.calls).should((calls) => {
      expect(calls[0]!.json!.card).to.deep.equal({ id: KITCHEN, name: 'Kitchen iPad' });
    });
    cy.contains('label', 'Upload as').find('select').select('Pixel · Chrome');
    cy.wrap(engine).its('state.card').should('deep.equal', { id: PIXEL, name: 'Pixel · Chrome', isNew: false });
    cy.wrap(aim.calls).should((calls) => {
      expect(calls.at(-1)!.json!.card).to.deep.equal({ id: PIXEL, name: 'Pixel · Chrome' });
    });
    cy.contains(KEEP_OPEN).should('be.visible');
  });

  it('offers New device…, named after the browser, while this browser has no card (R267)', () => {
    const engine = new UploadEngine({ fetch: stubAim().fetch });
    mountPanel(engine, [{ id: `upload-${PIXEL}`, label: 'Pixel · Chrome' }]);
    cy.contains('label', 'Upload as')
      .find('option')
      .should(($options) => {
        expect($options.toArray().map((o) => o.textContent)).to.deep.equal(['Pixel · Chrome', 'New device…']);
      });
    cy.contains('label', 'Upload as').find('select').should('have.value', 'new');
    cy.wrap(engine).its('state.card').should('include', { name: deviceLabel(navigator.userAgent), isNew: true });
    cy.contains('label', 'Upload as').find('select').select('Pixel · Chrome');
    cy.wrap(engine).its('state.card').should('deep.equal', { id: PIXEL, name: 'Pixel · Chrome', isNew: false });
    cy.contains('label', 'Upload as').find('select').select('New device…');
    cy.wrap(engine).its('state.card').should('deep.equal', { id: engine.identity.id, name: deviceLabel(navigator.userAgent), isNew: true });
    cy.contains(KEEP_OPEN).should('be.visible');
  });

  it('names the remembered card by its label once the cards arrive after the panel opened', () => {
    localStorage.setItem(KEY, JSON.stringify({ id: OWN, cardId: KITCHEN }));
    const engine = new UploadEngine({ fetch: stubAim().fetch });
    const panel = (cards: Array<{ id: string; label: string }>) => (
      <UploadProvider engine={engine}>
        <UploadPanel cards={cards} exporters={exporters} />
      </UploadProvider>
    );
    cy.mount(panel([])).then(({ rerender }) => {
      cy.wrap(engine).its('state.card').should('deep.equal', { id: KITCHEN, name: deviceLabel(navigator.userAgent), isNew: false });
      rerender(panel([{ id: `upload-${KITCHEN}`, label: 'Kitchen iPad' }]));
    });
    cy.wrap(engine).its('state.card').should('deep.equal', { id: KITCHEN, name: 'Kitchen iPad', isNew: false });
    cy.contains('label', 'Upload as')
      .find('option')
      .should(($options) => {
        expect($options.toArray().map((o) => o.textContent)).to.deep.equal(['Kitchen iPad (this device)']);
      });
    cy.contains(KEEP_OPEN).should('be.visible');
  });

  it('leaves an ended upload as it is when the card it made shows up in the list afterwards', () => {
    const aim = stubAim({ chunk: () => reply(200, { offset: 4, done: true }) });
    const engine = new UploadEngine({ fetch: aim.fetch });
    const panel = (cards: Array<{ id: string; label: string }>) => (
      <UploadProvider engine={engine}>
        <UploadPanel cards={cards} exporters={exporters} />
      </UploadProvider>
    );
    const label = deviceLabel(navigator.userAgent);
    cy.mount(panel([])).then(({ rerender }) => {
      pickFour();
      cy.contains('button', 'Start upload').click();
      cy.contains('Upload sent. The import carries on like any other job.').should('be.visible');
      // The Dashboard reads the cards again when the panel mounts again: the new card is listed now.
      cy.then(() => rerender(panel([{ id: `upload-${engine.identity.id}`, label }])));
    });
    cy.contains('label', 'Upload as')
      .find('option')
      .should(($options) => {
        expect($options.toArray().map((o) => o.textContent)).to.deep.equal([`${label} (this device)`]);
      });
    cy.wrap(engine).its('state').should('include', { phase: 'done', jobId: 7 });
    cy.wrap(aim.calls).should((calls) => {
      expect(calls.filter((c) => c.path === '/api/uploads/check')).to.have.length(1);
    });
    cy.contains('Upload sent. The import carries on like any other job.').should('be.visible');
    cy.contains('button', 'Clear').should('be.visible');
    cy.contains('button', 'Cancel').should('not.exist');
    cy.contains(KEEP_OPEN).should('be.visible');
  });

  describe('where the browser cannot pick folders', () => {
    let descriptor: PropertyDescriptor | undefined;

    beforeEach(() => {
      descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'webkitdirectory');
      Reflect.deleteProperty(HTMLInputElement.prototype, 'webkitdirectory');
    });

    afterEach(() => {
      if (descriptor !== undefined) Object.defineProperty(HTMLInputElement.prototype, 'webkitdirectory', descriptor);
    });

    it('offers no folder button', () => {
      expect('webkitdirectory' in HTMLInputElement.prototype).to.equal(false);
      mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
      cy.contains('button', 'Choose photos…').should('be.visible');
      cy.contains('button', 'Choose a folder…').should('not.exist');
      cy.contains(KEEP_OPEN).should('be.visible');
    });
  });
});
