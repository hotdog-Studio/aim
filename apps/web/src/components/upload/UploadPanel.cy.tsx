import type { UploadCheck, UploadOffsets } from '@aim/core/upload';
import { formatTimestamp } from '../../lib/format.ts';
import type { ExporterRef } from '../../lib/types.ts';
import { UploadEngine } from '../../lib/upload/engine.ts';
import { pickedFromFiles } from '../../lib/upload/entries.ts';
import type { DirectoryHandle, FileHandle } from '../../lib/upload/entries.ts';
import { memoryKeptFolders } from '../../lib/upload/kept-folders.ts';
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
  json?: { card: { id: string; name: string }; exporters?: string[]; files?: Array<{ relpath: string }> };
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

/** A DataTransfer holding `files`, as a drop from the file manager carries them. */
function dropOf(...files: File[]): DataTransfer {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  return transfer;
}

interface FolderOptions {
  /** The reader answers only once this settles: a folder that takes long to read. */
  gate?: Promise<void>;
  /** Files whose entry cannot be read. */
  failing?: string[];
}

/** A dropped folder as the browser's entry API describes it: its files in two reader batches, then empty ones. */
function folderDrop(name: string, files: File[], opts: FolderOptions = {}): DataTransfer {
  const entry = (f: File) => ({
    isFile: true,
    isDirectory: false,
    name: f.name,
    file: (ok: (x: File) => void, fail: (e: Error) => void) => (opts.failing?.includes(f.name) ? fail(new Error('NotReadable')) : ok(f)),
  });
  const batches = [files.slice(0, 1).map(entry), files.slice(1).map(entry)];
  const dir = {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      let next = 0;
      return {
        readEntries: (ok: (e: unknown[]) => void) => {
          const give = () => ok(batches[next++] ?? []);
          if (opts.gate === undefined) give();
          else void opts.gate.then(give);
        },
      };
    },
  };
  const transfer = dropOf();
  const items = [{ kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => dir }];
  Object.defineProperty(transfer, 'items', { value: Object.assign(items, { length: 1 }) });
  Object.defineProperty(transfer, 'types', { value: ['Files'] });
  return transfer;
}

