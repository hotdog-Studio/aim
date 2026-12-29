import { useState } from 'react';
import type { TestOption } from '@aim/core/plugins';
import type { FieldError } from '@aim/core/util';
import { SchemaForm } from './SchemaForm.tsx';
import type { Widgets } from './SchemaForm.tsx';

type Config = Record<string, unknown>;

/** The schema as the worker emits it (`z.toJSONSchema(config, { io: 'input' })`). */
const immich = {
  type: 'object',
  properties: {
    url: { type: 'string', description: 'Where Immich answers' },
    api_key: { type: 'string', secret: true },
    concurrency: { default: 4, type: 'integer', minimum: 1, maximum: 16 },
    visibility: { default: 'timeline', type: 'string', enum: ['timeline', 'archive'] },
  },
  required: ['url', 'api_key'],
};

const rclone = { type: 'object', properties: { remote: { type: 'string', options: 'rclone/remotes' } } };

/** A media-server config in little: `library` is picked from the list a Test fetched. */
const server = {
  type: 'object',
  properties: {
    url: { type: 'string' },
    library: { type: 'string', options: 'test:libraries', title: 'Library', description: 'Press Test to load the list' },
  },
};
const LIBRARIES: Record<string, TestOption[]> = {
  libraries: [
    { value: 'a1b2', label: 'Home videos' },
    { value: 'c3d4', label: 'Photos' },
  ],
};

const folder = {
  type: 'object',
  properties: {
    root: { default: '/import', widget: 'dir', type: 'string' },
    folder_template: { default: '{YYYY}/{YYYY}-{MM}-{DD}', type: 'string' },
    raw_subfolder: { default: '', type: 'string' },
    verify: { default: true, type: 'boolean' },
    tags: { default: [], type: 'array', items: { type: 'string' } },
    auth: {
      type: 'object',
      properties: { user: { type: 'string' }, password: { type: 'string', secret: true } },
      required: ['user', 'password'],
    },
    headers: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: { type: 'string' } },
  },
};

/** SchemaForm is controlled: this holds its value, as the instance form does, and reports each change. */
function Harness({
  schema,
  initial,
  errors = [],
  widgets,
  testOptions,
  onChange,
}: Readonly<{
  schema: Config;
  initial: Config;
  errors?: FieldError[];
  widgets?: Widgets;
  testOptions?: Record<string, TestOption[]>;
  onChange(v: Config): void;
}>) {
  const [value, setValue] = useState(initial);
  return (
    <SchemaForm
      schema={schema}
      value={value}
      errors={errors}
      pathPrefix="exporters.0.config"
      widgets={widgets}
      testOptions={testOptions}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

/** The Immich form held like the Harness, plus a "Read back" button that puts `readBack` in, as a save's re-read does. */
function ReadBackHarness({ initial, readBack, onChange }: Readonly<{ initial: Config; readBack: Config; onChange(v: Config): void }>) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <SchemaForm
        schema={immich}
        value={value}
        errors={[]}
        pathPrefix="exporters.0.config"
        onChange={(next) => {
          setValue(next);
          onChange(next);
        }}
      />
      <button type="button" onClick={() => setValue(readBack)}>
        Read back
      </button>
    </>
  );
}

function mount(
  schema: Config,
  initial: Config,
  more: { errors?: FieldError[]; widgets?: Widgets; testOptions?: Record<string, TestOption[]> } = {},
): void {
  cy.mount(<Harness schema={schema} initial={initial} onChange={cy.stub().as('change')} {...more} />);
}


