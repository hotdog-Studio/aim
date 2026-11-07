import { useState } from 'react';
import type { PluginDescription, PluginLoadError } from '@aim/core/plugins';
import type { SourceInstance } from '@aim/core/settings';
import type { FieldError } from '../../lib/api.ts';
import { SourceList } from './SourceList.tsx';

const NONE = { mounts: false, camera: false, cameraFolders: false, removable: false };
const source = (typeId: string, displayName: string, properties: Record<string, unknown>): PluginDescription => ({
  kind: 'source',
  typeId,
  displayName,
  schema: { type: 'object', properties },
  producesLocalCopy: false,
  supportsTest: false,
  builtin: typeId !== 'dir-source',
  capabilities: NONE,
});
const block = source('block', 'Card reader', {});
const drop = source('drop', 'Drop folder', { dir: { type: 'string', title: 'Folder' } });
const dirSource = source('dir-source', 'Folder of cards', { dir: { type: 'string', title: 'Cards folder' } });
const plugins = [block, drop, dirSource];

const reader: SourceInstance = { id: 'block', type: 'block', name: 'Card reader', enabled: true, config: {} };
const studio: SourceInstance = { id: 'studio', type: 'drop', name: 'Studio NAS', enabled: true, config: { dir: '/drop/studio' } };
const gone: SourceInstance = { id: 'old', type: 'gone', name: 'Old', enabled: false, config: { token: '••••9876' } };

function Harness({
  initial,
  errors,
  pluginErrors,
  onChange,
}: Readonly<{ initial: SourceInstance[]; errors: FieldError[]; pluginErrors: PluginLoadError[]; onChange(v: SourceInstance[]): void }>) {
  const [sources, setSources] = useState(initial);
  return (
    <SourceList
      sources={sources}
      plugins={plugins}
      pluginErrors={pluginErrors}
      errors={errors}
      onChange={(next) => {
        setSources(next);
        onChange(next);
      }}
    />
  );
}

function mount(initial: SourceInstance[] = [reader, studio], more: { errors?: FieldError[]; pluginErrors?: PluginLoadError[] } = {}): void {
  cy.mount(<Harness initial={initial} errors={more.errors ?? []} pluginErrors={more.pluginErrors ?? []} onChange={cy.stub().as('change')} />);
}

// Selectors and paths rather than chains, so every assertion starts at `cy` (Sonar S2699 reads only those).
/** `its()` path into the list the last onChange carried. */
const last = (path: string): string => `lastCall.args.0.${path}`;
const row = (name: string): string => `li[aria-label="${name}"]`;

describe('<SourceList>', () => {
  it('lists each instance by its name, with its type, and the fields of its type', () => {
    mount();
    cy.get('li[aria-label]').then((rows) => [...rows].map((r) => r.getAttribute('aria-label'))).should('deep.equal', ['Card reader', 'Studio NAS']);
    cy.get(row('Studio NAS')).should('contain.text', 'Drop folder');
    cy.get(row('Studio NAS')).contains('label', 'Folder').find('input').should('have.value', '/drop/studio');
  });

  it('lists the built-in and the drop-in types in the add picker', () => {
    mount();
    cy.get('select[aria-label="Source type"] option').then((o) => [...o].map((e) => e.textContent)).should('deep.equal', ['Card reader', 'Drop folder', 'Folder of cards']);
  });

  it('adds an enabled instance of the chosen type, named after it, last, with an empty config and no order', () => {
    mount([reader]);
    cy.get('select[aria-label="Source type"]').select('Folder of cards');
    cy.contains('button', 'Add source').click();
    cy.get('@change').its(last('length')).should('equal', 2);
    cy.get('@change').its(last('1')).should('deep.include', { type: 'dir-source', name: 'Folder of cards', enabled: true, config: {} });
    cy.get('@change').its(last('1')).should('not.have.property', 'order');
    cy.get(row('Folder of cards')).should('be.visible');
  });

  it('edits the name, the enable toggle and a config field of one instance, leaving the others', () => {
    mount();
    cy.get(row('Studio NAS')).contains('label', 'Name').find('input').clear().type('Office');
    cy.get('@change').its(last('1.name')).should('equal', 'Office');
    cy.get(row('Office')).contains('label', 'Enabled').find('input').uncheck();
    cy.get('@change').its(last('1.enabled')).should('equal', false);
    cy.get(row('Office')).contains('label', 'Folder').find('input').clear().type('/drop/office');
    cy.get('@change').its(last('1.config.dir')).should('equal', '/drop/office');
    cy.get('@change').its(last('0')).should('deep.equal', reader);
  });

  it('removes an instance after a confirmation', () => {
    mount();
    cy.get(row('Studio NAS')).contains('button', 'Remove').click();
    cy.contains('button', 'Yes, remove').click();
    cy.get('@change').its(last('length')).should('equal', 1);
    cy.get(row('Studio NAS')).should('not.exist');
  });

  it('shows an instance whose type is not installed read-only, with the unknown-type badge', () => {
    mount([reader, gone]);
    cy.get(row('Old')).should('contain.text', 'Unknown source type "gone"').and('contain.text', '••••9876');
  });

  it('shows the field errors of an instance under its fields', () => {
    mount([studio], { errors: [{ path: 'sources.0.config.dir', message: 'Inside the drop folder' }] });
    cy.get(row('Studio NAS')).should('contain.text', 'Inside the drop folder');
    cy.get(row('Studio NAS')).contains('label', 'Folder').find('input').should('have.attr', 'aria-invalid', 'true');
  });

  it('warns that nothing is detected while no instance is enabled, and not before', () => {
    mount([{ ...reader, enabled: false }]);
    cy.contains('No source is enabled: AIM will detect nothing.').should('be.visible');
    cy.get(row('Card reader')).contains('label', 'Enabled').find('input').check();
    cy.contains('No source is enabled').should('not.exist');
  });

  it('warns when the list is empty, and says there is nothing yet', () => {
    mount([]);
    cy.contains('No sources yet.').should('be.visible');
    cy.contains('No source is enabled: AIM will detect nothing.').should('be.visible');
  });

  it('says a source switched off or removed stops the import running from it', () => {
    mount();
    cy.contains('An import running from a source that is switched off or removed fails.').should('be.visible');
  });

  it('lists the plugin files that failed to load, at the top', () => {
    mount([reader], { pluginErrors: [{ file: '/config/plugins/broken.mjs', error: 'Unexpected token' }] });
    cy.contains('Plugins that failed to load').should('be.visible');
    cy.contains('/config/plugins/broken.mjs').should('have.class', 'font-mono').parent().should('contain.text', 'Unexpected token');
  });

  it('shows no load-error box while every plugin loaded', () => {
    mount();
    cy.contains('Plugins that failed to load').should('not.exist');
  });

  for (const scheme of ['light', 'dark'] as const) {
    it(`passes axe with an instance in error, a disabled list's warning and a load error, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      mount([{ ...studio, enabled: false }, gone], {
        errors: [{ path: 'sources.0.config.dir', message: 'Inside the drop folder' }],
        pluginErrors: [{ file: '/config/plugins/broken.mjs', error: 'Unexpected token' }],
      });
      cy.contains('No source is enabled').should('be.visible');
      cy.get(row('Old')).should('be.visible');
      cy.checkA11y();
    });
  }

  it('says so when no source type is installed', () => {
    cy.mount(<SourceList sources={[]} plugins={[]} errors={[]} onChange={cy.stub()} />);
    cy.contains('No source types are installed.').should('be.visible');
  });
});
