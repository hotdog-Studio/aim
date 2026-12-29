import { FakeEventSource, holdStateFetches, installFakeEventSource, streamsOpened } from '../../../cypress/support/fake-event-source.ts';
import { pressEscape } from '../../../cypress/support/escape.ts';
import { useState } from 'react';
import type { ReactElement } from 'react';
import { EventsProvider } from '../../hooks/EventsProvider.tsx';
import { SettingsFileSection } from './SettingsFileSection.tsx';

const SAVE = 'Save to a file…';
const LOAD = 'Load from a file…';
const UNSAVED = 'Save or undo the changes above first';
const DOWN = 'The import service is not reachable';

function mountSection(props: { unsaved?: boolean } = {}): void {
  cy.mount(
    <EventsProvider>
      <SettingsFileSection unsaved={props.unsaved ?? false} tz="UTC" here={{ exporters: ['nas'], transforms: [] }} onLoaded={cy.stub()} />
    </EventsProvider>,
  );
}

const READ = { method: 'POST', pathname: '/api/settings/file/read' };
const FILE = { head: { kind: 'aim-settings', format: 1, secrets: false }, body: { settings: {}, left_out: {}, cards: [] } };
const LOCKED = { head: { kind: 'aim-settings', format: 1, secrets: true }, locked: { kdf: 'scrypt' } };
const LIST = {
  head: { aim_version: '1.20.9', platform: 'linux', packaging: 'server', saved_at: '2026-12-28T10:00:00.000Z', secrets: false },
  revision: 1,
  items: [
    {
      key: 'exporters:immich', list: 'exporters', id: 'immich', type: 'immich', name: 'Immich (home)', mark: 'new', sameName: false, idTaken: false, notes: [],
      keys: [{ path: 'api_key', label: 'API key', required: true, masked: true }], values: {}, tickable: true, ticked: false,
    },
  ],
  general: null,
  cards: [],
  errors: [],
};

/** The section mounted only when asked: the stream can have dropped before the page that holds it opens. */
function Later(): ReactElement {
  const [shown, setShown] = useState(false);
  return (
    <>
      <button onClick={() => setShown(true)}>Show the section</button>
      {shown && <SettingsFileSection unsaved={false} tz="UTC" here={{ exporters: [], transforms: [] }} onLoaded={cy.stub()} />}
    </>
  );
}

function chooseFile(file: unknown): void {
  cy.get('dialog[open] input[type=file]').selectFile({ contents: Cypress.Buffer.from(JSON.stringify(file)), fileName: 'aim-settings.json', mimeType: 'application/json' }, { force: true });
}

