import { useState } from 'react';
import { installBridge, removeBridge } from '../../../cypress/support/desktop-bridge.ts';
import { FILE_DIALOG_FAILED, FilePicker } from './FilePicker.tsx';
import { SchemaForm } from './SchemaForm.tsx';

type Config = Record<string, unknown>;

const PREFIX = 'transforms.0.config';

/** The video transform's LUT field as the worker describes it. */
const lut = {
  type: 'string',
  widget: 'file',
  extension: '.cube',
  title: 'LUT (.cube)',
  description: 'A .cube file under AIM_ALLOWED_ROOTS, applied before scaling',
};
const schema = { type: 'object', properties: { lut } };

/** The file picker as SchemaForm renders a registered `file` widget, controlled as an instance form holds it. */
function Harness({ initial, onChange, form = schema, errors = [] }: Readonly<{ initial: Config; onChange(v: Config): void; form?: Config; errors?: Array<{ path: string; message: string }> }>) {
  const [value, setValue] = useState(initial);
  return (
    <SchemaForm
      schema={form}
      value={value}
      errors={errors}
      pathPrefix={PREFIX}
      widgets={{ file: FilePicker }}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

function mount(initial: Config = {}, more: { form?: Config; errors?: Array<{ path: string; message: string }> } = {}): void {
  cy.mount(<Harness initial={initial} onChange={cy.stub().as('change')} {...more} />);
}

const input = () => cy.contains('label', 'LUT (.cube)').find('input');

describe('<FilePicker> in the desktop app (design 6.5)', () => {
  beforeEach(removeBridge);
  afterEach(removeBridge);

  it('shows the typed value, the help and Choose…', () => {
    installBridge();
    mount({ lut: String.raw`D:\Luts\film.cube` });
    input().should('have.value', String.raw`D:\Luts\film.cube`).and('have.class', 'font-mono');
    cy.contains('A .cube file under AIM_ALLOWED_ROOTS').should('be.visible');
    cy.contains('button', 'Choose…').should('be.visible');
  });

  it('asks the file dialog for LUT files, never for a filter of its own, at the field\'s value, and sets the file the user chose', () => {
    installBridge({ file: String.raw`D:\Luts\slog3.cube` });
    mount({ lut: String.raw`D:\Luts\film.cube` });
    cy.contains('button', 'Choose…').click();
    cy.get('@pickFile').should('have.been.calledOnceWithExactly', { kind: 'lut', defaultPath: String.raw`D:\Luts\film.cube` });
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { lut: String.raw`D:\Luts\slog3.cube` });
    input().should('have.value', String.raw`D:\Luts\slog3.cube`);
    cy.get('@pickFolder').should('not.have.been.called');
  });

  it('names no starting folder while the field is empty', () => {
    installBridge({ file: '/luts/film.cube' });
    mount();
    cy.contains('button', 'Choose…').click();
    cy.get('@pickFile').should('have.been.calledOnceWithExactly', { kind: 'lut' });
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { lut: '/luts/film.cube' });
  });

  it('changes nothing on a cancel: no change is reported and the value stays', () => {
    installBridge({ file: null });
    mount({ lut: '/luts/film.cube' });
    cy.contains('button', 'Choose…').click();
    cy.get('@pickFile').should('have.been.calledOnce');
    cy.get('@change').should('not.have.been.called');
    input().should('have.value', '/luts/film.cube');
  });

  it('takes a typed path, and an emptied field removes the key', () => {
    installBridge();
    mount();
    input().type('/luts/typed.cube');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { lut: '/luts/typed.cube' });
    input().clear();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', {});
    cy.get('@pickFile').should('not.have.been.called');
  });

  it('says so, under the field, when the dialog could not be opened, and leaves the value as it was', () => {
    installBridge({ fail: true });
    mount({ lut: '/luts/film.cube' });
    cy.contains('button', 'Choose…').click();
    cy.get('[role=alert]').should('have.text', FILE_DIALOG_FAILED);
    cy.get('@change').should('not.have.been.called');
    input().should('have.value', '/luts/film.cube');
  });

  it('shows the field\'s error under it, and the field says it is invalid', () => {
    installBridge();
    mount({ lut: '/luts/film.3dl' }, { errors: [{ path: `${PREFIX}.lut`, message: 'Must be a .cube file' }] });
    cy.contains('Must be a .cube file').should('be.visible');
    input().should('have.attr', 'aria-invalid', 'true');
  });

  it('is a text input, with no Choose…, for an extension the shell has no dialog for', () => {
    installBridge({ file: '/x.jpg' });
    mount({}, { form: { type: 'object', properties: { lut: { ...lut, extension: '.jpg' } } } });
    input().should('be.visible');
    cy.contains('button', 'Choose…').should('not.exist');
    input().type('/pictures/a.jpg');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { lut: '/pictures/a.jpg' });
    cy.get('@pickFile').should('not.have.been.called');
  });
});

describe('<FilePicker> in a browser', () => {
  beforeEach(removeBridge);

  it('is a plain text input: the path is typed, and there is no Choose…', () => {
    mount({ lut: '/luts/film.cube' });
    input().should('have.value', '/luts/film.cube');
    cy.contains('button', 'Choose…').should('not.exist');
    input().clear().type('/luts/other.cube');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { lut: '/luts/other.cube' });
    input().clear();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', {});
  });
});
