import { FakeEventSource, holdStateFetches, installFakeEventSource, streamsOpened } from '../../../cypress/support/fake-event-source.ts';
import { EventsProvider } from '../../hooks/EventsProvider.tsx';
import { SettingsFileSection } from './SettingsFileSection.tsx';

const SAVE = 'Save to a file…';
const LOAD = 'Load from a file…';
const UNSAVED = 'Save or undo the changes above first';
const DOWN = 'The import service is not reachable';

/** Escape as a keyboard sends it, through the debugger, so the browser's own close request for a modal dialog sees it. */
function pressEscape(): void {
  cy.window({ log: false }).then((win) => win.focus());
  for (const type of ['keyDown', 'keyUp']) {
    cy.then(() =>
      Cypress.automation('remote:debugger:protocol', {
        command: 'Input.dispatchKeyEvent',
        params: { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
      }),
    );
  }
}

function mountSection(props: { unsaved?: boolean } = {}): void {
  cy.mount(
    <EventsProvider>
      <SettingsFileSection unsaved={props.unsaved ?? false} tz="UTC" here={{ exporters: ['nas'], transforms: [] }} onLoaded={cy.stub()} />
    </EventsProvider>,
  );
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