describe('<SchemaForm>', () => {
  it('shows a field the settings file leaves out (omit_from_file) as a plain input, not a password one, holding its value, and saves it as typed', () => {
    const hook = { type: 'object', properties: { url: { type: 'string', omit_from_file: true }, token: { type: 'string', secret: true } } };
    mount(hook, { url: 'https://hook.lan/h/TOKEN?token=TOKEN', token: '••••1a2b' });
    cy.contains('label', 'Url').find('input').should('not.have.attr', 'type', 'password').and('have.value', 'https://hook.lan/h/TOKEN?token=TOKEN').clear().type('https://other.lan/h/KEY');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { url: 'https://other.lan/h/KEY', token: '••••1a2b' });
  });

  it('shows a secret as a password input holding its mask; untouched, the mask travels on', () => {
    mount(immich, { url: 'http://immich.lan', api_key: '••••1a2b' });
    cy.contains('label', 'Api key').find('input')
      .should('have.attr', 'type', 'password')
      .and('have.attr', 'autocomplete', 'new-password')
      .and('have.value', '••••1a2b');
    cy.contains('label', 'Api key').find('input').focus();
    cy.contains('label', 'Api key').find('input').should('have.value', '');
    cy.contains('label', 'Api key').find('input').blur();
    cy.contains('label', 'Api key').find('input').should('have.value', '••••1a2b');
    cy.contains('label', 'Url').find('input').should('have.value', 'http://immich.lan').clear().type('http://photos.lan');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { url: 'http://photos.lan', api_key: '••••1a2b' });
    cy.contains('Where Immich answers').should('be.visible');
  });

  it('replaces the secret with what is typed, and emptying it keeps the saved one', () => {
    mount(immich, { url: 'http://immich.lan', api_key: '••••1a2b' });
    cy.contains('label', 'Api key').find('input').should('have.attr', 'placeholder', 'Leave empty to keep the saved secret');
    cy.contains('label', 'Api key').find('input').type('new-key');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { url: 'http://immich.lan', api_key: 'new-key' });
    cy.contains('label', 'Api key').find('input').blur();
    cy.contains('label', 'Api key').find('input').should('have.value', 'new-key');
    // Focus, type, clear, blur: the mask comes back and travels on, so the server keeps the stored key.
    cy.contains('label', 'Api key').find('input').focus().type('x').clear();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { url: 'http://immich.lan', api_key: '••••1a2b' });
    cy.contains('label', 'Api key').find('input').blur();
    cy.contains('label', 'Api key').find('input').should('have.value', '••••1a2b');
  });

  it('says which secret is saved under the field, also while a new one is typed', () => {
    mount(immich, { url: 'http://immich.lan', api_key: '••••1a2b' });
    // A password input hides the mask's last four characters; the help spells them out.
    cy.contains('label', 'Api key').parent().find('p').should('have.text', 'Saved: ••••1a2b');
    cy.contains('label', 'Api key').find('input').should('have.attr', 'aria-describedby');
    cy.contains('label', 'Api key').find('input').type('new-key-wxyz');
    cy.contains('label', 'Api key').parent().find('p').should('have.text', 'Saved: ••••1a2b');
  });

  it('puts the saved mask after the secret’s own description', () => {
    const described = { ...immich, properties: { ...immich.properties, api_key: { type: 'string', secret: true, description: 'From Account settings.' } } };
    mount(described, { api_key: '••••1a2b' });
    cy.contains('label', 'Api key').parent().find('p').should('have.text', 'From Account settings. Saved: ••••1a2b');
    mount(described, {});
    cy.contains('label', 'Api key').parent().find('p').should('have.text', 'From Account settings.');
  });

  it('takes a new mask handed down after a save as the saved secret', () => {
    cy.mount(<ReadBackHarness initial={{ api_key: '••••1a2b' }} readBack={{ api_key: '••••wxyz' }} onChange={cy.stub().as('change')} />);
    cy.contains('label', 'Api key').find('input').type('new-key-wxyz').blur();
    cy.contains('label', 'Api key').parent().find('p').should('have.text', 'Saved: ••••1a2b');
    cy.contains('button', 'Read back').click(); // the stored form, read back after the save
    cy.contains('label', 'Api key').parent().find('p').should('have.text', 'Saved: ••••wxyz');
    cy.contains('label', 'Api key').find('input').should('have.value', '••••wxyz');
    // Emptied now, it keeps the newly saved secret.
    cy.contains('label', 'Api key').find('input').focus();
    cy.contains('label', 'Api key').find('input').should('have.value', '').type('x').clear();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { api_key: '••••wxyz' });
  });

  it('removes a secret that was never saved when it is emptied', () => {
    mount(immich, { url: 'http://immich.lan' });
    cy.contains('label', 'Api key').find('input').should('not.have.attr', 'placeholder');
    cy.contains('label', 'Api key').parent().find('p').should('not.exist');
    cy.contains('label', 'Api key').find('input').type('first-key');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { url: 'http://immich.lan', api_key: 'first-key' });
    cy.contains('label', 'Api key').find('input').clear();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { url: 'http://immich.lan' });
    cy.contains('label', 'Api key').find('input').blur();
    cy.contains('label', 'Api key').find('input').should('have.value', '');
  });

  it('puts an error under its own field only', () => {
    mount(immich, { url: 'immich' }, {
      errors: [
        { path: 'exporters.0.config.url', message: 'Invalid URL' },
        { path: 'exporters.1.config.url', message: 'Another instance' },
        { path: 'exporters.0.config.urls', message: 'Another field' },
      ],
    });
    cy.contains('label', 'Url').parent().should('contain.text', 'Invalid URL').and('not.contain.text', 'Another');
    cy.contains('label', 'Url').find('input').should('have.attr', 'aria-invalid', 'true');
    cy.contains('label', 'Api key').find('input').should('not.have.attr', 'aria-invalid');
    cy.contains('Another instance').should('not.exist');
  });

  it('renders the enum as a select with its default chosen, and the integer within its range', () => {
    mount(immich, {});
    cy.contains('label', 'Visibility').find('select').should('have.value', 'timeline');
    cy.contains('label', 'Visibility').find('select')
      .find('option')
      .then((options) => [...options].map((o) => o.textContent))
      .should('deep.equal', ['timeline', 'archive']);
    cy.contains('label', 'Visibility').find('select').select('archive');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { visibility: 'archive' });
    cy.contains('label', 'Concurrency').find('input')
      .should('have.attr', 'type', 'number')
      .and('have.attr', 'min', '1')
      .and('have.attr', 'max', '16')
      .and('have.attr', 'step', '1')
      .and('have.value', '4');
    cy.contains('label', 'Concurrency').find('input').clear().type('8');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { visibility: 'archive', concurrency: 8 });
    cy.contains('label', 'Concurrency').find('input').clear();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { visibility: 'archive' }); // left out: the default applies
    cy.contains('label', 'Concurrency').find('input').blur();
    cy.contains('label', 'Concurrency').find('input').should('have.value', '4');
  });

  it('fills an options select from its source once, keeping a stored value it does not list', () => {
    cy.intercept('GET', '/api/rclone/remotes', { body: { remotes: ['b2', 'nas-sftp'] } }).as('remotes');
    mount(rclone, { remote: 'old-remote' });
    cy.wait('@remotes');
    cy.contains('label', 'Remote').find('select').should('have.value', 'old-remote');
    cy.contains('label', 'Remote').find('select')
      .find('option')
      // A callback should retries the query: cy.wait on the intercept does not order React applying the answer.
      .should(($options) => {
        expect([...$options].map((o) => o.value)).to.deep.equal(['', 'old-remote', 'b2', 'nas-sftp']);
      });
    cy.contains('label', 'Remote').find('select').select('nas-sftp');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { remote: 'nas-sftp' });
    cy.get('@remotes.all').should('have.length', 1);
  });

  it('shows a test: options field as a text input with its hint until a Test has answered, keeping the stored value', () => {
    mount(server, { library: 'a1b2' });
    cy.contains('label', 'Library').find('input').should('have.value', 'a1b2');
    cy.contains('label', 'Library').find('select').should('not.exist');
    cy.contains('Press Test to load the list').should('be.visible');
    cy.contains('label', 'Library').find('input').clear();
    cy.contains('label', 'Library').find('input').type('z9');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { library: 'z9' });
  });

  it('shows a test: options field as a select of the Test list once it has one, storing the id and showing the name', () => {
    mount(server, {}, { testOptions: LIBRARIES });
    cy.contains('label', 'Library').find('input').should('not.exist');
    cy.contains('label', 'Library')
      .find('option')
      .then(($options) => [...$options].map((o) => [o.value, o.textContent]))
      .should('deep.equal', [['', 'Choose…'], ['a1b2', 'Home videos'], ['c3d4', 'Photos']]);
    cy.contains('label', 'Library').find('select').select('Photos');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { library: 'c3d4' });
    cy.contains('label', 'Library').find('select').select('Choose…');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', {});
  });

  it('keeps a stored library the Test list does not hold, offered beside the list', () => {
    mount(server, { library: 'gone' }, { testOptions: LIBRARIES });
    cy.contains('label', 'Library').find('select').should('have.value', 'gone');
    cy.contains('label', 'Library')
      .find('option')
      .then(($options) => [...$options].map((o) => o.value))
      .should('deep.equal', ['', 'gone', 'a1b2', 'c3d4']);
  });

  it('stays a text input when the Test list is empty or holds another key', () => {
    mount(server, { library: 'a1b2' }, { testOptions: { libraries: [], other: LIBRARIES.libraries! } });
    cy.contains('label', 'Library').find('input').should('have.value', 'a1b2');
  });

  it('says so inline when the options cannot be loaded', () => {
    cy.intercept('GET', '/api/rclone/remotes', { statusCode: 503, body: { error: 'Import service restarting' } });
    mount(rclone, {});
    cy.get('[role=alert]').should('contain.text', 'Import service restarting');
    cy.contains('label', 'Remote').find('select').should('have.value', '');
  });

  it('asks for the options again on Try again after a failed load', () => {
    cy.intercept('GET', '/api/rclone/remotes', { statusCode: 503, body: { error: 'Import service restarting' } }).as('down');
    mount(rclone, {});
    cy.wait('@down');
    cy.intercept('GET', '/api/rclone/remotes', { delay: 300, body: { remotes: ['b2'] } }).as('remotes');
    // In the middle of a sentence, it is told from its text by more than its colour (WCAG 1.4.1).
    cy.get('[role=alert]').contains('button', 'Try again').should('have.css', 'text-decoration-line', 'underline');
    cy.get('[role=alert]').contains('button', 'Try again').click();
    cy.get('[role=alert]').should('not.exist');
    cy.contains('label', 'Remote').find('option').first().should('have.text', 'Loading…');
    cy.wait('@remotes');
    cy.contains('label', 'Remote').find('select').select('b2');
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { remote: 'b2' });
  });

  it('keeps the focus on the select its Try again loads again, pressed by keyboard', () => {
    cy.intercept('GET', '/api/rclone/remotes', { statusCode: 503, body: { error: 'Import service restarting' } }).as('down');
    mount(rclone, {});
    cy.wait('@down');
    cy.intercept('GET', '/api/rclone/remotes', { delay: 300, body: { remotes: ['b2'] } }).as('remotes');
    cy.get('[role=alert]').contains('button', 'Try again').focus();
    cy.pressKey('Enter');
    cy.get('[role=alert]').should('not.exist');
    cy.contains('label', 'Remote').find('select').should('have.focus');
    cy.wait('@remotes');
    cy.contains('label', 'Remote').find('option').should('have.length', 2);
    cy.focused().should('match', 'select').and('contain.text', 'b2');
  });

  it('gives the focus to the new Try again when the options fail to load again', () => {
    cy.intercept('GET', '/api/rclone/remotes', { statusCode: 503, body: { error: 'Import service restarting' } }).as('down');
    mount(rclone, {});
    cy.wait('@down');
    cy.get('[role=alert]').contains('button', 'Try again').focus();
    cy.pressKey('Enter');
    cy.wait('@down');
    cy.get('[role=alert]').should('contain.text', 'Import service restarting');
    cy.focused().should('have.text', 'Try again').closest('[role=alert]').should('exist');
  });

  it('offers no Try again for a source AIM does not serve', () => {
    mount({ type: 'object', properties: { remote: { type: 'string', options: '../etc' } } }, {});
    cy.get('[role=alert]').should('contain.text', '"../etc" is not a list AIM serves');
    cy.contains('button', 'Try again').should('not.exist');
  });

  it('renders checkboxes, line lists, fieldsets, read-only JSON and mono paths, defaults shown', () => {
    cy.window().then((win) => {
      cy.spy(win.console, 'error').as('consoleError');
    });
    mount(
      folder,
      { headers: { 'X-Token': '••••abcd' } },
      { errors: [{ path: 'exporters.0.config.auth.user', message: 'Required' }] },
    );
    cy.contains('label', 'Root').find('input').should('have.value', '/import').and('have.class', 'font-mono'); // `dir` unregistered: plain input
    cy.contains('label', 'Folder template').find('input').should('have.value', '{YYYY}/{YYYY}-{MM}-{DD}').and('have.class', 'font-mono');
    cy.contains('label', 'Raw subfolder').find('input').should('have.value', '').and('not.have.class', 'font-mono');
    cy.contains('label', 'Verify').find('input').should('be.checked').uncheck();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { headers: { 'X-Token': '••••abcd' }, verify: false });
    cy.contains('label', 'Tags').find('textarea').type('a {enter}{enter} b');
    cy.contains('label', 'Tags').find('textarea').should('have.value', 'a \n\n b'); // as typed while editing
    cy.get('@change').its('lastCall.args.0').its('tags').should('deep.equal', ['a', 'b']);
    cy.contains('label', 'Tags').find('textarea').blur();
    cy.contains('label', 'Tags').find('textarea').should('have.value', 'a\nb');
    cy.contains('legend', 'Auth').parent().within(() => {
      cy.contains('label', 'User').find('input').should('have.attr', 'aria-invalid', 'true').type('me');
      cy.contains('Required').should('be.visible');
      cy.contains('label', 'Password').find('input').should('have.attr', 'type', 'password');
    });
    cy.get('@change').its('lastCall.args.0').its('auth').should('deep.equal', { user: 'me' });
    cy.contains('Headers').parent().find('pre').should('contain.text', '"X-Token": "••••abcd"');
    cy.contains('label', 'Raw subfolder').find('input').type('RAW').clear();
    cy.get('@change').its('lastCall.args.0').its('raw_subfolder').should('equal', ''); // its default is '': kept, not removed
    // No controlled/uncontrolled or key warning. The CT dev server's own HMR client may log at any time.
    cy.get('@consoleError')
      .its('args')
      .should((args: unknown[][]) => {
        const logged = args.map((a) => a.map(String).join(' ')).filter((line) => !line.startsWith('[webpack-dev-server]'));
        expect(logged).to.deep.equal([]);
      });
  });

  it('hands a registered widget its value, error, schema, path and label', () => {
    const widgets: Widgets = {
      dir: ({ value, onChange, error, schema, path, label }) => (
        <button type="button" onClick={() => onChange('/picked')}>
          {`${label}|${String(value)}|${String(schema.default)}|${path}|${error}`}
        </button>
      ),
    };
    mount(folder, {}, { widgets, errors: [{ path: 'exporters.0.config.root', message: 'Not allowed' }] });
    cy.contains('button', 'Root|/import|/import|exporters.0.config.root|Not allowed').click();
    cy.get('@change').its('lastCall.args.0').should('deep.equal', { root: '/picked' });
    cy.contains('button', 'Root|/picked|');
  });
});
