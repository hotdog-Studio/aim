import type { PluginDescription } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import type { MaskedSettings } from '../../server/settings.ts';
import { installBridge, removeBridge } from '../../../cypress/support/desktop-bridge.ts';
import { WindowProvider } from '../WindowContext.tsx';
import { SettingsPage } from './SettingsPage.tsx';

const NOTE = 'Your Pictures folder is inside OneDrive, so the default import folder is the AIM folder in your user folder instead.';

const described = (kind: PluginDescription['kind'], typeId: string, displayName: string, properties: Record<string, unknown>): PluginDescription => ({
  kind,
  typeId,
  displayName,
  schema: { type: 'object', properties },
  producesLocalCopy: typeId === 'folder',
  supportsTest: false,
  builtin: true,
});

/** The three plugins whose fields have pickers, as the worker describes them (`widget` and `extension` are in the JSON Schema). */
const plugins = [
  described('exporter', 'folder', 'Folder', {
    preset: { default: 'year_date', type: 'string', enum: ['year_date', 'custom'] },
    folder_template: { default: '{YYYY}/{YYYY}-{MM}-{DD}', type: 'string' },
    root: { default: String.raw`C:\Users\me\AIM`, widget: 'dir', type: 'string' },
  }),
  described('exporter', 'restic', 'restic', {
    repository: { type: 'string', widget: 'dir', title: 'Repository' },
    password: { type: 'string', secret: true, title: 'Password' },
  }),
  described('transformer', 'video', 'Video', {
    lut: { type: 'string', widget: 'file', extension: '.cube', title: 'LUT (.cube)' },
  }),
];

const doc = AppSettingsSchema.parse({
  transforms: [{ id: 'vid', type: 'video', name: 'Proxy', config: {} }],
  exporters: [
    { id: 'nas', type: 'folder', name: 'NAS', order: 0, config: { root: String.raw`E:\Archive` } },
    { id: 'bk', type: 'restic', name: 'Backup', order: 1, config: { repository: 'rest:https://host:8000/repo', password: '••••word' } },
  ],
});
const REVISION = 3;
const initial: MaskedSettings = { settings: doc, plugins, plugin_errors: [], revision: REVISION };

const PUT = { method: 'PUT', pathname: '/api/settings' };

function mount(): void {
  cy.intercept({ method: 'GET', pathname: '/api/settings' }, { body: initial }).as('get');
  cy.intercept('POST', '/api/layout/preview', { body: { tree: { name: '/', children: [] }, paths: [] } });
  cy.mount(<SettingsPage initial={initial} username="admin" envUser={false} tz="UTC" />);
}

const pipeline = 'section:has(h2:contains("Pipeline"))';
const instance = (name: string): string => `${pipeline} li[aria-label="${name}"]`;

describe('<SettingsPage> pickers in the desktop app (design 6.5)', () => {
  beforeEach(removeBridge);
  afterEach(removeBridge);

  it('gives the LUT field Choose…, and saves the file the user chose', () => {
    installBridge({ file: String.raw`D:\Luts\slog3.cube`, folder: null });
    cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
    mount();
    cy.get(instance('Proxy')).contains('label', 'LUT (.cube)').parent().contains('button', 'Choose…').click();
    cy.get('@pickFile').should('have.been.calledOnceWithExactly', { kind: 'lut' });
    cy.get(instance('Proxy')).contains('label', 'LUT (.cube)').find('input').should('have.value', String.raw`D:\Luts\slog3.cube`);
    cy.get(pipeline).contains('button', 'Save').click();
    cy.wait('@put').its('request.body.transforms.0.config').should('deep.equal', { lut: String.raw`D:\Luts\slog3.cube` });
  });

  it('leaves the section as it was on a cancel: nothing to save', () => {
    installBridge({ file: null, folder: null });
    mount();
    cy.get(instance('Proxy')).contains('label', 'LUT (.cube)').parent().contains('button', 'Choose…').click();
    cy.get('@pickFile').should('have.been.calledOnce');
    cy.get(pipeline).contains('button', 'Save').should('be.disabled');
  });

  it('gives restic\'s repository Choose…, and saves a typed URL exactly as typed', () => {
    installBridge({ folder: null });
    cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
    mount();
    cy.get(instance('Backup')).contains('label', 'Repository').parent().contains('button', 'Choose…').should('be.visible');
    cy.get(instance('Backup')).contains('label', 'Repository').find('input').clear().type('s3:s3.amazonaws.com/bucket/restic');
    cy.get(pipeline).contains('button', 'Save').click();
    cy.wait('@put').its('request.body.exporters.1.config').should('deep.equal', { repository: 's3:s3.amazonaws.com/bucket/restic', password: '••••word' });
    cy.get('@pickFolder').should('not.have.been.called');
  });

  it('shows the OneDrive note under the Folder destination\'s root and under no other field', () => {
    installBridge({ note: NOTE });
    mount();
    cy.get(instance('NAS')).should('contain.text', NOTE);
    cy.get(instance('Backup')).should('not.contain.text', NOTE);
    cy.get(instance('Proxy')).should('not.contain.text', NOTE);
    cy.get(`p:contains("${NOTE}")`).should('have.length', 1);
  });

  it('shows no note when the shell gave none', () => {
    installBridge({ note: null });
    mount();
    cy.get(instance('NAS')).contains('label', 'Root').should('be.visible');
    cy.contains('OneDrive').should('not.exist');
  });
});

