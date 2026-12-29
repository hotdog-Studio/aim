import { DEFAULT_BODY, DEFAULT_EVENTS, DEFAULT_TITLE } from '@aim/core/notifications';
import type { ToolView } from '@aim/core/events';
import type { PluginDescription } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import type { AppSettings } from '@aim/core/settings';
import type { MaskedSettings } from '../../server/settings.ts';
import { SettingsPage } from './SettingsPage.tsx';

const described = (kind: PluginDescription['kind'], typeId: string, properties: Record<string, unknown>): PluginDescription => ({
  kind,
  typeId,
  displayName: typeId === 'folder' ? 'Folder' : typeId,
  schema: { type: 'object', properties },
  producesLocalCopy: typeId === 'folder',
  supportsTest: kind === 'notifier',
  builtin: true,
});
const sourceType = (typeId: string, displayName: string, properties: Record<string, unknown>): PluginDescription => ({
  ...described('source', typeId, properties),
  displayName,
  capabilities: { mounts: typeId === 'block', camera: typeId === 'ptp', cameraFolders: typeId !== 'drop', removable: typeId !== 'drop' },
});
const plugins = [
  described('exporter', 'folder', { root: { default: '/import', type: 'string' } }),
  described('notifier', 'ntfy', { topic: { type: 'string' } }),
  sourceType('block', 'Card reader', {}),
  sourceType('ptp', 'Camera (PTP/MTP)', {}),
  sourceType('drop', 'Drop folder', { dir: { type: 'string', title: 'Folder' } }),
];

/** The masked document as GET /api/settings answers it: a folder exporter, and one whose plugin is gone. */
const doc: AppSettings = AppSettingsSchema.parse({
  exporters: [
    { id: 'nas', type: 'folder', name: 'NAS', order: 0, config: { root: '/mnt/nas' } },
    { id: 'old', type: 'gone', name: 'Old', enabled: false, order: 1, config: { token: '••••9876' } },
  ],
});
/** The revision the page loads with: a save sends it back. */
const REVISION = 3;
const initial: MaskedSettings = { settings: doc, plugins, plugin_errors: [], revision: REVISION };

const PUT = { method: 'PUT', pathname: '/api/settings' };
const GET = { method: 'GET', pathname: '/api/settings' };

/** What GET /api/settings answers: a save reads the stored document first. */
function stored(settings: AppSettings = doc): void {
  cy.intercept(GET, { body: { settings, plugins, plugin_errors: [], revision: REVISION } }).as('get');
}

function mount(): void {
  cy.mount(<SettingsPage initial={initial} username="admin" envUser={false} tz="UTC" />);
}

function mountWithRepairs(repairs: string[]): void {
  cy.mount(<SettingsPage initial={initial} username="admin" envUser={false} tz="UTC" repairs={repairs} />);
}

/** A section by its heading, as a selector, so every assertion starts at `cy` (Sonar S2699 reads only those). */
const section = (title: string): string => `section:has(h2:contains("${title}"))`;

/** Spies on the page's own fetch: a request the page never makes is then provably absent. */
function spyFetch(): void {
  cy.window().then((win) => {
    cy.spy(win, 'fetch').as('fetch');
  });
}

