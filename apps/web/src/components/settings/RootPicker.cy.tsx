import { useState } from 'react';
import { installBridge, installHeldBridge, removeBridge } from '../../../cypress/support/desktop-bridge.ts';
import { FOLDER_DIALOG_FAILED, RootPicker } from './RootPicker.tsx';
import { SchemaForm } from './SchemaForm.tsx';

type Config = Record<string, unknown>;

const PREFIX = 'exporters.0.config';
const DIRS = { method: 'GET', pathname: '/api/fs/dirs' };

const schema = {
  type: 'object',
  properties: {
    root: { default: '/import', widget: 'dir', type: 'string', description: 'Where the files go' },
    videos_root: { widget: 'dir', type: 'string' },
  },
};

/** The root picker as SchemaForm renders a registered `dir` widget, controlled as an instance form holds it. */
function Harness({ initial, onChange, form = schema }: Readonly<{ initial: Config; onChange(v: Config): void; form?: Config }>) {
  const [value, setValue] = useState(initial);
  return (
    <SchemaForm
      schema={form}
      value={value}
      errors={[{ path: `${PREFIX}.videos_root`, message: 'Not a folder' }]}
      pathPrefix={PREFIX}
      widgets={{ dir: RootPicker }}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

function mount(initial: Config = {}): void {
  cy.mount(<Harness initial={initial} onChange={cy.stub().as('change')} />);
}

const input = (label: string) => cy.contains('label', label).find('input');
const choose = (label: string) => cy.contains('label', label).parent().contains('button', 'Choose…');

/** Spies on the page's own fetch, so a request the picker never makes is provably absent. */
function spyFetch(): void {
  cy.window().then((win) => {
    cy.spy(win, 'fetch').as('fetch');
  });
}

describe('<RootPicker> in the desktop app (design 6.5)', () => {
  beforeEach(removeBridge);
  afterEach(removeBridge);

  it('shows Choose… beside the typed value, and not the web\'s own folder list', () => {
    installBridge();
    mount();
    input('Root').should('have.value', '/import').and('have.class', 'font-mono');
    cy.contains('Where the files go').should('be.visible');
    cy.get('button:contains("Choose…")').should('have.length', 2);
    cy.contains('button', 'Browse').should('not.exist');
    cy.get('[data-dirs]').should('not.exist');
  });

  it('opens the system\'s folder dialog at the field\'s value and sets what the user chose, as a typed value is set', () => {
    installBridge({ folder: String.raw`D:\Photos\Trip` });
    mount({ root: String.raw`D:\Photos` });
    spyFetch();
    choose('Root').click();
    cy.get('@pickFolder').should('have.been.calledOnceWithExactly', { defaultPath: String.raw`D:\Photos` });
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { root: String.raw`D:\Photos\Trip` });
    input('Root').should('have.value', String.raw`D:\Photos\Trip`);
    cy.get('@fetch').should('not.have.been.called'); // no folder listing is asked of the worker
  });

  it('opens at the default while no value is stored, and at no folder at all while there is neither', () => {
    installBridge({ folder: '/picked' });
    mount();
    choose('Root').click();
    cy.get('@pickFolder').should('have.been.calledOnceWithExactly', { defaultPath: '/import' });
    choose('Videos root').click();
    cy.get('@pickFolder').its('secondCall.args.0').should('deep.equal', {});
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { root: '/picked', videos_root: '/picked' });
  });

  it('changes nothing on a cancel: no change is reported, so the form is not made dirty, and the value stays', () => {
    installBridge({ folder: null });
    mount({ root: '/mnt/photos' });
    choose('Root').click();
    cy.get('@pickFolder').should('have.been.calledOnce');
    cy.get('@change').should('not.have.been.called');
    input('Root').should('have.value', '/mnt/photos');
    choose('Root').should('be.enabled');
  });

  it('keeps taking a typed value, which an empty field turns back into the default', () => {
    installBridge();
    mount();
    input('Root').clear().type('/mnt/photos');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { root: '/mnt/photos' });
    input('Root').clear();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', {});
    cy.get('@pickFolder').should('not.have.been.called');
  });

  it('says so, under the field, when the dialog could not be opened, and leaves the value as it was', () => {
    installBridge({ fail: true });
    mount({ root: '/mnt/photos' });
    choose('Root').click();
    cy.get('[role=alert]').should('have.text', FOLDER_DIALOG_FAILED);
    cy.get('@change').should('not.have.been.called');
    input('Root').should('have.value', '/mnt/photos');
    choose('Root').should('be.enabled');
  });

  it('shows an error of the field under it, and the field says it is invalid', () => {
    installBridge();
    mount();
    input('Videos root').should('have.attr', 'aria-invalid', 'true');
    cy.contains('Not a folder').should('be.visible');
  });

  it('holds Choose… while a dialog is open, and takes the answer when it closes', () => {
    const held = installHeldBridge();
    mount({ root: '/mnt/photos' });
    choose('Root').click();
    choose('Root').should('be.disabled');
    cy.then(() => held.close('/mnt/other'));
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { root: '/mnt/other' });
    choose('Root').should('be.enabled');
  });

  it('takes a typed restic repository URL of each shape as it was typed, and asks the dialog and the worker for nothing', () => {
    installBridge();
    cy.intercept(DIRS, cy.spy().as('dirs'));
    const form = { type: 'object', properties: { repository: { type: 'string', widget: 'dir', title: 'Repository' } } };
    const urls = ['s3:s3.amazonaws.com/bucket/restic', 'b2:bucket:path/in/it', 'rest:https://host:8000/repo', 'rclone:remote:path/in/it', '/mnt/backup repo'];
    cy.mount(<Harness initial={{}} form={form} onChange={cy.stub().as('change')} />);
    for (const url of urls) {
      // None of these has a `{`, which `type` takes as the start of a key name.
      input('Repository').clear().type(url);
      input('Repository').should('have.value', url);
      cy.get('@change').its('lastCall.args.0').should('deep.equal', { repository: url });
    }
    cy.contains('button', 'Choose…').should('exist');
    cy.get('@pickFolder').should('not.have.been.called');
    cy.get('@dirs').should('not.have.been.called');
  });
});

describe('<RootPicker> in a browser', () => {
  beforeEach(removeBridge);

  it('is the web\'s own picker: Browse and the folder list, and no Choose…', () => {
    cy.intercept(DIRS, {
      body: { path: '/import', dirs: [{ name: 'photos', path: '/import/photos' }], free_bytes: 412_000_000_000, is_mountpoint: true, roots: ['/import'], platform: 'linux' },
    }).as('dirs');
    mount();
    cy.contains('button', 'Choose…').should('not.exist');
    cy.contains('label', 'Root').parent().contains('button', 'Browse').click();
    cy.wait('@dirs');
    cy.contains('[data-dirs] button', 'photos').click();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { root: '/import/photos' });
  });

  it('is not made a desktop picker by something on window that is not the bridge', () => {
    cy.window().then((win) => {
      (win as unknown as { aimDesktop: unknown }).aimDesktop = { pickFolder: 'yes' };
    });
    mount();
    cy.contains('button', 'Choose…').should('not.exist');
    cy.get('button:contains("Browse")').should('have.length', 2);
  });
});
