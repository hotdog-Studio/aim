import { useState } from 'react';
import { installBridge, removeBridge } from '../../../cypress/support/desktop-bridge.ts';
import { layoutSchemaSplit } from '../../lib/layout-editor.ts';
import { LayoutEditor } from './LayoutEditor.tsx';

type Config = Record<string, unknown>;

/** What the shell says under a Folder destination's root when Pictures is inside OneDrive (D119). */
const NOTE = 'Your Pictures folder is inside OneDrive, so the default import folder is the AIM folder in your user folder instead.';

/** The folder exporter's schema, with its three roots. */
const folderSchema = {
  type: 'object',
  properties: {
    preset: { default: 'year_date', type: 'string', enum: ['flat', 'year_date', 'custom'] },
    folder_template: { default: '{YYYY}/{YYYY}-{MM}-{DD}', type: 'string' },
    filename_template: { default: '{filename}', type: 'string' },
    root: { default: String.raw`C:\Users\me\AIM`, widget: 'dir', type: 'string' },
    videos_root: { widget: 'dir', type: 'string' },
    audio_root: { widget: 'dir', type: 'string' },
  },
};

function Harness({ initial, onChange }: Readonly<{ initial: Config; onChange(v: Config): void }>) {
  const [value, setValue] = useState(initial);
  return (
    <LayoutEditor
      value={value}
      errors={[]}
      pathPrefix="exporters.0.config"
      fields={layoutSchemaSplit(folderSchema)?.fields ?? {}}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

function mount(initial: Config = {}): void {
  cy.intercept('POST', '/api/layout/preview', { body: { tree: { name: '/', children: [] }, paths: [] } });
  cy.mount(<Harness initial={initial} onChange={cy.stub().as('change')} />);
}

describe('<LayoutEditor> roots in the desktop app (design 6.5, D119)', () => {
  beforeEach(removeBridge);
  afterEach(removeBridge);

  it('shows the note under the Root field when the shell gave one, and under no other field', () => {
    installBridge({ note: NOTE });
    mount();
    cy.contains('label', 'Root').parent().parent().should('contain.text', NOTE);
    cy.get('p:contains("OneDrive")').should('have.length', 1);
    cy.contains('label', 'Videos root').parent().parent().should('not.contain.text', 'OneDrive');
    cy.contains('label', 'Audio root').parent().parent().should('not.contain.text', 'OneDrive');
  });

  it('describes the Root input by the note', () => {
    installBridge({ note: NOTE });
    mount();
    cy.contains('label', 'Root').find('input').invoke('attr', 'aria-describedby').then((ids) => {
      cy.get(`[id="${ids}"]`).should('have.text', NOTE);
    });
  });

  it('shows no note when the shell gave none', () => {
    installBridge({ note: null });
    mount();
    cy.contains('label', 'Root').should('be.visible');
    cy.contains('OneDrive').should('not.exist');
  });

  it('gives each root Choose… and opens the folder dialog at its value; what the user chose is the root', () => {
    installBridge({ note: NOTE, folder: String.raw`D:\Photos` });
    mount({ root: String.raw`E:\Archive` });
    cy.get('button:contains("Choose…")').should('have.length', 3);
    cy.contains('button', 'Browse').should('not.exist');
    cy.contains('label', 'Root').parent().contains('button', 'Choose…').click();
    cy.get('@pickFolder').should('have.been.calledOnceWithExactly', { defaultPath: String.raw`E:\Archive` });
    cy.get('@change').its('lastCall.args.0').should('deep.contain', { root: String.raw`D:\Photos` });
  });
});

describe('<LayoutEditor> roots in a browser', () => {
  beforeEach(removeBridge);

  it('shows no note and the web\'s own Browse', () => {
    mount();
    cy.contains('label', 'Root').should('be.visible');
    cy.contains('OneDrive').should('not.exist');
    cy.get('button:contains("Browse")').should('have.length', 3);
    cy.contains('button', 'Choose…').should('not.exist');
  });
});