describe('<SettingsPage>', () => {
  // Unchanged since the page loaded, unless a test intercepts GET again (the newest intercept wins).
  beforeEach(() => stored());

  it('renders and edits every section without a React warning', () => {
    cy.window().then((win) => {
      cy.spy(win.console, 'error').as('consoleError');
    });
    mount();
    cy.get(section('Import behaviour')).contains('label', 'Poll interval').find('input').clear().type('7');
    cy.get(section('Sources')).contains('button', 'Add source').click();
    cy.get(section('Sources')).find('li[aria-label="Card reader"]').contains('label', 'Enabled').find('input').uncheck();
    cy.get(section('Pipeline')).find('li[aria-label="NAS"]').contains('label', 'Root').find('input').type('/x');
    cy.get(section('Pipeline')).find('button[title="Move down"]').first().click();
    cy.get(section('Notifications')).contains('button', 'Add notifier').click();
    cy.get(section('Notifications')).find('li[aria-label="ntfy"]').contains('label', 'Card detected').find('input').check();
    cy.get(section('Account and storage')).contains('button', 'Clear thumbnails').click();
    cy.get(section('Account and storage')).contains('button', 'Cancel').click();
    // The CT dev server's own HMR client may log at any time; nothing else may.
    cy.get('@consoleError')
      .its('args')
      .should((args: unknown[][]) => {
        const logged = args.map((a) => a.map(String).join(' ')).filter((line) => !line.startsWith('[webpack-dev-server]'));
        expect(logged).to.deep.equal([]);
      });
  });

  it('shows the seven sections in order, says when changes apply, and starts with nothing to save', () => {
    mount();
    cy.contains('h1', 'Settings');
    cy.contains('Changes apply to the next job.').should('be.visible');
    cy.get('h2')
      .then((h) => [...h].map((e) => e.textContent))
      .should('deep.equal', ['Import behaviour', 'Sources', 'Pipeline', 'Notifications', 'Settings file', 'Tools', 'Account and storage']);
    for (const title of ['Import behaviour', 'Sources', 'Pipeline', 'Notifications']) {
      cy.get(section(title)).contains('button', 'Save').should('be.disabled');
    }
    cy.get(section('Notifications')).should('contain.text', 'No notifiers yet.');
    cy.get(section('Pipeline')).find('li[aria-label="Old"]').should('contain.text', 'Unknown exporter type "gone"');
  });

  it('holds the settings file buttons back while a section has unsaved changes, and gives them back once it is saved', () => {
    cy.intercept(PUT, { body: { ok: true, reloaded: true, revision: REVISION + 1 } }).as('put');
    mount();
    cy.get(section('Settings file')).contains('button', 'Save to a file…').should('be.enabled');
    cy.get(section('Settings file')).contains('button', 'Load from a file…').should('be.enabled');
    cy.get(section('Import behaviour')).contains('label', 'Poll interval').find('input').clear().type('7');
    cy.get(section('Settings file')).contains('button', 'Save to a file…').should('be.disabled');
    cy.get(section('Settings file')).contains('button', 'Load from a file…').should('be.disabled');
    cy.get(section('Settings file')).should('contain.text', 'Save or undo the changes above first');
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.wait('@put');
    cy.get(section('Settings file')).contains('button', 'Save to a file…').should('be.enabled');
    cy.get(section('Settings file')).should('not.contain.text', 'Save or undo the changes above first');
  });

  it('reads the document again after a load, so the sections show what came in', () => {
    const loaded: AppSettings = AppSettingsSchema.parse({
      exporters: [
        { id: 'nas', type: 'folder', name: 'NAS', order: 0, config: { root: '/mnt/nas' } },
        { id: 'new-one', type: 'folder', name: 'Loaded destination', order: 1, config: { root: '/mnt/loaded' } },
      ],
    });
    cy.intercept('POST', '/api/settings/file/read', {
      body: {
        head: { aim_version: '1.20.9', platform: 'linux', packaging: 'server', saved_at: '2026-12-28T10:00:00.000Z', secrets: false },
        revision: REVISION,
        items: [
          {
            key: 'exporters:new-one', list: 'exporters', id: 'new-one', type: 'folder', name: 'Loaded destination', mark: 'new', sameName: false, idTaken: false,
            notes: [], keys: [], values: {}, tickable: true, ticked: true,
          },
        ],
        general: null,
        cards: [],
        errors: [],
      },
    });
    cy.intercept('POST', '/api/settings/file/apply', {
      body: { ok: true, revision: REVISION + 1, reloaded: true, came_in: ['exporters:new-one'], switched_off: [], left_out: [], cards: { written: true, count: 0 } },
    }).as('apply');
    stored(loaded);
    mount();
    cy.get(section('Pipeline')).find('li[aria-label="Loaded destination"]').should('not.exist');
    cy.get(section('Settings file')).contains('button', 'Load from a file…').click();
    cy.get('input[type=file]').selectFile({ contents: Cypress.Buffer.from('{}'), fileName: 'aim-settings.json' }, { force: true });
    cy.contains('dialog button', 'Load 1 item and 0 cards').click();
    cy.wait('@apply');
    cy.wait('@get');
    cy.contains('dialog h4', 'Came in').should('be.visible');
    cy.get(section('Pipeline')).find('li[aria-label="Loaded destination"]').should('exist');
  });

  it('reads the document again when a load finds the settings changed meanwhile, and the notes on a card follow what is stored now', () => {
    const changed: AppSettings = AppSettingsSchema.parse({
      exporters: [
        { id: 'nas', type: 'folder', name: 'NAS', order: 0, config: { root: '/mnt/nas' } },
        { id: 'new-one', type: 'folder', name: 'Loaded destination', order: 1, config: { root: '/mnt/loaded' } },
      ],
    });
    const list = {
      head: { aim_version: '1.20.9', platform: 'linux', packaging: 'server', saved_at: '2026-12-28T10:00:00.000Z', secrets: false },
      revision: REVISION,
      items: [
        {
          key: 'exporters:new-one', list: 'exporters', id: 'new-one', type: 'folder', name: 'Loaded destination', mark: 'new', sameName: false, idTaken: false,
          notes: [], keys: [], values: {}, tickable: true, ticked: true,
        },
      ],
      general: null,
      cards: [{ id: 'CARD', mark: 'new', label: null, nickname: 'Body 1', rules: { exporters: ['nas', 'new-one'] }, notes: [], tickable: true, ticked: true }],
      errors: [],
    };
    cy.intercept('POST', '/api/settings/file/read', { body: list });
    cy.intercept('POST', '/api/settings/file/apply', { statusCode: 409, body: { error: 'stale', list } }).as('apply');
    stored(changed);
    mount();
    cy.get(section('Settings file')).contains('button', 'Load from a file…').click();
    cy.get('input[type=file]').selectFile({ contents: Cypress.Buffer.from('{}'), fileName: 'aim-settings.json' }, { force: true });
    cy.contains('dialog li', 'Loaded destination').find('input[type=checkbox]').uncheck();
    // This page has not got the destination, so the card's rules lose it.
    cy.contains('dialog li', 'Body 1').should('contain.text', '"Loaded destination" is taken out of its rules');
    cy.contains('dialog button', 'Load 0 items and 1 card').click();
    cy.wait('@apply');
    cy.wait('@get');
    cy.contains('The settings changed meanwhile; here is the list again').should('be.visible');
    // The page read the document again: the destination is here now, so the card keeps its name for it.
    cy.get(section('Pipeline')).find('li[aria-label="Loaded destination"]').should('exist');
    cy.contains('dialog li', 'Body 1').should('not.contain.text', 'is taken out of its rules');
  });

  it('lists what the worker repaired in the stored settings above the sections', () => {
    mountWithRepairs(['exporters[0]: Invalid input; this one is not in use', 'and 3 more']);
    cy.get('output').should('contain.text', 'could not be used').and('contain.text', 'add a missing destination').and('be.visible');
    cy.get('output li')
      .then((items) => [...items].map((e) => e.textContent))
      .should('deep.equal', ['exporters[0]: Invalid input; this one is not in use', 'and 3 more']);
    cy.get('output').next().should('contain.text', 'Import behaviour');
  });

  it('lists a repeated repair line once', () => {
    mountWithRepairs(['Destination 1 was not in use: m', 'Destination 1 was not in use: m']);
    cy.get('output li').should('have.length', 1);
  });

  it('shows no repair banner when nothing was repaired', () => {
    mount();
    cy.contains('h1', 'Settings');
    cy.contains('could not be used').should('not.exist');
  });

  it('hands AIM_AUTH=off to the account section', () => {
    cy.mount(<SettingsPage initial={initial} username="anonymous" envUser={false} tz="UTC" authDisabled />);
    cy.get(section('Account and storage')).should('contain.text', 'Login is disabled (AIM_AUTH=off).');
    cy.get(section('Account and storage')).contains('button', 'Log out everywhere').should('not.exist');
  });

  it('saves Import behaviour as the whole document, then says Saved until the next edit', () => {
    cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
    mount();
    cy.get(section('Import behaviour')).should('contain.text', 'Unmount or eject the card after every exporter finishes.');
    cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').should('be.checked').uncheck();
    cy.get(section('Import behaviour')).contains('button', 'Save').should('be.enabled').click();
    cy.wait('@put').its('request.body').should('deep.equal', { ...doc, general: { ...doc.general, auto_import: false }, revision: REVISION });
    cy.get(section('Import behaviour')).find('output').should('have.text', 'Saved');
    cy.get(section('Import behaviour')).contains('button', 'Save').should('be.disabled');
    cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').check();
    cy.get(section('Import behaviour')).find('output').should('not.exist');
    cy.get(section('Import behaviour')).contains('button', 'Save').should('be.enabled');
  });

  it('keeps the stored inbox_events through an Import behaviour save, and nothing else of the stored general', () => {
    // inbox_events is the Notifications section's; the stored poll interval is not carried over an emptied field.
    stored({ ...doc, general: { ...doc.general, poll_interval_s: 9, inbox_events: ['job.problem'] } });
    cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
    mount();
    cy.get(section('Import behaviour')).contains('label', 'Poll interval').find('input').clear();
    cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').uncheck();
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.wait('@put')
      .its('request.body')
      .should((body: AppSettings) => {
        expect(body.general.inbox_events).to.deep.equal(['job.problem']);
        expect(body.general.poll_interval_s).to.equal(3);
        expect(body.general.auto_import).to.equal(false);
      });
  });

  it("leaves another section's unsaved edits out of a save", () => {
    cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
    mount();
    cy.get(section('Pipeline')).find('li[aria-label="NAS"]').contains('label', 'Name').find('input').type(' 2');
    cy.get(section('Import behaviour')).contains('label', 'Poll interval').find('input').clear().type('5');
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.wait('@put')
      .its('request.body')
      .should((body: AppSettings) => {
        expect(body.general.poll_interval_s).to.equal(5);
        expect(body.exporters).to.deep.equal(doc.exporters);
      });
    cy.get(section('Pipeline')).contains('button', 'Save').should('be.enabled');
    cy.get(section('Pipeline')).find('li[aria-label="NAS 2"]').should('exist');
  });

  it('lays the saved section over the stored document, so a change made elsewhere since stays', () => {
    // The dashboard turned auto-import off after this page loaded with it on.
    stored({ ...doc, general: { ...doc.general, auto_import: false } });
    cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
    mount();
    cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').should('be.checked');
    cy.get(section('Pipeline')).find('li[aria-label="NAS"]').contains('label', 'Root').find('input').clear().type('/mnt/photos');
    cy.get(section('Pipeline')).contains('button', 'Save').click();
    cy.wait('@put')
      .its('request.body')
      .should((body: AppSettings) => {
        expect(body.general.auto_import).to.equal(false);
        expect(body.exporters[0]?.config).to.deep.equal({ root: '/mnt/photos' });
      });
    // A section without edits now shows the stored value, with nothing to save.
    cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').should('not.be.checked');
    cy.get(section('Import behaviour')).contains('button', 'Save').should('be.disabled');
  });

  it("keeps another section's unsaved edits when a save brings a newer document", () => {
    stored({ ...doc, general: { ...doc.general, auto_import: false } });
    cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
    mount();
    cy.get(section('Import behaviour')).contains('label', 'Poll interval').find('input').clear().type('5');
    cy.get(section('Pipeline')).find('li[aria-label="NAS"]').contains('label', 'Name').find('input').type(' 2');
    cy.get(section('Pipeline')).contains('button', 'Save').click();
    cy.wait('@put');
    cy.get(section('Pipeline')).find('output').should('have.text', 'Saved');
    cy.get(section('Import behaviour')).contains('label', 'Poll interval').find('input').should('have.value', '5');
    cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').should('be.checked');
    cy.get(section('Import behaviour')).contains('button', 'Save').should('be.enabled');
  });

  it('sends nothing when the stored document cannot be read first, and keeps the edits', () => {
    cy.intercept(GET, { statusCode: 503, body: { error: 'Import service restarting' } });
    mount();
    spyFetch();
    cy.get(section('Import behaviour')).contains('label', 'Only camera folders').find('input').uncheck();
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.get(section('Import behaviour'))
      .find('[role=alert]')
      .should('have.text', 'Not saved: could not read the current settings. Try again.');
    cy.get('@fetch').should('not.have.been.calledWithMatch', '/api/settings', { method: 'PUT' });
    cy.get(section('Import behaviour')).contains('label', 'Only camera folders').find('input').should('not.be.checked');
    cy.get(section('Import behaviour')).contains('button', 'Save').should('be.enabled');
  });

  it('checks a section before sending it: a number out of range shows under its field', () => {
    mount();
    spyFetch();
    cy.get(section('Import behaviour')).contains('label', 'Poll interval').find('input').should('have.attr', 'max', '30').clear().type('99');
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.get(section('Import behaviour')).contains('label', 'Poll interval').parent().should('contain.text', 'Too big');
    cy.get(section('Import behaviour')).find('[role=alert]').should('contain.text', 'Not saved.');
    // Only the read of the stored document went out; no PUT.
    cy.get('@fetch').should('have.been.calledOnceWith', '/api/settings');
    cy.get('@fetch').should('not.have.been.calledWithMatch', '/api/settings', { method: 'PUT' });
  });

  it("puts a refusal at the section's fields, and what no field shows in its summary", () => {
    cy.intercept(PUT, {
      statusCode: 400,
      body: {
        error: 'validation',
        errors: [
          { path: 'exporters.0.config.root', message: 'Does not exist' },
          { path: 'exporters.0.config.reject', message: 'rejected' },
          { path: 'exporters.1.type', message: 'Unknown exporter type "gone"' },
        ],
      },
    }).as('put');
    mount();
    cy.get(section('Pipeline')).find('li[aria-label="NAS"]').contains('label', 'Root').find('input').clear().type('/mnt/gone');
    cy.get(section('Pipeline')).contains('button', 'Save').click();
    cy.wait('@put').its('request.body.exporters.0.config').should('deep.equal', { root: '/mnt/gone' });
    cy.get(section('Pipeline')).find('li[aria-label="NAS"]').contains('label', 'Root').parent().should('contain.text', 'Does not exist');
    cy.get(section('Pipeline'))
      .find('[role=alert]')
      .should('contain.text', 'Not saved.')
      .and('contain.text', 'NAS · reject: rejected')
      .and('not.contain.text', 'Does not exist')
      .and('not.contain.text', 'type:');
    cy.get(section('Pipeline')).contains('button', 'Save').should('be.enabled');
    // Moving an instance makes the refusal's indexes stale, so its field errors go.
    cy.get(section('Pipeline')).find('li[aria-label="NAS"]').find('button[aria-label="Move NAS down"]').click();
    cy.get(section('Pipeline')).contains('Does not exist').should('not.exist');
  });

  it("names another section's instance in the saving section's summary", () => {
    cy.intercept(PUT, {
      statusCode: 400,
      body: { error: 'validation', errors: [{ path: 'exporters.1.type', message: 'Unknown exporter type "gone"' }] },
    });
    mount();
    cy.get(section('Import behaviour')).contains('label', 'Thumbnails').find('input').uncheck();
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.get(section('Import behaviour')).find('[role=alert]').should('contain.text', 'Old · type: Unknown exporter type "gone"');
    cy.get(section('Pipeline')).find('[role=alert]').should('not.exist');
  });

  it('says when the change is saved but the worker did not reload it', () => {
    cy.intercept(PUT, { body: { ok: true, reloaded: false } });
    mount();
    cy.get(section('Import behaviour')).contains('label', 'Only camera folders').find('input').uncheck();
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.get(section('Import behaviour'))
      .contains('output', 'Saved, but the worker did not reload; it picks the change up at its next start.')
      .should('have.class', 'text-amber-700');
    cy.get(section('Import behaviour')).find('[role=alert]').should('not.exist');
    cy.get(section('Import behaviour')).contains('button', 'Save').should('be.disabled');
  });

  it('reads a 503 as not saved: the edits stay and the section stays dirty', () => {
    cy.intercept(PUT, { statusCode: 503, body: { error: 'Import service restarting' } });
    mount();
    cy.get(section('Import behaviour')).contains('label', 'Only camera folders').find('input').uncheck();
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.get(section('Import behaviour')).find('[role=alert]').should('have.text', 'Not saved: the worker is unreachable. Try again.');
    cy.get(section('Import behaviour')).contains('did not reload').should('not.exist');
    cy.get(section('Import behaviour')).contains('label', 'Only camera folders').find('input').should('not.be.checked');
    cy.get(section('Import behaviour')).contains('button', 'Save').should('be.enabled');
  });

  it('keeps an edit made while its own save is in flight, and stays dirty with no "Saved" beside it', () => {
    cy.intercept(PUT, (req) => req.reply({ delay: 500, body: { ok: true, reloaded: true } })).as('put');
    mount();
    cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').uncheck();
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.get(section('Import behaviour')).contains('button', 'Save').should('have.attr', 'aria-busy', 'true');
    cy.get(section('Import behaviour')).contains('label', 'Extensions').find('input').type(',raw').blur();
    cy.wait('@put').its('request.body.general').should('deep.include', { auto_import: false, extensions: doc.general.extensions });
    cy.get(section('Import behaviour')).contains('button', 'Save').should('not.have.attr', 'aria-busy');
    cy.get(section('Import behaviour')).contains('label', 'Extensions').find('input').should('have.value', `${doc.general.extensions},raw`);
    cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').should('not.be.checked');
    cy.get(section('Import behaviour')).contains('button', 'Save').should('be.enabled');
    cy.get(section('Import behaviour')).find('output').should('not.exist');
  });

  it('reads a draft whose keys only changed order as unchanged: nothing to save', () => {
    const labelled = [described('exporter', 'folder', { root: { default: '/import', type: 'string' }, label: { type: 'string' } })];
    const settings = AppSettingsSchema.parse({
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', order: 0, config: { root: '/mnt/nas', label: 'Home' } }],
    });
    cy.mount(<SettingsPage initial={{ settings, plugins: labelled, plugin_errors: [], revision: REVISION }} username="admin" envUser={false} tz="UTC" />);
    // Emptied, Root's key goes; typed back, it comes after Label: the same config, its keys reordered.
    cy.get(section('Pipeline')).contains('label', 'Root').find('input').clear();
    cy.get(section('Pipeline')).contains('button', 'Save').should('be.enabled');
    cy.get(section('Pipeline')).contains('label', 'Root').find('input').type('/mnt/nas');
    cy.get(section('Pipeline')).contains('label', 'Root').find('input').should('have.value', '/mnt/nas');
    cy.get(section('Pipeline')).contains('button', 'Save').should('be.disabled');
  });

  it('puts every error of a refusal in the summary when an instance moved while it was in flight', () => {
    cy.intercept(PUT, {
      delay: 500,
      statusCode: 400,
      body: { error: 'validation', errors: [{ path: 'exporters.0.config.root', message: 'Does not exist' }] },
    }).as('put');
    mount();
    cy.get(section('Pipeline')).find('li[aria-label="NAS"]').contains('label', 'Root').find('input').clear().type('/mnt/gone');
    cy.get(section('Pipeline')).contains('button', 'Save').click();
    cy.get(section('Pipeline')).contains('button', 'Save').should('have.attr', 'aria-busy', 'true');
    // While the PUT is out, NAS moves below Old: index 0 is Old's now.
    cy.get(section('Pipeline')).find('button[aria-label="Move NAS down"]').click();
    cy.wait('@put');
    cy.get(section('Pipeline')).find('[role=alert]').should('contain.text', 'Not saved.').and('contain.text', 'NAS · root: Does not exist');
    cy.get(section('Pipeline')).find('li[aria-label="Old"]').should('not.contain.text', 'Does not exist');
    cy.get(section('Pipeline')).find('li[aria-label="NAS"]').should('not.contain.text', 'Does not exist');
  });

  it('keeps the edits when AIM cannot be reached', () => {
    cy.intercept(PUT, { forceNetworkError: true });
    mount();
    cy.get(section('Import behaviour')).contains('label', 'Extensions').find('input').clear().type('jpg,arw');
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.get(section('Import behaviour')).find('[role=alert]').should('contain.text', 'Cannot reach AIM. Try again.');
    cy.get(section('Import behaviour')).contains('label', 'Extensions').find('input').should('have.value', 'jpg,arw');
    cy.get(section('Import behaviour')).contains('button', 'Save').should('be.enabled');
  });

  it('shows the server’s own message when a save fails, and no reload notice', () => {
    cy.intercept(PUT, { statusCode: 500, body: { error: 'The database is locked' } });
    mount();
    cy.get(section('Import behaviour')).contains('label', 'Extensions').find('input').clear().type('jpg,arw');
    cy.get(section('Import behaviour')).contains('button', 'Save').click();
    cy.get(section('Import behaviour')).find('[role=alert]').should('have.text', 'The database is locked');
    cy.get(section('Import behaviour')).should('not.contain.text', 'changed elsewhere');
  });

  describe('a revision behind', () => {
    /** The document as someone else saved it meanwhile: another poll interval and thumbnails off, NAS renamed, the camera source off. */
    const elsewhere: AppSettings = {
      ...doc,
      general: { ...doc.general, thumbnails: false, poll_interval_s: 12 },
      exporters: doc.exporters.map((e) => (e.id === 'nas' ? { ...e, name: 'NAS (renamed)' } : e)),
      sources: doc.sources.map((s) => (s.id === 'ptp' ? { ...s, enabled: false } : s)),
    };
    const STALE = { error: 'stale', settings: elsewhere, revision: 8 };

    /** The user's edits: a concurrent-jobs value, a poll interval the server also changed, the card reader off. */
    function edit(): void {
      cy.get(section('Import behaviour')).contains('label', 'Concurrent jobs').find('input').clear().type('3');
      cy.get(section('Import behaviour')).contains('label', 'Poll interval').find('input').clear().type('7');
      cy.get(section('Sources')).find('li[aria-label="Card reader"]').contains('label', 'Enabled').find('input').uncheck();
    }

    it('sends the revision the page loaded with, and the one each answer brings after that', () => {
      cy.intercept(PUT, { body: { ok: true, reloaded: true, revision: 4 } }).as('put');
      mount();
      cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').uncheck();
      cy.get(section('Import behaviour')).contains('button', 'Save').click();
      cy.wait('@put').its('request.body.revision').should('equal', REVISION);
      cy.get(section('Import behaviour')).find('output').should('have.text', 'Saved');
      cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').check();
      cy.get(section('Import behaviour')).contains('button', 'Save').click();
      cy.wait('@put').its('request.body.revision').should('equal', 4);
    });

    it('says “Settings changed elsewhere; reloaded” in the section saved, as an alert, and keeps it dirty', () => {
      cy.intercept(PUT, { statusCode: 409, body: STALE }).as('put');
      mount();
      edit();
      cy.get(section('Import behaviour')).contains('button', 'Save').click();
      cy.wait('@put');
      cy.get(section('Import behaviour')).find('[role=alert]').should('have.text', 'Settings changed elsewhere; reloaded');
      cy.get(section('Import behaviour')).find('output').should('not.exist');
      cy.get(section('Import behaviour')).contains('button', 'Save').should('be.enabled');
    });

    it('keeps an edit whose key the server did not change, and gives a key it changed the server’s value', () => {
      cy.intercept(PUT, { statusCode: 409, body: STALE }).as('put');
      mount();
      edit();
      cy.get(section('Import behaviour')).contains('button', 'Save').click();
      cy.wait('@put');
      cy.get(section('Import behaviour')).contains('label', 'Concurrent jobs').find('input').should('have.value', '3');
      cy.get(section('Import behaviour')).contains('label', 'Poll interval').find('input').should('have.value', '12');
      cy.get(section('Import behaviour')).contains('label', 'Thumbnails').find('input').should('not.be.checked');
    });

    it('reloads the other sections too: an unedited one takes the server’s, an edited one keeps its edit and takes the server’s other changes', () => {
      cy.intercept(PUT, { statusCode: 409, body: STALE }).as('put');
      mount();
      edit();
      cy.get(section('Import behaviour')).contains('button', 'Save').click();
      cy.wait('@put');
      cy.get(section('Pipeline')).find('li[aria-label="NAS (renamed)"]').should('exist');
      cy.get(section('Pipeline')).contains('button', 'Save').should('be.disabled');
      cy.get(section('Sources')).find('li[aria-label="Card reader"]').contains('label', 'Enabled').find('input').should('not.be.checked');
      cy.get(section('Sources')).find('li[aria-label="Camera"]').contains('label', 'Enabled').find('input').should('not.be.checked');
      cy.get(section('Sources')).contains('button', 'Save').should('be.enabled');
    });

    it('saves again on the revision the 409 brought, with the merged section over the reloaded document', () => {
      cy.intercept(PUT, { statusCode: 409, body: STALE }).as('stale');
      mount();
      edit();
      cy.get(section('Import behaviour')).contains('button', 'Save').click();
      cy.wait('@stale');
      stored(elsewhere); // what GET answers now
      cy.intercept(PUT, { body: { ok: true, reloaded: true, revision: 9 } }).as('put');
      cy.get(section('Import behaviour')).contains('button', 'Save').click();
      cy.wait('@put')
        .its('request.body')
        .should((body: AppSettings & { revision: number }) => {
          expect(body.revision).to.equal(8);
          expect(body.general).to.include({ max_concurrent_jobs: 3, poll_interval_s: 12, thumbnails: false });
          expect(body.exporters[0]?.name).to.equal('NAS (renamed)');
          expect(body.sources.find((s) => s.id === 'ptp')?.enabled).to.equal(false);
          expect(body.sources.find((s) => s.id === 'block')?.enabled).to.equal(true); // the Sources draft is not this section's
        });
      cy.get(section('Import behaviour')).find('output').should('have.text', 'Saved');
    });
  });

  it('adds a notifier and saves it with the default events, title and body', () => {
    cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
    mount();
    cy.get(section('Notifications')).find('select[aria-label="Notifier type"]').should('have.value', 'ntfy');
    cy.get(section('Notifications')).contains('button', 'Add notifier').click();
    cy.get(section('Notifications')).find('li[aria-label="ntfy"]').contains('label', 'Topic').find('input').type('aim');
    cy.get(section('Notifications')).contains('button', 'Save').click();
    cy.wait('@put')
      .its('request.body.notifiers.0')
      .should('deep.include', { type: 'ntfy', enabled: true, events: DEFAULT_EVENTS, title: DEFAULT_TITLE, body: DEFAULT_BODY, config: { topic: 'aim' } });
    cy.get(section('Notifications')).find('output').should('have.text', 'Saved');
  });

  describe('the Sources section', () => {
    const drop = (id: string, dir: string) => ({ id, type: 'drop', name: id, enabled: true, config: { dir } });

    it('stands after Import behaviour and lists the stored source instances by name, with their types', () => {
      mount();
      cy.get(section('Sources')).find('li[aria-label]').then((rows) => [...rows].map((r) => r.getAttribute('aria-label'))).should('deep.equal', ['Card reader', 'Camera']);
      cy.get(section('Sources')).find('li[aria-label="Camera"]').should('contain.text', 'Camera (PTP/MTP)');
      cy.get(section('Sources')).find('select[aria-label="Source type"] option').then((o) => [...o].map((e) => e.textContent)).should('deep.equal', ['Card reader', 'Camera (PTP/MTP)', 'Drop folder']);
    });

    it('adds a drop folder and saves it as part of the whole document, with the other sections untouched', () => {
      cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
      mount();
      cy.get(section('Pipeline')).find('li[aria-label="NAS"]').contains('label', 'Name').find('input').type(' 2');
      cy.get(section('Sources')).find('select[aria-label="Source type"]').select('Drop folder');
      cy.get(section('Sources')).contains('button', 'Add source').click();
      cy.get(section('Sources')).find('li[aria-label="Drop folder"]').contains('label', 'Folder').find('input').type('/drop/studio');
      cy.get(section('Sources')).contains('button', 'Save').click();
      cy.wait('@put')
        .its('request.body')
        .should((body: AppSettings) => {
          expect(body.sources.map((x) => x.type)).to.deep.equal(['block', 'ptp', 'drop']);
          expect(body.sources[2]).to.deep.include({ name: 'Drop folder', enabled: true, config: { dir: '/drop/studio' } });
          expect(body.exporters).to.deep.equal(doc.exporters);
        });
      cy.get(section('Sources')).find('output').should('have.text', 'Saved');
      cy.get(section('Pipeline')).contains('button', 'Save').should('be.enabled');
    });

    it('puts a refusal at the field of the instance, as sources.<i>.config.<field>', () => {
      const withInbox = { ...doc, sources: [...doc.sources, drop('Inbox', '/mnt/nas/in')] };
      cy.intercept(PUT, {
        statusCode: 400,
        body: { error: 'validation', errors: [{ path: 'sources.2.config.dir', message: 'exporter NAS root /mnt/nas overlaps the drop folder /mnt/nas/in2' }] },
      }).as('put');
      stored(withInbox);
      cy.mount(<SettingsPage initial={{ ...initial, settings: withInbox }} username="admin" envUser={false} tz="UTC" />);
      cy.get(section('Sources')).find('li[aria-label="Inbox"]').contains('label', 'Folder').find('input').clear().type('/mnt/nas/in2');
      cy.get(section('Sources')).contains('button', 'Save').click();
      cy.wait('@put');
      cy.get(section('Sources')).find('li[aria-label="Inbox"]').should('contain.text', 'overlaps the drop folder');
      cy.get(section('Sources')).find('[role=alert]').should('have.text', 'Not saved.');
    });

    it('warns while no source is enabled, and saves a list with every source off', () => {
      cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
      mount();
      cy.get(section('Sources')).contains('No source is enabled').should('not.exist');
      cy.get(section('Sources')).find('li[aria-label="Card reader"]').contains('label', 'Enabled').find('input').uncheck();
      cy.get(section('Sources')).find('li[aria-label="Camera"]').contains('label', 'Enabled').find('input').uncheck();
      cy.get(section('Sources')).contains('No source is enabled: AIM will detect nothing.').should('be.visible');
      cy.get(section('Sources')).contains('button', 'Save').click();
      cy.wait('@put').its('request.body.sources').should('deep.equal', doc.sources.map((x) => ({ ...x, enabled: false })));
    });

    it('keeps the sources stored elsewhere through a save of another section', () => {
      const only = doc.sources.slice(0, 1);
      stored({ ...doc, sources: only });
      cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
      mount();
      cy.get(section('Import behaviour')).contains('label', 'Poll interval').find('input').clear().type('5');
      cy.get(section('Import behaviour')).contains('button', 'Save').click();
      cy.wait('@put').its('request.body.sources').should('deep.equal', only);
      cy.get(section('Sources')).find('li[aria-label]').should('have.length', 1);
    });

    it('lists the plugin files that failed to load at the top of Sources, and only there', () => {
      const broken = { file: '/config/plugins/broken.mjs', error: 'Unexpected token' };
      cy.mount(<SettingsPage initial={{ ...initial, plugin_errors: [broken] }} username="admin" envUser={false} tz="UTC" />);
      cy.get(section('Sources')).should('contain.text', broken.file);
      cy.get(section('Pipeline')).should('not.contain.text', broken.file);
    });
  });

  describe('the AIM row', () => {
    /** The row above the notifier instances: the events the Notifications page keeps. */
    const aim = (): string => `${section('Notifications')} fieldset:has(> legend:contains("AIM"))`;

    it('stands above the instances with the stored events, and says what it is for', () => {
      const settings = AppSettingsSchema.parse({
        ...doc,
        general: { ...doc.general, inbox_events: ['job.problem', 'card.detected'] },
        notifiers: [{ id: 'phone', type: 'ntfy', name: 'Phone', config: { topic: 'aim' } }],
      });
      cy.mount(<SettingsPage initial={{ ...initial, settings }} username="admin" envUser={false} tz="UTC" />);
      cy.get(section('Notifications')).find('fieldset').first().children('legend').should('have.text', 'AIM');
      cy.get(aim()).should('contain.text', 'Kept on the Notifications page');
      cy.get(aim()).find('input[type=checkbox]').should('have.length', 5);
      for (const [label, checked] of [
        ['Job finished', false],
        ['Job problem', true],
        ['Card removable', false],
        ['Card detected', true],
        ['System error', false],
      ] as const) {
        cy.get(aim()).contains('label', label).find('input').should(checked ? 'be.checked' : 'not.be.checked');
      }
      // The instance below keeps its own events, unaffected by the row.
      cy.get(section('Notifications')).find('li[aria-label="Phone"]').contains('label', 'Job finished').find('input').should('be.checked');
    });

    it('saves its change with the Notifications section, in event order, and leaves the rest of general alone', () => {
      cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
      mount();
      cy.get(section('Notifications')).contains('button', 'Save').should('be.disabled');
      cy.get(aim()).contains('label', 'System error').find('input').should('be.checked').uncheck();
      cy.get(aim()).contains('label', 'Card detected').find('input').check();
      cy.get(aim()).contains('label', 'Job finished').find('input').uncheck();
      cy.get(section('Notifications')).contains('button', 'Save').should('be.enabled').click();
      cy.wait('@put')
        .its('request.body')
        .should('deep.equal', { ...doc, general: { ...doc.general, inbox_events: ['job.problem', 'card.detected'] }, revision: REVISION });
      cy.get(section('Notifications')).find('output').should('have.text', 'Saved');
      cy.get(section('Notifications')).contains('button', 'Save').should('be.disabled');
      cy.get(aim()).contains('label', 'Job problem').find('input').should('be.checked');
    });

    it('saves an empty selection: the page then keeps nothing', () => {
      cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
      mount();
      for (const label of ['Job finished', 'Job problem', 'System error']) {
        cy.get(aim()).contains('label', label).find('input').uncheck();
      }
      cy.get(section('Notifications')).contains('button', 'Save').click();
      cy.wait('@put').its('request.body.general.inbox_events').should('deep.equal', []);
    });

    it("stays out of the other sections' saves, and survives them", () => {
      cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
      mount();
      cy.get(aim()).contains('label', 'Card removable').find('input').check();
      cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').uncheck();
      cy.get(section('Import behaviour')).contains('button', 'Save').click();
      cy.wait('@put').its('request.body.general').should('deep.equal', { ...doc.general, auto_import: false });
      cy.get(section('Import behaviour')).find('output').should('have.text', 'Saved');
      // The unsaved tick is still there, and its section still has something to save.
      cy.get(aim()).contains('label', 'Card removable').find('input').should('be.checked');
      cy.get(section('Notifications')).contains('button', 'Save').should('be.enabled');
    });

    it('takes the stored events when a newer document arrives and the row holds no edit', () => {
      stored({ ...doc, general: { ...doc.general, inbox_events: ['card.detected'] } });
      cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
      mount();
      cy.get(aim()).contains('label', 'Job finished').find('input').should('be.checked');
      cy.get(section('Pipeline')).find('li[aria-label="NAS"]').contains('label', 'Name').find('input').type(' 2');
      cy.get(section('Pipeline')).contains('button', 'Save').click();
      cy.wait('@put');
      cy.get(aim()).contains('label', 'Card detected').find('input').should('be.checked');
      cy.get(aim()).contains('label', 'Job finished').find('input').should('not.be.checked');
      cy.get(section('Notifications')).contains('button', 'Save').should('be.disabled');
    });

    it('shows a refused value under the row, not repeated in the summary', () => {
      cy.intercept(PUT, {
        statusCode: 400,
        body: { error: 'validation', errors: [{ path: 'general.inbox_events.1', message: 'Invalid option' }] },
      }).as('put');
      mount();
      cy.get(aim()).contains('label', 'Card detected').find('input').check();
      cy.get(section('Notifications')).contains('button', 'Save').click();
      cy.wait('@put');
      cy.get(aim()).should('contain.text', 'Invalid option');
      cy.get(section('Notifications')).find('[role=alert]').should('contain.text', 'Not saved.').and('not.contain.text', 'Invalid option');
      cy.get(section('Notifications')).contains('button', 'Save').should('be.enabled');
    });
  });

  it("flags each notifier whose last delivery failed, from the worker's health", () => {
    const notifier = (id: string, name: string) => ({ id, type: 'ntfy', name, config: { topic: id } });
    const settings = AppSettingsSchema.parse({ ...doc, notifiers: [notifier('phone', 'Phone'), notifier('desk', 'Desk')] });
    cy.mount(
      <SettingsPage
        initial={{ ...initial, settings }}
        username="admin"
        envUser={false}
        tz="UTC"
        notifierHealth={{
          phone: { ok: false, error: 'ntfy: HTTP 401 Unauthorized', at: '2026-10-28T09:15:02.000Z' },
          desk: { ok: true, at: '2026-10-28T09:15:03.000Z' },
          gone: { ok: false, error: 'a removed instance', at: '2026-10-27T08:00:00.000Z' },
        }}
      />,
    );
    cy.get(section('Notifications'))
      .find('li[aria-label="Phone"]')
      .should('contain.text', 'last delivery failed')
      .and('contain.text', '2026-10-28 09:15 · ntfy: HTTP 401 Unauthorized');
    cy.get(section('Notifications')).find('li[aria-label="Desk"]').should('be.visible').and('not.contain.text', 'last delivery failed');
    cy.get(section('Notifications')).find('[data-tone=fail]').should('have.length', 1);
  });

  it('adds an Immich exporter and saves its key, then shows the stored mask; a test names the instance', () => {
    const immich: PluginDescription = {
      kind: 'exporter',
      typeId: 'immich',
      displayName: 'Immich',
      // The worker's ImmichConfigSchema, as `z.toJSONSchema(…, { io: 'input' })` emits it.
      schema: {
        type: 'object',
        properties: {
          url: { type: 'string', format: 'uri' },
          api_key: { type: 'string', minLength: 1, secret: true },
          album_template: { default: '', type: 'string' },
          concurrency: { default: 4, type: 'integer', minimum: 1, maximum: 16 },
          visibility: { default: 'timeline', type: 'string', enum: ['timeline', 'archive'] },
        },
        required: ['url', 'api_key'],
      },
      producesLocalCopy: false,
      supportsTest: true,
      builtin: true,
    };
    const withImmich = [...plugins, immich];
    // GET answers the stored document, its Immich key masked as the server masks it.
    let current = doc;
    cy.intercept(GET, (req) => req.reply({ body: { settings: current, plugins: withImmich, plugin_errors: [] } }));
    cy.intercept(PUT, (req) => {
      const sent = req.body as AppSettings;
      const masked = sent.exporters.map((e) => (e.type === 'immich' ? { ...e, config: { ...e.config, api_key: '••••wxyz' } } : e));
      current = { ...sent, exporters: masked };
      req.reply({ ok: true, reloaded: true });
    }).as('put');
    cy.intercept('POST', '/api/exporters/test', { body: { ok: true, message: 'Connected to Immich v1.135.3' } }).as('pluginTest');
    cy.mount(<SettingsPage initial={{ ...initial, plugins: withImmich }} username="admin" envUser={false} tz="UTC" />);
    cy.get(section('Pipeline')).find('select[aria-label="Exporter type"]').select('Immich');
    cy.get(section('Pipeline')).contains('button', 'Add exporter').click();
    const photos = `${section('Pipeline')} li[aria-label="Immich"]`;
    cy.get(photos).contains('label', 'Album template').find('input').should('have.value', '');
    cy.get(photos).contains('label', 'Concurrency').find('input').should('have.value', '4').and('have.attr', 'max', '16');
    cy.get(photos).contains('label', 'Visibility').find('select').should('have.value', 'timeline');
    cy.get(photos).contains('label', 'Url').find('input').type('http://immich.lan:2283');
    cy.get(photos).contains('label', 'Api key').find('input').type('secret-key-wxyz');
    cy.get(section('Pipeline')).contains('button', 'Save').click();
    cy.wait('@put').its('request.body.exporters.2.config').should('deep.equal', { url: 'http://immich.lan:2283', api_key: 'secret-key-wxyz' });
    // Saved: the key shows as the stored mask, which the help spells out, and nothing is left to save.
    cy.get(photos).contains('label', 'Api key').find('input').should('have.value', '••••wxyz');
    cy.get(photos).contains('label', 'Api key').parent().should('contain.text', 'Saved: ••••wxyz');
    cy.get(section('Pipeline')).contains('button', 'Save').should('be.disabled');
    // A test goes with the instance id, so the server restores the key behind the mask.
    cy.get(photos).contains('button', 'Test').click();
    cy.wait('@pluginTest')
      .its('request.body')
      .should((body: { id: string }) => {
        expect(body.id).to.match(/^immich-[0-9a-f]{6}$/);
        expect(body).to.deep.include({ type: 'immich', config: { url: 'http://immich.lan:2283', api_key: '••••wxyz' } });
      });
    // Emptied, the key stays the saved one: the next save sends its mask back.
    cy.get(photos).contains('label', 'Api key').find('input').focus();
    cy.get(photos).contains('label', 'Api key').find('input').should('have.value', '').type('x').clear().blur();
    cy.get(photos).contains('label', 'Url').find('input').clear().type('http://photos.lan');
    cy.get(section('Pipeline')).contains('button', 'Save').click();
    cy.wait('@put').its('request.body.exporters.2.config').should('deep.equal', { url: 'http://photos.lan', api_key: '••••wxyz' });
  });

  describe('tools', () => {
    const video = described('transformer', 'video', {});
    const withVideo: MaskedSettings = {
      ...initial,
      settings: AppSettingsSchema.parse({
        ...doc,
        transforms: [
          { id: 'vid', type: 'video', name: 'Proxy', config: {} },
          { id: 'vid2', type: 'video', name: 'Proxy off', enabled: false, config: {} },
        ],
      }),
      plugins: [...plugins, video],
    };
    const need = (kind: ToolView['neededBy'][number]['kind'], typeId: string, enabled = true): ToolView['neededBy'][number] => ({ kind, typeId, enabled });
    const tools: ToolView[] = [
      { name: 'ffmpeg', found: false, neededBy: [need('core', 'thumbnails'), need('transform', 'video')] },
      { name: 'ffprobe', found: true, path: '/usr/bin/ffprobe', neededBy: [need('transform', 'video')] },
      { name: 'lsblk', found: false, neededBy: [need('source', 'block')] },
      { name: 'immich', found: false, path: 'C:\\npm\\immich.cmd', problem: 'cmd-shim', neededBy: [need('exporter', 'immich-cli', false)] },
    ];
    const mountWithTools = (given: ToolView[] = tools, from: MaskedSettings = withVideo): void => {
      cy.mount(<SettingsPage initial={from} username="admin" envUser={false} tz="UTC" tools={given} />);
    };

    it('has a Tools section the strip’s link goes to, listing every tool as found or not installed', () => {
      mountWithTools();
      cy.get('section#tools h2').should('have.text', 'Tools');
      cy.get('section#tools li').should('have.length', 4);
      cy.get('section#tools li:contains("ffprobe")').should('contain.text', 'Found at /usr/bin/ffprobe');
      cy.get('section#tools li:contains("lsblk")').should('contain.text', 'Not installed — needed by Card reader');
      cy.get('section#tools li:contains("immich")')
        .should('contain.text', 'immich was found at C:\\npm\\immich.cmd, but it is a .cmd shim AIM cannot run')
        .and('contain.text', 'immich-cli (off)');
    });

    it('tells the reader the list is as the page loaded, so a tool installed since needs a reload to show', () => {
      mountWithTools();
      cy.get('section#tools').should('contain.text', 'AIM finds it within a minute').and('contain.text', 'reload the page to see it here');
    });

    it('names each feature that needs a tool by its display name, the core one included', () => {
      mountWithTools();
      cy.get('section#tools li:contains("ffmpeg")').should('contain.text', 'Not installed — needed by Thumbnails, video');
    });

    it('says the Immich CLI that ships with AIM is included with it and where, found, with no "Needs" line', () => {
      const entry = 'C:\\aim\\worker\\node_modules\\@immich\\cli\\bin\\immich';
      mountWithTools([{ name: 'immich', found: true, path: entry, bundled: true, neededBy: [need('exporter', 'immich-cli')] }]);
      cy.get('section#tools li:contains("immich")').should('contain.text', `Included with AIM at ${entry}`).and('not.contain.text', 'Found at').and('not.contain.text', 'Not installed');
      cy.get('section#tools li').should('have.length', 1);
    });

    it('reads "Checking…" while the worker has not made its first tools report, and no row says "Not installed"', () => {
      cy.mount(<SettingsPage initial={withVideo} username="admin" envUser={false} tz="UTC" tools={[]} toolsChecked={false} />);
      cy.get('section#tools').should('contain.text', 'Checking…').and('not.contain.text', 'Not installed').and('not.contain.text', 'has not reported');
      cy.get('section#tools li').should('not.exist');
    });

    it('says the check failed, with the message of the worker, when every report so far failed; no "Checking…" and no row', () => {
      cy.mount(<SettingsPage initial={withVideo} username="admin" envUser={false} tz="UTC" tools={[]} toolsChecked={false} toolsError="lookup failed" />);
      cy.get('section#tools').should('contain.text', 'The worker could not check the tools: lookup failed').and('not.contain.text', 'Checking…');
      cy.get('section#tools li').should('not.exist');
      cy.mount(<SettingsPage initial={withVideo} username="admin" envUser={false} tz="UTC" tools={[]} toolsChecked={false} toolsError="" />);
      cy.get('section#tools').should('contain.text', 'The worker could not check the tools.').and('not.contain.text', 'Checking…');
    });

    it('says a bundled tool that is missing from an installed app came with AIM, and to install AIM again', () => {
      mountWithTools([{ name: 'rclone', found: false, shipped: true, neededBy: [need('exporter', 'rclone')] }]);
      cy.get('section#tools li:contains("rclone")')
        .should('contain.text', 'Missing from this AIM install: it came with AIM, so install AIM again')
        .and('not.contain.text', 'Not installed');
    });

    it('says a tool the person left out at install was left out, in the Tools section and under the instance, and lists the type disabled in the Add picker', () => {
      mountWithTools([
        { name: 'ffmpeg', found: false, left_out: true, left_out_item: 'ffmpeg', neededBy: [need('core', 'thumbnails'), need('transform', 'video')] },
        { name: 'ffprobe', found: false, left_out: true, left_out_item: 'ffmpeg', neededBy: [need('transform', 'video')] },
      ]);
      cy.get('section#tools li:contains("ffprobe")')
        .should('contain.text', "Left out when AIM was installed — needed by video. To add it, run AIM's installer again and tick ffmpeg.")
        .and('not.contain.text', 'Not installed');
      cy.get('section#tools').should('contain.text', "A tool that was left out when AIM was installed comes back by running AIM's installer again; a copy of your own in the tools folder works too.");
      cy.get('section#tools li:contains("ffprobe") span').last().should('have.class', 'text-zinc-600');
      cy.get(section('Pipeline'))
        .find('li[aria-label="Proxy"]')
        .should('contain.text', "Needs ffmpeg, which was left out when AIM was installed. To add it, run AIM's installer again and tick it.")
        .and('not.contain.text', 'is not installed');
      cy.get(section('Pipeline')).find('select[aria-label="Transform type"] option:disabled').should('contain.text', 'left out when AIM was installed');
    });

    it('says the worker has not reported when it sent no tools', () => {
      mountWithTools([]);
      cy.get('section#tools').should('contain.text', 'The worker has not reported its tools yet.');
      cy.get('section#tools li').should('not.exist');
    });

    it('puts "Needs <tool>, which is not installed" on each source, transform and exporter header that needs one, switched on or off', () => {
      mountWithTools();
      cy.get(section('Sources')).find('li[aria-label="Card reader"]').should('contain.text', 'Needs lsblk, which is not installed');
      cy.get(section('Sources')).find('li[aria-label="Camera"]').should('not.contain.text', 'Needs');
      cy.get(section('Pipeline')).find('li[aria-label="Proxy"]').should('contain.text', 'Needs ffmpeg, which is not installed');
      cy.get(section('Pipeline')).find('li[aria-label="Proxy off"]').should('contain.text', 'Needs ffmpeg, which is not installed');
      cy.get(section('Pipeline')).find('li[aria-label="NAS"]').should('not.contain.text', 'Needs');
    });

    it('says what to install for a missing tool the worker has a text for (Linux), in the Tools section and on the header, as the worker wrote it', () => {
      const linux: ToolView[] = [
        { name: 'lsblk', found: false, install: 'sudo apt install util-linux', neededBy: [need('source', 'block')] },
        { name: 'ffmpeg', found: false, fetchable: true, install: 'sudo apt install ffmpeg', neededBy: [need('core', 'thumbnails'), need('transform', 'video')] },
        { name: 'ffprobe', found: true, path: '/usr/bin/ffprobe', neededBy: [need('transform', 'video')] },
      ];
      mountWithTools(linux);
      cy.get('section#tools li:contains("lsblk")').should('contain.text', 'Not installed — needed by Card reader. To install: sudo apt install util-linux');
      cy.get('section#tools li:contains("ffmpeg")').should('contain.text', 'Run corepack pnpm tools:fetch to get it. To install: sudo apt install ffmpeg');
      cy.get('section#tools li:contains("ffprobe")').should('not.contain.text', 'install');
      cy.get(section('Sources')).find('li[aria-label="Card reader"]').should('contain.text', 'Needs lsblk, which is not installed. To install: sudo apt install util-linux');
    });

    it('words a feature header that needs a project release (dnglab) and one that needs the whole Hugin family as one sentence each: "To install: <text>", the one command of the family once', () => {
      const hugin = 'sudo apt install hugin-tools enblend enfuse';
      const dnglab = 'the release .deb from https://github.com/dnglab/dnglab/releases';
      const linux: ToolView[] = [
        { name: 'dnglab', found: false, install: dnglab, neededBy: [need('transform', 'dng')] },
        ...['pto_gen', 'cpfind', 'hugin_executor'].map((name) => ({ name, found: false, install: hugin, neededBy: [need('transform', 'panorama')] })),
      ];
      const from: MaskedSettings = {
        ...withVideo,
        settings: AppSettingsSchema.parse({ ...doc, transforms: [{ id: 'dng1', type: 'dng', name: 'DNG', config: {} }, { id: 'pan1', type: 'panorama', name: 'Pano', config: {} }] }),
        plugins: [...plugins, described('transformer', 'dng', {}), described('transformer', 'panorama', {})],
      };
      mountWithTools(linux, from);
      cy.get(section('Pipeline')).find('li[aria-label="DNG"]').should('contain.text', `Needs dnglab, which is not installed. To install: ${dnglab}`);
      cy.get(section('Pipeline')).find('li[aria-label="Pano"]').should('contain.text', `Needs pto_gen, cpfind and hugin_executor, which are not installed. To install: ${hugin}`).and('not.contain.text', `${hugin}; `);
      cy.get('section#tools li:contains("dnglab")').should('contain.text', `To install: ${dnglab}`);
    });

    it('says "Not available on Windows" for a tool with no build there, in the Tools section and on the header, never "Needs"', () => {
      const windows: ToolView[] = [
        { name: 'lsblk', found: false, unavailable: true, neededBy: [need('source', 'block')] },
        { name: 'ffprobe', found: true, path: 'C:\\tools\\ffprobe.exe', neededBy: [need('transform', 'video')] },
      ];
      mountWithTools(windows);
      cy.get('section#tools li:contains("lsblk")').should('contain.text', 'Not available on Windows — needed by Card reader').and('not.contain.text', 'Not installed');
      cy.get(section('Sources')).find('li[aria-label="Card reader"]').should('contain.text', 'Not available on Windows').and('not.contain.text', 'Needs');
    });

    it('shows no "Needs" line when nothing is missing', () => {
      mountWithTools(tools.map((t) => ({ name: t.name, found: true, path: `/usr/bin/${t.name}`, neededBy: t.neededBy })));
      cy.get(section('Sources')).should('not.contain.text', 'Needs');
      cy.get(section('Pipeline')).should('not.contain.text', 'Needs');
    });

    it('words a save’s warning in the section saved, beside Saved, and not as an error', () => {
      const line = 'Proxy is on but needs ffmpeg and ffprobe, which are not installed.';
      cy.intercept(PUT, { body: { ok: true, reloaded: true, revision: 4, warnings: [line] } }).as('put');
      mountWithTools();
      cy.get(section('Pipeline')).find('li[aria-label="Proxy"]').contains('label', 'Name').find('input').type(' 2');
      cy.get(section('Pipeline')).contains('button', 'Save').click();
      cy.wait('@put');
      cy.get(section('Pipeline')).find('output').should('contain.text', 'Saved').and('contain.text', line);
      cy.get(section('Pipeline')).find('[role="alert"]').should('not.exist');
      cy.get(section('Pipeline')).contains('output', line).should('have.class', 'text-amber-700');
    });

    it('shows a save’s warning in the Sources and Pipeline sections only', () => {
      const line = 'Card reader is on but needs lsblk, which is not installed.';
      cy.intercept(PUT, { body: { ok: true, reloaded: true, revision: 4, warnings: [line] } }).as('put');
      mountWithTools();
      cy.get(section('Import behaviour')).contains('label', 'Auto-import').find('input').uncheck();
      cy.get(section('Import behaviour')).contains('button', 'Save').click();
      cy.wait('@put');
      cy.get(section('Import behaviour')).find('output').should('have.text', 'Saved');
      cy.contains(line).should('not.exist');
    });

    it('drops the warning with the next edit', () => {
      const line = 'Proxy is on but needs ffmpeg, which is not installed.';
      cy.intercept(PUT, { body: { ok: true, reloaded: true, revision: 4, warnings: [line] } }).as('put');
      mountWithTools();
      cy.get(section('Pipeline')).find('li[aria-label="Proxy"]').contains('label', 'Name').find('input').type(' 2');
      cy.get(section('Pipeline')).contains('button', 'Save').click();
      cy.wait('@put');
      cy.contains(line).should('be.visible');
      cy.get(section('Pipeline')).find('li[aria-label="Proxy 2"]').contains('label', 'Name').find('input').type('3');
      cy.contains(line).should('not.exist');
    });
  });

  it('gives a folder exporter the layout editor, and every `dir` property the root picker', () => {
    cy.intercept('POST', '/api/layout/preview', { body: { tree: { name: '/', children: [] }, paths: [] } });
    cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
    const withDirs: MaskedSettings = {
      ...initial,
      plugins: [
        described('exporter', 'folder', {
          preset: { default: 'year_date', type: 'string', enum: ['year_date', 'year_month', 'custom'] },
          folder_template: { default: '{YYYY}/{YYYY}-{MM}-{DD}', type: 'string' },
          root: { default: '/import', widget: 'dir', type: 'string' },
          create_root: { default: true, type: 'boolean' },
        }),
        described('notifier', 'ntfy', { spool: { widget: 'dir', type: 'string' } }),
      ],
    };
    cy.mount(<SettingsPage initial={withDirs} username="admin" envUser={false} tz="UTC" />);
    cy.get(section('Pipeline')).find('li[aria-label="NAS"]').within(() => {
      cy.contains('label', 'Root').find('input').should('have.value', '/mnt/nas');
      cy.contains('button', 'Browse').should('exist');
      cy.contains('label', 'Create root').should('exist');
      cy.contains('label', 'Preset').find('select').select('Year / Month');
    });
    cy.get(section('Pipeline')).contains('button', 'Save').click();
    cy.wait('@put')
      .its('request.body.exporters.0.config')
      .should('deep.equal', { root: '/mnt/nas', preset: 'year_month', folder_template: '{YYYY}/{MM}' });
    cy.get(section('Notifications')).contains('button', 'Add notifier').click();
    cy.get(section('Notifications')).find('li[aria-label="ntfy"]').contains('label', 'Spool').parent().contains('button', 'Browse').should('exist');
  });
});