describe('<SettingsFileSection>', () => {
  installFakeEventSource();
  holdStateFetches();
  beforeEach(() => {
    cy.intercept('GET', '/api/state', { statusCode: 503, body: { error: 'Import service restarting' } });
  });

  it('is the "Settings file" section with a button to save and a button to load, both available', () => {
    mountSection();
    cy.contains('h2', 'Settings file').should('be.visible');
    cy.contains('button', SAVE).should('be.enabled');
    cy.contains('button', LOAD).should('be.enabled');
    cy.contains(UNSAVED).should('not.exist');
    cy.contains(DOWN).should('not.exist');
  });

  it('turns both buttons off, with the line that says why, while a section has unsaved changes', () => {
    mountSection({ unsaved: true });
    cy.contains('button', SAVE).should('be.disabled');
    cy.contains('button', LOAD).should('be.disabled');
    cy.contains(UNSAVED).should('be.visible');
    cy.contains(DOWN).should('not.exist');
  });

  it('turns both buttons off, with its own line, while the import service is down, and back on when it is reached again', () => {
    mountSection();
    streamsOpened(1).then(() => FakeEventSource.latest().fail());
    cy.contains('button', SAVE).should('be.disabled');
    cy.contains('button', LOAD).should('be.disabled');
    cy.contains(DOWN).should('be.visible');
    cy.contains(UNSAVED).should('not.exist');
    cy.then(() => FakeEventSource.latest().open());
    cy.contains('button', SAVE).should('be.enabled');
    cy.contains('button', LOAD).should('be.enabled');
    cy.contains(DOWN).should('not.exist');
  });

  it('reads the service as down when the page mounts after the stream already dropped', () => {
    cy.mount(
      <EventsProvider>
        <Later />
      </EventsProvider>,
    );
    streamsOpened(1).then(() => FakeEventSource.latest().fail());
    cy.contains('button', 'Show the section').click();
    cy.contains('button', SAVE).should('be.disabled');
    cy.contains('button', LOAD).should('be.disabled');
    cy.contains(DOWN).should('be.visible');
  });

  it('says both when both hold', () => {
    mountSection({ unsaved: true });
    streamsOpened(1).then(() => FakeEventSource.latest().fail());
    cy.contains(UNSAVED).should('be.visible');
    cy.contains(DOWN).should('be.visible');
  });

  it('names a button by what it is unavailable for, so a screen reader hears the line with it', () => {
    mountSection({ unsaved: true });
    cy.contains('button', SAVE).should('have.attr', 'aria-describedby').then((id) => {
      cy.get(`[id="${String(id)}"]`).should('contain.text', UNSAVED);
    });
  });

  it('opens each window under a heading that names it, and Cancel closes it with the focus back on its button', () => {
    mountSection();
    cy.contains('button', SAVE).click();
    cy.get('dialog[open]').should('have.length', 1).and('have.attr', 'aria-labelledby');
    cy.contains('dialog[open] h3', 'Save settings to a file').should('be.visible');
    cy.contains('dialog[open] button', 'Cancel').click();
    cy.get('dialog[open]').should('not.exist');
    cy.focused().should('have.text', SAVE);

    cy.contains('button', LOAD).click();
    cy.contains('dialog[open] h3', 'Load settings from a file').should('be.visible');
    cy.contains('dialog[open] button', 'Cancel').click();
    cy.get('dialog[open]').should('not.exist');
    cy.focused().should('have.text', LOAD);
  });

  it('lets go of the passwords typed in the Save window when it is closed, and opens it clean', () => {
    mountSection();
    cy.contains('button', SAVE).click();
    cy.contains('dialog[open] label', 'With passwords and keys').find('input').check();
    cy.contains('dialog[open] label', /^Password$/).find('input').type('a password nobody keeps');
    cy.contains('dialog[open] label', 'Password again').find('input').type('a password nobody keeps');
    cy.contains('dialog[open] button', 'Cancel').click();
    cy.get('dialog[open]').should('not.exist');
    cy.contains('button', SAVE).click();
    cy.contains('dialog[open] label', 'Without passwords and keys').find('input').should('be.checked');
    cy.get('dialog[open] input[type=password]').should('not.exist');
    cy.contains('dialog[open] label', 'With passwords and keys').find('input').check();
    cy.contains('dialog[open] label', /^Password$/).find('input').should('have.value', '');
    cy.contains('dialog[open] label', 'Password again').find('input').should('have.value', '');
  });

  it('lets go of the password and of a key typed in the Load window when it is closed, and opens it at its first step', () => {
    cy.intercept(READ, (req) => {
      const file = (req.body as { file: { head?: { secrets?: boolean } } }).file;
      if (file.head?.secrets === true) req.reply({ statusCode: 400, body: { error: 'password' } });
      else req.reply({ body: LIST });
    }).as('read');
    mountSection();
    cy.contains('button', LOAD).click();
    chooseFile(LOCKED);
    cy.contains('dialog[open] label', 'Password').find('input').type('a password nobody keeps').should('have.value', 'a password nobody keeps');
    cy.contains('dialog[open] button', 'Cancel').click();
    cy.get('dialog[open]').should('not.exist');
    cy.contains('button', LOAD).click();
    cy.contains('dialog[open] button', 'Choose a file…').should('be.visible');
    cy.get('dialog[open] input[type=password]').should('not.exist');
    cy.contains('This file is locked').should('not.exist');

    chooseFile(FILE);
    cy.contains('dialog[open] label', 'API key').find('input').type('a key nobody keeps').should('have.value', 'a key nobody keeps');
    cy.contains('dialog[open] button', 'Cancel').click();
    cy.get('dialog[open]').should('not.exist');
    cy.contains('button', LOAD).click();
    cy.contains('dialog[open] button', 'Choose a file…').should('be.visible');
    chooseFile(FILE);
    cy.contains('dialog[open] label', 'API key').find('input').should('have.value', '');
  });

  it('closes a window on Escape, with the focus back on its button', () => {
    mountSection();
    cy.contains('button', LOAD).click();
    cy.get('dialog[open]').should('be.visible');
    pressEscape();
    cy.get('dialog[open]').should('not.exist');
    cy.focused().should('have.text', LOAD);
    cy.contains('button', SAVE).click();
    pressEscape();
    cy.get('dialog[open]').should('not.exist');
    cy.focused().should('have.text', SAVE);
  });

  for (const scheme of ['light', 'dark'] as const) {
    it(`passes axe with a window open, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      mountSection();
      cy.checkA11y();
      cy.contains('button', SAVE).click();
      cy.get('dialog[open]').should('be.visible');
      cy.checkA11y();
    });
  }
});