/** Fires a drag event on the panel: Cypress's own triggers cannot carry a DataTransfer through every version. */
function fire(type: 'dragover' | 'dragleave' | 'drop', transfer: DataTransfer): void {
  cy.get('section').then(($section) => {
    $section[0]!.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
}

function pickFour(): void {
  cy.get('input[type=file][multiple]').selectFile(FOUR, { force: true });
}

describe('<UploadPanel>', () => {
  beforeEach(() => {
    localStorage.removeItem(KEY);
    sessionStorage.removeItem('aim.upload.closed');
  });

  it('remembers a Close for the browser session, and leaves the identity key alone (D14)', () => {
    mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
    cy.contains('button', 'Close').click();
    cy.wrap(null).should(() => {
      expect(sessionStorage.getItem('aim.upload.closed')).to.equal('1');
    });
  });

  describe('Import what arrived beside Cancel (D13)', () => {
    it('is offered with Cancel once the job is made, never before', () => {
      const aim = stubAim();
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      pickFour();
      cy.contains('button', 'Import what arrived').should('not.exist');
      cy.contains('button', 'Start upload').click();
      cy.contains('Uploading · 0/2').should('be.visible');
      cy.contains('button', 'Import what arrived')
        .parent()
        .find('button')
        .should(($buttons) => {
          expect($buttons.toArray().map((b) => b.textContent)).to.deep.equal(['Import what arrived', 'Cancel']);
        });
    });

    it('posts the job finish, never its cancel, and ends as an upload sent', () => {
      const aim = stubAim();
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      pickFour();
      cy.contains('button', 'Start upload').click();
      cy.contains('button', 'Import what arrived').click();
      cy.contains('Upload sent. The import carries on like any other job.').should('be.visible');
      cy.contains('button', 'Import what arrived').should('not.exist');
      cy.wrap(aim.calls).should((calls) => {
        expect(calls.at(-1)).to.deep.include({ method: 'POST', path: '/api/uploads/7/finish' });
        expect(calls.map((c) => c.path)).not.to.include('/api/jobs/7/cancel');
      });
    });

    it('is there on a reloaded page waiting for its photos, beside Cancel', () => {
      localStorage.setItem(KEY, JSON.stringify({ id: OWN, cardId: OWN, job: { jobId: 7, files: [[0, 'd'.repeat(32), 4]] } }));
      const aim = stubAim({ offsets: { files: [{ n: 0, offset: 0, done: false }] } });
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      cy.contains(RESUME).should('be.visible');
      cy.contains('button', 'Cancel').should('be.visible');
      cy.contains('button', 'Import what arrived').click();
      cy.contains('Upload sent. The import carries on like any other job.').should('be.visible');
      cy.wrap(aim.calls).should((calls) => {
        expect(calls.map((c) => `${c.method} ${c.path}`)).to.deep.equal(['GET /api/uploads/7', 'POST /api/uploads/7/finish']);
      });
    });

    it('says why when the finish cannot be delivered, and keeps Cancel and itself for another press', () => {
      const aim = stubAim();
      let refusals = 2;
      const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (String(input).endsWith('/finish') && refusals > 0) {
          refusals -= 1;
          return reply(503, { error: 'Import service restarting' });
        }
        return aim.fetch(input, init);
      };
      mountPanel(new UploadEngine({ fetch }));
      pickFour();
      cy.contains('button', 'Start upload').click();
      cy.contains('button', 'Import what arrived').click();
      cy.contains('[role=alert]', 'Import service restarting', { timeout: 6000 }).should('be.visible');
      cy.contains('button', 'Cancel').should('be.visible');
      cy.contains('button', 'Import what arrived').click();
      cy.contains('Upload sent. The import carries on like any other job.').should('be.visible');
    });
  });

  describe('where "Keep a folder…" would be, over plain http (D18)', () => {
    const NEEDS = 'Keep a folder… needs AIM over HTTPS';
    let secure: PropertyDescriptor | undefined;
    let picker: PropertyDescriptor | undefined;
    let pickerInherited: PropertyDescriptor | undefined;
    /** The hint is for desktop Chromium: the spec says so itself, whatever browser runs it. */
    const CHROME =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

    beforeEach(() => {
      Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: CHROME });
      secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      picker = Object.getOwnPropertyDescriptor(window, 'showDirectoryPicker');
      pickerInherited = Object.getOwnPropertyDescriptor(Window.prototype, 'showDirectoryPicker');
      Reflect.deleteProperty(window, 'showDirectoryPicker');
      Reflect.deleteProperty(Window.prototype, 'showDirectoryPicker');
    });

    afterEach(() => {
      Reflect.deleteProperty(window.navigator, 'userAgent');
      Reflect.deleteProperty(window, 'isSecureContext');
      if (secure !== undefined) Object.defineProperty(window, 'isSecureContext', secure);
      Reflect.deleteProperty(window, 'showDirectoryPicker');
      if (picker !== undefined) Object.defineProperty(window, 'showDirectoryPicker', picker);
      if (pickerInherited !== undefined) Object.defineProperty(Window.prototype, 'showDirectoryPicker', pickerInherited);
    });

    const insecure = (): void => {
      Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    };

    it('says the button needs AIM over HTTPS, as a hint in the pickers row and not a button', () => {
      insecure();
      mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
      cy.contains('p', NEEDS).should('be.visible').and('have.class', 'text-xs');
      cy.contains('button', 'Keep a folder…').should('not.exist');
      cy.contains('button', 'Choose photos…').should('be.visible');
    });

    it('says nothing in a secure context, where the picker is just missing (another browser)', () => {
      Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
      mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
      cy.contains('button', 'Choose photos…').should('be.visible');
      cy.contains(NEEDS).should('not.exist');
    });

    it('says nothing where the browser has the picker: the button is there instead', () => {
      insecure();
      Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, writable: true, value: () => Promise.reject(new Error('unused')) });
      mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
      cy.contains('button', 'Keep a folder…').should('be.visible');
      cy.contains(NEEDS).should('not.exist');
    });

    it('says nothing in a browser that is not desktop Chromium', () => {
      insecure();
      Object.defineProperty(window.navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
      });
      mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
      cy.contains('button', 'Choose photos…').should('be.visible');
      cy.contains(NEEDS).should('not.exist');
    });

    it('goes with the pickers while an upload runs', () => {
      insecure();
      mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
      pickFour();
      cy.contains('button', 'Start upload').click();
      cy.contains('button', 'Cancel').should('be.visible');
      cy.contains(NEEDS).should('not.exist');
    });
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
        '.mxf,.braw,.r3d,.crm,.nev,.avi,.mkv,.3gp,.360,.hif,.mpo,.gpr,.iiq,.3fr,.fff,.pef,.nrw,.srw,.rwl,.x3f,.wav,.bwf,.flac,.mp3,.m4a,.xmp',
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
      void engine.pick(pickedFromFiles(files));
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
    cy.contains('1 ignored: hidden files, types the import list leaves out, or sidecars of files already imported').should('be.visible');
  });

  it('says of a sidecar picked more than once under one path that it is not sent, not that its file was imported (D50)', () => {
    const aim = stubAim({ check: { ...CHECKED, ignored: [{ n: 3, reason: 'same_path' }] } });
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    pickFour();
    cy.contains('1 ignored: hidden files, types the import list leaves out, or sidecars picked more than once under one path').should('be.visible');
    cy.contains('sidecars of files already imported').should('not.exist');
  });

  it('says a clip that needs a sidecar picked more than once under one path will fail without it', () => {
    const aim = stubAim({ check: { ...CHECKED, ignored: [{ n: 3, reason: 'same_path_essential' }] } });
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    pickFour();
    cy.contains(
      '1 ignored: hidden files, types the import list leaves out, or sidecars picked more than once under one path; a clip that needs one (a P2 audio channel) will fail without it',
    ).should('be.visible');
  });

  it('names both kinds of sidecar when the check answered both', () => {
    const aim = stubAim({ check: { ...CHECKED, ignored: [{ n: 3, reason: 'sidecar' }, { n: 4, reason: 'same_path' }] } });
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    pickFour();
    cy.contains(
      '2 ignored: hidden files, types the import list leaves out, sidecars of files already imported, or sidecars picked more than once under one path',
    ).should('be.visible');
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
    cy.then(() => engine.pick(pickedFromFiles([new UnreadableFile(['x'], 'IMG_0001.JPG')])));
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

  it('shows the card the engine uploads as when the list does not hold it, not this browser’s other card or New device… (SW-B-12)', () => {
    // The remembered card is missing from the list (deleted on Cards, or never listed): the engine still sends as it.
    localStorage.setItem(KEY, JSON.stringify({ id: OWN, cardId: KITCHEN }));
    const engine = new UploadEngine({ fetch: stubAim().fetch });
    mountPanel(engine, [{ id: `upload-${PIXEL}`, label: 'Pixel · Chrome' }]);

    cy.contains('label', 'Upload as').find('select').should('have.value', KITCHEN);
    cy.contains('label', 'Upload as')
      .find('option')
      .should(($options) => {
        expect($options.toArray().map((o) => o.textContent)).to.deep.equal([`${deviceLabel(navigator.userAgent)} (this device)`, 'Pixel · Chrome', 'New device…']);
      });
    cy.wrap(engine).its('state.card').should('include', { id: KITCHEN, isNew: false });
    // Choosing another card is still a choice.
    cy.contains('label', 'Upload as').find('select').select('Pixel · Chrome');
    cy.wrap(engine).its('state.card').should('deep.equal', { id: PIXEL, name: 'Pixel · Chrome', isNew: false });
    cy.contains(KEEP_OPEN).should('be.visible');
  });

  it('names a missing card plainly, not "(this device)", when it is another browser’s card that left the list (SW-B-12)', () => {
    localStorage.setItem(KEY, JSON.stringify({ id: OWN, cardId: KITCHEN }));
    const engine = new UploadEngine({ fetch: stubAim().fetch });
    const panel = (cards: Array<{ id: string; label: string }>) => (
      <UploadProvider engine={engine}>
        <UploadPanel cards={cards} exporters={exporters} />
      </UploadProvider>
    );
    const both = [
      { id: `upload-${KITCHEN}`, label: 'Kitchen iPad' },
      { id: `upload-${PIXEL}`, label: 'Pixel · Chrome' },
    ];
    cy.mount(panel(both)).then(({ rerender }) => {
      cy.contains('label', 'Upload as').find('select').select('Pixel · Chrome');
      cy.wrap(engine).its('state.card').should('deep.equal', { id: PIXEL, name: 'Pixel · Chrome', isNew: false });
      // The Pixel card is deleted on Cards while the panel is open.
      rerender(panel([both[0]!]));
    });
    cy.contains('label', 'Upload as').find('select').should('have.value', PIXEL);
    cy.contains('label', 'Upload as')
      .find('option')
      .should(($options) => {
        expect($options.toArray().map((o) => o.textContent)).to.deep.equal(['Pixel · Chrome', 'Kitchen iPad (this device)']);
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

  it('still sends a folder pick under the paths below the folder', () => {
    const aim = stubAim();
    mountPanel(new UploadEngine({ fetch: aim.fetch }));
    const inFolder = new File(['aaaa'], 'a.jpg', { type: 'image/jpeg' });
    Object.defineProperty(inFolder, 'webkitRelativePath', { value: 'DCIM/100CANON/a.jpg' });
    cy.get('input[type=file][webkitdirectory]').then(($input) => {
      const input = $input[0] as HTMLInputElement;
      input.files = dropOf(inFolder).files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    cy.contains('1 file · 4 B').should('be.visible');
    cy.wrap(aim.calls).should((calls) => {
      expect(calls[0]!.json!.files!.map((f) => f.relpath)).to.deep.equal(['DCIM/100CANON/a.jpg']);
    });
  });

  describe('dropping onto the panel', () => {
    const photo = (name: string, text: string) => new File([text], name, { type: 'image/jpeg', lastModified: 1_700_000_000_000 });

    it('rings the panel while files are dragged over it and takes the ring off on leaving', () => {
      mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
      cy.get('section').should('not.have.class', 'ring-2');
      fire('dragover', dropOf(photo('a.jpg', 'aaaa')));
      cy.get('section').should('have.class', 'ring-2');
      fire('dragleave', dropOf(photo('a.jpg', 'aaaa')));
      cy.get('section').should('not.have.class', 'ring-2');
    });

    it('does not ring the panel for dragged text', () => {
      mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
      const text = new DataTransfer();
      text.setData('text/plain', 'hello');
      fire('dragover', text);
      cy.get('section').should('not.have.class', 'ring-2');
    });

    it('picks the dropped files like the file input does, and the ring goes', () => {
      const aim = stubAim();
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      fire('dragover', dropOf(photo('a.jpg', 'aaaa')));
      fire('drop', dropOf(photo('IMG_0001.JPG', 'aaaa'), photo('IMG_0002.JPG', 'bbbb')));
      cy.get('section').should('not.have.class', 'ring-2');
      cy.contains('2 files · 8 B').should('be.visible');
      cy.contains('2 new · 1 already imported · 1.7 GB to send').should('be.visible');
      cy.wrap(aim.calls).should((calls) => {
        expect(calls[0]!.json!.files!.map((f) => f.relpath)).to.deep.equal(['IMG_0001.JPG', 'IMG_0002.JPG']);
      });
    });

    it("sends a dropped folder's files under paths below the folder's name", () => {
      const aim = stubAim();
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      fire('drop', folderDrop('Trip', [photo('a.jpg', 'aaaa'), photo('b.jpg', 'bbbb')]));
      cy.contains('2 files · 8 B').should('be.visible');
      cy.wrap(aim.calls).should((calls) => {
        expect(calls[0]!.json!.files!.map((f) => f.relpath)).to.deep.equal(['Trip/a.jpg', 'Trip/b.jpg']);
      });
    });

    it('resumes a paused upload from the dropped files, as picking them does', () => {
      localStorage.setItem(KEY, JSON.stringify({ id: OWN, cardId: OWN, job: { jobId: 7, files: [[0, 'd'.repeat(32), 4]] } }));
      const aim = stubAim({ offsets: { files: [{ n: 0, offset: 0, done: false }] } });
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      cy.contains(RESUME).should('be.visible');
      fire('drop', dropOf(photo('a.jpg', 'aaaa')));
      cy.contains('None of these files are in the paused upload; pick the same photos again.').should('be.visible');
    });

    it('ignores a drop while an upload runs', () => {
      const aim = stubAim();
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      pickFour();
      cy.contains('button', 'Start upload').click();
      cy.contains('button', 'Cancel').should('be.visible');
      fire('dragover', dropOf(photo('a.jpg', 'aaaa')));
      cy.get('section').should('not.have.class', 'ring-2');
      fire('drop', dropOf(photo('a.jpg', 'aaaa')));
      cy.contains('4 files · 16 B').should('be.visible');
      cy.wrap(aim.calls).should((calls) => {
        expect(calls.filter((c) => c.path === '/api/uploads/check')).to.have.length(1);
      });
    });

    it('says when a drop held nothing to upload', () => {
      mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
      fire('drop', folderDrop('Empty', []));
      cy.get('[role=alert]').should('have.text', 'Nothing to upload was found in what was dropped.');
    });

    it('picks the files it could read and says how many it could not', () => {
      const aim = stubAim();
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      fire('drop', folderDrop('Trip', [photo('a.jpg', 'aaaa'), photo('b.jpg', 'bbbb'), photo('c.jpg', 'cccc')], { failing: ['b.jpg'] }));
      cy.contains('2 files · 8 B').should('be.visible');
      cy.get('[role=alert]').should('have.text', '1 file could not be read and will not be sent.');
      cy.wrap(aim.calls).should((calls) => {
        expect(calls[0]!.json!.files!.map((f) => f.relpath)).to.deep.equal(['Trip/a.jpg', 'Trip/c.jpg']);
      });
    });

    it('says the drop could not be read when nothing in it could', () => {
      const aim = stubAim();
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      fire('drop', folderDrop('Trip', [photo('a.jpg', 'aaaa'), photo('b.jpg', 'bbbb')], { failing: ['a.jpg', 'b.jpg'] }));
      cy.get('[role=alert]').should('have.text', 'The dropped items could not be read.');
      cy.contains('Nothing picked yet.').should('be.visible');
      cy.wrap(aim.calls).should('have.length', 0);
    });

    it('refuses a folder of more than 10,000 files with the cap message', () => {
      const aim = stubAim();
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      const many = Array.from({ length: 10_005 }, (_, i) => photo(`f${i}.jpg`, 'x'));
      fire('drop', folderDrop('Big', many));
      cy.get('[role=alert]').should('have.text', 'Pick at most 10,000 files at a time');
      cy.contains('Nothing picked yet.').should('be.visible');
      cy.wrap(aim.calls).should('have.length', 0);
    });

    it('says so when an upload started while a dropped folder was being read, instead of losing the drop', () => {
      const aim = stubAim();
      mountPanel(new UploadEngine({ fetch: aim.fetch }));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      fire('drop', folderDrop('Trip', [photo('a.jpg', 'aaaa')], { gate }));
      pickFour();
      cy.contains('button', 'Start upload').click();
      cy.contains('button', 'Cancel').should('be.visible');
      cy.then(() => release());
      cy.get('[role=alert]').should(
        'have.text',
        'An upload started while the folder was being read; drop it again when it is done.',
      );
      cy.contains('4 files · 16 B').should('be.visible');
      cy.wrap(aim.calls).should((calls) => {
        expect(calls.filter((c) => c.path === '/api/uploads/check')).to.have.length(1);
      });
    });

    describe('in a browser without webkitGetAsEntry (R669)', () => {
      let descriptor: PropertyDescriptor | undefined;

      beforeEach(() => {
        descriptor = Object.getOwnPropertyDescriptor(DataTransferItem.prototype, 'webkitGetAsEntry');
        Reflect.deleteProperty(DataTransferItem.prototype, 'webkitGetAsEntry');
      });

      afterEach(() => {
        if (descriptor !== undefined) Object.defineProperty(DataTransferItem.prototype, 'webkitGetAsEntry', descriptor);
      });

      it('ignores a dropped folder and says to use the folder button, while plain files still pick', () => {
        const aim = stubAim();
        mountPanel(new UploadEngine({ fetch: aim.fetch }));
        expect('webkitGetAsEntry' in DataTransferItem.prototype).to.equal(false);
        fire('drop', dropOf(new File([], 'Trip'), photo('IMG_0001.JPG', 'aaaa')));
        cy.get('[role=alert]').should(
          'have.text',
          'Dropped folders are not supported in this browser; use the folder button instead.',
        );
        cy.contains('1 file · 4 B').should('be.visible');
        cy.wrap(aim.calls).should((calls) => {
          expect(calls[0]!.json!.files!.map((f) => f.relpath)).to.deep.equal(['IMG_0001.JPG']);
        });
      });

      it('picks nothing from a drop of only a folder', () => {
        const aim = stubAim();
        mountPanel(new UploadEngine({ fetch: aim.fetch }));
        fire('drop', dropOf(new File([], 'Trip')));
        cy.get('[role=alert]').should('contain.text', 'Dropped folders are not supported');
        cy.contains('Nothing picked yet.').should('be.visible');
        cy.wrap(aim.calls).should('have.length', 0);
      });

      it('takes its note away when the upload starts', () => {
        mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
        fire('drop', dropOf(new File([], 'Trip'), photo('IMG_0001.JPG', 'aaaa')));
        cy.get('[role=alert]').should('contain.text', 'Dropped folders are not supported');
        cy.contains('button', 'Start upload').should('be.enabled').click();
        cy.contains('button', 'Cancel').should('be.visible');
        cy.get('[role=alert]').should('not.exist');
      });

      it('takes its note away when the pick is cancelled', () => {
        mountPanel(new UploadEngine({ fetch: stubAim().fetch }));
        fire('drop', dropOf(new File([], 'Trip'), photo('IMG_0001.JPG', 'aaaa')));
        cy.get('[role=alert]').should('contain.text', 'Dropped folders are not supported');
        cy.contains('button', 'Cancel').click();
        cy.get('[role=alert]').should('not.exist');
        cy.contains('Nothing picked yet.').should('be.visible');
      });
    });
  });

  describe('kept folders (Chromium)', () => {
    const SEND_NEW = "Send what's new";
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    let original: PropertyDescriptor | undefined;
    let inherited: PropertyDescriptor | undefined;

    beforeEach(() => {
      original = Object.getOwnPropertyDescriptor(window, 'showDirectoryPicker');
      inherited = Object.getOwnPropertyDescriptor(Window.prototype, 'showDirectoryPicker');
    });

    afterEach(() => {
      Reflect.deleteProperty(window, 'showDirectoryPicker');
      if (original !== undefined) Object.defineProperty(window, 'showDirectoryPicker', original);
      if (inherited !== undefined) Object.defineProperty(Window.prototype, 'showDirectoryPicker', inherited);
    });

    /** A directory handle holding `files` (and the hidden ones given), as the File System Access API lists them. */
    function folderHandle(name: string, files: File[], permission: 'granted' | 'denied' | 'prompt' = 'granted') {
      const requestPermission = cy.stub().resolves(permission);
      const handle: DirectoryHandle = {
        kind: 'directory',
        name,
        entries: async function* (): AsyncGenerator<[string, FileHandle]> {
          for (const file of files) yield [file.name, { kind: 'file', name: file.name, getFile: () => Promise.resolve(file) }];
        },
        requestPermission,
      };
      return { handle, requestPermission };
    }

    /** `window.showDirectoryPicker` answering `handle` (or refusing as a closed picker does). */
    function stubPicker(handle: DirectoryHandle | 'closed') {
      const picker = cy.stub();
      if (handle === 'closed') picker.rejects(new DOMException('The user aborted a request.', 'AbortError'));
      else picker.resolves(handle);
      Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, writable: true, value: picker });
      return picker;
    }

    const photos = (...names: string[]): File[] => names.map((n, i) => new File([`ph${i}!`], n, { type: 'image/jpeg', lastModified: 1_700_000_000_000 + i }));
    const TWO = { send: [0, 1], skipped: [], ignored: [], bytes_to_send: 8 } satisfies UploadCheck;
    const ONE_NEW = { send: [1], skipped: [{ n: 0, job_id: 4 }], ignored: [], bytes_to_send: 4 } satisfies UploadCheck;

    function mountKept(aim: { fetch: typeof fetch }, keptFolders = memoryKeptFolders()): UploadEngine {
      const engine = new UploadEngine({ fetch: aim.fetch, keptFolders });
      mountPanel(engine);
      return engine;
    }

    it('keeps the folder the browser picker gives and picks its files at once', () => {
      const aim = stubAim({ check: TWO });
      const { handle } = folderHandle('Trip', photos('a.jpg', 'b.jpg'));
      const picker = stubPicker(handle);
      const kept = memoryKeptFolders();
      mountKept(aim, kept);

      cy.contains('button', 'Keep a folder…').click();

      cy.contains('2 files · 8 B').should('be.visible');
      cy.contains('2 new · 0 already imported').should('be.visible');
      cy.wrap(aim.calls).should((calls) => {
        expect(picker).to.have.been.calledOnceWithExactly({ mode: 'read' });
        expect(calls[0]!.json!.files!.map((f) => f.relpath)).to.deep.equal(['Trip/a.jpg', 'Trip/b.jpg']);
      });
      cy.contains('h3', 'Kept folders').should('be.visible');
      cy.contains('li', 'Trip').should('contain.text', 'last sent never').and('contain.text', 'kept ');
      cy.contains('li', 'Trip').contains('button', SEND_NEW).should('be.visible');
      cy.contains('li', 'Trip').contains('button', 'Forget').should('be.visible');
      cy.then(() => kept.list()).then((list) => {
        expect(list.map((f) => f.name)).to.deep.equal(['Trip']);
      });
    });

    it('lists the folders kept earlier when the panel opens, with when each was kept and last sent', () => {
      const kept = memoryKeptFolders();
      const a = folderHandle('Trip', photos('a.jpg'));
      const b = folderHandle('Wedding', photos('b.jpg'));
      stubPicker(a.handle);
      cy.then(async () => {
        await kept.keep(a.handle);
        const wedding = await kept.keep(b.handle);
        await kept.touch(wedding.id);
      });
      mountKept(stubAim(), kept);

      cy.contains('li', 'Trip').invoke('text').should('match', /kept \d{4}-\d\d-\d\d \d\d:\d\d · last sent never/);
      cy.contains('li', 'Wedding')
        .invoke('text')
        .should('match', /kept \d{4}-\d\d-\d\d \d\d:\d\d · last sent \d{4}-\d\d-\d\d \d\d:\d\d/);
      cy.then(async () => {
        const [first] = await kept.list();
        cy.contains('li', 'Trip').should('contain.text', `kept ${formatTimestamp(first!.keptAt, tz)}`);
      });
    });

    it('"Send what\'s new" asks for the permission, walks the folder, and sends only what the card has not imported', () => {
      const files = photos('a.jpg', 'b.jpg');
      const { handle, requestPermission } = folderHandle('Trip', files);
      const aim = stubAim({ check: ONE_NEW });
      const kept = memoryKeptFolders();
      cy.then(() => kept.keep(handle));
      mountKept(aim, kept);

      cy.contains('li', 'Trip').contains('button', SEND_NEW).click();

      cy.contains('1 new · 1 already imported').should('be.visible');
      cy.wrap(aim.calls).should((calls) => {
        expect(requestPermission).to.have.been.calledOnceWithExactly({ mode: 'read' });
        expect(calls[0]!.path).to.equal('/api/uploads/check');
        expect(calls[0]!.json!.files!.map((f) => f.relpath)).to.deep.equal(['Trip/a.jpg', 'Trip/b.jpg']);
      });
      cy.contains('button', 'Start upload').click();
      cy.wrap(aim.calls).should((calls) => {
        expect(calls.filter((c) => c.method === 'PUT').map((c) => c.path)).to.deep.equal(['/api/uploads/7/files/1']);
      });
    });

    it('stamps the folder as sent when its upload finishes, and the list shows it', () => {
      const { handle } = folderHandle('Trip', photos('a.jpg', 'b.jpg'));
      const aim = stubAim({ check: ONE_NEW, chunk: () => reply(200, { offset: 4, done: true }) });
      const kept = memoryKeptFolders();
      cy.then(() => kept.keep(handle));
      mountKept(aim, kept);
      cy.contains('li', 'Trip').should('contain.text', 'last sent never');

      cy.contains('li', 'Trip').contains('button', SEND_NEW).click();
      cy.contains('button', 'Start upload').click();

      cy.contains('Upload sent.').should('be.visible');
      cy.contains('li', 'Trip').invoke('text').should('match', /last sent \d{4}-\d\d-\d\d \d\d:\d\d/);
      cy.then(() => kept.list()).then((list) => {
        expect(list[0]!.lastSent).to.be.a('string');
      });
    });

    it('says one line and sends nothing when the permission is refused', () => {
      const { handle, requestPermission } = folderHandle('Trip', photos('a.jpg'), 'denied');
      const aim = stubAim();
      const kept = memoryKeptFolders();
      cy.then(() => kept.keep(handle));
      mountKept(aim, kept);

      cy.contains('li', 'Trip').contains('button', SEND_NEW).click();

      cy.get('[role=alert]').should('have.text', 'Permission to read Trip was not given; nothing was sent.');
      cy.contains('Nothing picked yet.').should('be.visible');
      cy.wrap(aim.calls).should((calls) => {
        expect(requestPermission).to.have.callCount(1);
        expect(calls).to.have.length(0);
      });
    });

    it('says the folder could not be opened when the browser has lost it', () => {
      const { handle } = folderHandle('Trip', photos('a.jpg'));
      handle.requestPermission = () => Promise.reject(new DOMException('gone', 'NotFoundError'));
      const kept = memoryKeptFolders();
      cy.then(() => kept.keep(handle));
      mountKept(stubAim(), kept);

      cy.contains('li', 'Trip').contains('button', SEND_NEW).click();

      cy.get('[role=alert]').should('have.text', 'Trip could not be opened; forget it and keep it again.');
    });

    it('says nothing was found in a folder with nothing to send', () => {
      const { handle } = folderHandle('Empty', photos('.hidden.jpg'));
      stubPicker(handle);
      mountKept(stubAim());

      cy.contains('button', 'Keep a folder…').click();

      cy.get('[role=alert]').should('have.text', 'Nothing to upload was found in Empty.');
      cy.contains('li', 'Empty').should('be.visible');
    });

    it('forgets a folder: the record and its row are gone, the others stay', () => {
      const kept = memoryKeptFolders();
      cy.then(async () => {
        await kept.keep(folderHandle('Trip', photos('a.jpg')).handle);
        await kept.keep(folderHandle('Wedding', photos('b.jpg')).handle);
      });
      mountKept(stubAim(), kept);

      cy.contains('li', 'Trip').contains('button', 'Forget').click();

      cy.contains('li', 'Trip').should('not.exist');
      cy.contains('li', 'Wedding').should('be.visible');
      cy.then(() => kept.list()).then((list) => {
        expect(list.map((f) => f.name)).to.deep.equal(['Wedding']);
      });
    });

    it('does not pick anything when the folder picker is closed', () => {
      stubPicker('closed');
      const aim = stubAim();
      mountKept(aim);

      cy.contains('button', 'Keep a folder…').click();

      cy.contains('Nothing picked yet.').should('be.visible');
      cy.get('[role=alert]').should('not.exist');
      cy.contains('h3', 'Kept folders').should('not.exist');
      cy.wrap(aim.calls).should('have.length', 0);
    });

    it('still picks the files, and says so, when the folder cannot be kept', () => {
      const { handle } = folderHandle('Trip', photos('a.jpg', 'b.jpg'));
      stubPicker(handle);
      const kept = { ...memoryKeptFolders(), keep: () => Promise.reject(new Error('QuotaExceededError')) };
      mountKept(stubAim({ check: TWO }), kept);

      cy.contains('button', 'Keep a folder…').click();

      cy.contains('2 files · 8 B').should('be.visible');
      cy.get('[role=alert]').should('have.text', 'Trip could not be kept in this browser; its files were picked anyway.');
    });

    it('offers neither the button nor the list without the browser API', () => {
      Reflect.deleteProperty(window, 'showDirectoryPicker');
      Reflect.deleteProperty(Window.prototype, 'showDirectoryPicker');
      expect('showDirectoryPicker' in window).to.equal(false);
      const kept = memoryKeptFolders();
      cy.then(() => kept.keep(folderHandle('Trip', photos('a.jpg')).handle));
      mountKept(stubAim(), kept);

      cy.contains('button', 'Choose photos…').should('be.visible');
      cy.contains('button', 'Keep a folder…').should('not.exist');
      cy.contains('h3', 'Kept folders').should('not.exist');
    });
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