describe('<SettingsPage> pickers in a browser', () => {
  beforeEach(removeBridge);

  it('keeps the LUT a plain text input, and the folder fields the web\'s own picker; there is no Choose… and no note', () => {
    mount();
    cy.get(instance('Proxy')).contains('label', 'LUT (.cube)').find('input').should('have.value', '').and('not.have.class', 'font-mono');
    cy.get(instance('Proxy')).contains('button', 'Choose…').should('not.exist');
    cy.get(instance('NAS')).contains('label', 'Root').parent().contains('button', 'Browse').should('be.visible');
    cy.contains('button', 'Choose…').should('not.exist');
    cy.contains('OneDrive').should('not.exist');
  });

  it('saves a typed LUT path as typed', () => {
    cy.intercept(PUT, { body: { ok: true, reloaded: true } }).as('put');
    mount();
    cy.get(instance('Proxy')).contains('label', 'LUT (.cube)').find('input').type('/luts/film.cube');
    cy.get(pipeline).contains('button', 'Save').click();
    cy.wait('@put').its('request.body.transforms.0.config').should('deep.equal', { lut: '/luts/film.cube' });
  });
});

describe('<SettingsPage> other devices in the desktop app (design 6.7)', () => {
  beforeEach(removeBridge);
  afterEach(removeBridge);

  it("shows the Desktop app pane first, with the Other devices section inside it, and the Account section, which has the anchor the section's link points at, further down", () => {
    installBridge();
    cy.intercept({ method: 'GET', pathname: '/api/settings' }, { body: initial });
    cy.mount(
      <WindowProvider browserUsername={null}>
        <SettingsPage initial={initial} username="admin" envUser={false} tz="UTC" />
      </WindowProvider>,
    );
    cy.get('#account').find('h2').should('contain.text', 'Account and storage');
    cy.get('section#desktop-app').should('be.visible');
    cy.get('section#desktop-app section#other-devices').should('be.visible');
    cy.get('section#desktop-app').prev().find('h1').should('contain.text', 'Settings');
    cy.get('section#desktop-app').next().find('h2').should('contain.text', 'Import behaviour');
    cy.contains('a', 'Go to Account and storage').should('have.attr', 'href', '#account');
  });

  it('shows no Other devices section in a browser', () => {
    cy.intercept({ method: 'GET', pathname: '/api/settings' }, { body: initial });
    cy.mount(<SettingsPage initial={initial} username="admin" envUser={false} tz="UTC" />);
    cy.contains('h2', 'Account and storage').should('be.visible');
    cy.contains('Other devices').should('not.exist');
    cy.get('section#other-devices').should('not.exist');
    cy.get('section#desktop-app').should('not.exist');
    cy.contains('Desktop app').should('not.exist');
    cy.contains('Start when I sign in').should('not.exist');
  });
});
