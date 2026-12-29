import type { TakenDownload } from '../tasks.ts';
import { taskTimeout } from '../support/stack.ts';

// Flow 20: a set-up copied to another AIM through a settings file, in the browser against the real worker. The stack is one machine, so
// "another AIM" is the same stack after cy.resetAim() (no destinations, no card rows, no users). A Folder destination, a webhook
// destination with a hook address and a bearer token and a card with a nickname and rules are saved to a file without keys and to a
// locked one, both taken from Cypress's downloads folder; after a reset the plain file brings them in (the address and the token typed
// into the boxes the list offers, and nothing stored while the window only lists) and, after another reset, the locked file does: a wrong
// password gets nothing and the right one the set-up, the address and the token coming out of the file.

/** A made-up bearer token: a value that must never be in the plain file, and must come back from the locked one. */
const TOKEN = 'e2e-token-7d41c9ab52';
/** The hook's address, with a token of its own in the path and the query: it works as a password, so the plain file leaves it out too. */
const HOOK_TOKEN = 'e2e-hook-3b9e60f1a8';
const HOOK_URL = `http://127.0.0.1:9/hook/${HOOK_TOKEN}?key=${HOOK_TOKEN}`;
/** The mask the API shows for it: four bullets and the last four characters. */
const MASKED = `••••${TOKEN.slice(-4)}`;
const FILE_PASSWORD = 'a long password for the file';
const CARD = 'wedding-sd';
const NICKNAME = 'Wedding';

/** The folder the stack allows destinations under: it exists, so a Folder destination there is never switched off for a missing folder. */
const FOLDER_ROOT = '/import';

const downloads = (): string => Cypress.config('downloadsFolder');

/** The open window (the Settings page has one `<dialog>` for each button, only one of them open at a time). */
const dialog = () => cy.get('dialog[open]');

/** A card as the API lists it: its rules are the stored JSON text. */
interface CardRow {
  id: string;
  nickname: string | null;
  rules: string | null;
}

/**
 * Sets this machine up: a Folder destination `nas` on the stack's import folder, a webhook destination `hook` with a bearer token, and a card with a nickname and rules that name both.
 */
function setUp(): void {
  cy.setupAndLogin();
  cy.addFolderExporter('nas', FOLDER_ROOT);
  cy.addExporter('webhook', 'hook', { url: HOOK_URL, token: TOKEN });
  // A card the stack has never plugged in: the seed writes its row, the rules go through the same call the Cards page uses.
  cy.apiRequest('POST', '/api/test/seed', { at: new Date().toISOString(), volumes: [{ id: CARD, label: 'WEDDING_SD', nickname: NICKNAME }] })
    .its('status')
    .should('eq', 200);
  cy.apiRequest('PATCH', `/api/volumes/${CARD}`, { rules: { exporters: ['nas', 'hook'], auto_import: false, clock_offset: '+1h' } })
    .its('status')
    .should('be.within', 200, 204);
}

/** How long the browser is given to save a file, and how often the task looks for it. */
const DOWNLOAD_WAIT_MS = 30_000;
const DOWNLOAD_POLL_MS = 250;

/** The file the browser saved last: its text and name, and the file removed from the downloads folder, so the next save is found by itself whatever name the browser gives it. */
function takeDownload(): Cypress.Chainable<TakenDownload> {
  return cy.task<TakenDownload>('takeDownload', { dir: downloads(), intervalMs: DOWNLOAD_POLL_MS, timeoutMs: DOWNLOAD_WAIT_MS }, { log: false, timeout: taskTimeout(DOWNLOAD_WAIT_MS) });
}

/** What the spec reads of a settings file (the plain one has a `body`, the locked one a `locked` part). */
interface SettingsFileJson {
  head: Record<string, unknown>;
  body?: { left_out: Record<string, string[]>; cards: Array<{ id: string }> };
  locked?: Record<string, unknown>;
}

const fileOf = (taken: TakenDownload): SettingsFileJson => JSON.parse(taken.text) as SettingsFileJson;

/** Opens the Save window on the Settings page. */
function openSave(): void {
  cy.visit('/settings');
  cy.contains('button', 'Save to a file…').should('be.enabled').click();
  dialog().contains('h3', 'Save settings to a file').should('be.visible');
}

/** Saves a file without keys and answers it as the browser saved it. */
function saveWithoutKeys(): Cypress.Chainable<TakenDownload> {
  openSave();
  dialog().contains('label', 'Without passwords and keys').find('input').should('be.checked');
  dialog().contains('button', /^Save$/).click();
  dialog().contains(/^Saved as aim-settings-\d{4}-\d{2}-\d{2}\.json$/).should('be.visible');
  dialog().contains('button', 'Close').click();
  return takeDownload();
}

/** Saves a file locked with `FILE_PASSWORD` and answers it as the browser saved it. */
function saveLocked(): Cypress.Chainable<TakenDownload> {
  openSave();
  dialog().contains('label', 'With passwords and keys, locked with a password').find('input').check();
  dialog().contains('label', /^Password$/).find('input').type(FILE_PASSWORD, { log: false });
  dialog().contains('label', 'Password again').find('input').type(FILE_PASSWORD, { log: false });
  dialog().contains('button', /^Save$/).click();
  dialog().contains(/^Saved as aim-settings-\d{4}-\d{2}-\d{2}\.json$/).should('be.visible');
  dialog().contains('button', 'Close').click();
  return takeDownload();
}

/** Opens the Load window and gives it the file, the way a person picks it (the text of the file the browser saved, under its name). */
function chooseFile(taken: TakenDownload): void {
  cy.visit('/settings');
  cy.contains('button', 'Load from a file…').should('be.enabled').click();
  dialog().contains('h3', 'Load settings from a file').should('be.visible');
  dialog().find('input[type=file][aria-label="Settings file"]').selectFile({ contents: Cypress.Buffer.from(taken.text), fileName: taken.name, mimeType: 'application/json' }, { force: true });
}

/** Nothing of this spec's set-up is stored: no destination and not the card. */
function expectNothingStored(): void {
  cy.readSettings().its('exporters').should('have.length', 0);
  cy.request<CardRow[]>('/api/volumes').then((res) => {
    expect(res.body.some((row) => row.id === CARD), 'the card is not stored').to.equal(false);
  });
}

/** Presses the Load button of the window (it counts what is ticked: the two destinations and the one card this spec set up) and waits for the result. */
function loadWhatIsTicked(): void {
  dialog().contains('button', /^Load 2 items and 1 card$/).click();
  dialog().contains('Settings loaded.').should('be.visible');
  dialog().contains('h4', 'Came in').should('be.visible');
}

/** What the stack now holds of this spec's set-up: the destinations by id with the hook's address and the masked token, and the card with its rules. */
function expectSetUpHere(): void {
  cy.readSettings().then((settings) => {
    expect(settings.exporters.map((one) => one.id)).to.deep.equal(['nas', 'hook']);
    const hook = settings.exporters.find((one) => one.id === 'hook');
    expect(hook?.config['token'], 'the stored token as the masked read shows it').to.equal(MASKED);
    expect(hook?.config['url'], 'the hook address, as typed or as the locked file had it').to.equal(HOOK_URL);
  });
  cy.request<CardRow[]>('/api/volumes').then((res) => {
    const card = res.body.find((row) => row.id === CARD);
    expect(card?.nickname, 'the card keeps its nickname').to.equal(NICKNAME);
    expect(JSON.parse(card?.rules ?? 'null'), "the card keeps its rules").to.deep.include({ exporters: ['nas', 'hook'], auto_import: false, clock_offset: '+1h' });
  });
}

describe('the settings file', () => {
  beforeEach(() => {
    cy.resetAim();
  });

  it('copies a set-up to another AIM: a plain file asks for the token, a locked one carries it', () => {
    setUp();

    // 1. Both files are saved from the Settings page and taken from the downloads folder.
    saveWithoutKeys().as('plain');
    saveLocked().as('locked');
    cy.get<TakenDownload>('@plain').then((taken) => {
      const plain = fileOf(taken);
      expect(plain.head).to.include({ kind: 'aim-settings', secrets: false });
      expect(taken.text, 'a file without keys holds no token').not.to.contain(TOKEN);
      expect(taken.text, 'a file without keys holds no hook address, which carries its own token').not.to.contain(HOOK_TOKEN);
      expect(plain.body?.left_out, 'the file says which fields it left out, by name').to.deep.include({ hook: ['url', 'token'] });
      expect(plain.body?.cards.map((card) => card.id)).to.deep.equal([CARD]);
    });
    cy.get<TakenDownload>('@locked').then((taken) => {
      const locked = fileOf(taken);
      expect(locked.head).to.include({ kind: 'aim-settings', secrets: true });
      expect(locked, 'a locked file has no readable body').not.to.have.property('body');
      expect(Object.keys(locked.locked ?? {}).sort(), 'a locked file has its content sealed in its own parts').to.deep.equal(['data', 'iv', 'kdf', 'salt', 'tag']);
      expect(locked.locked?.['kdf']).to.equal('scrypt');
      expect(taken.text, 'a locked file holds no token in the clear').not.to.contain(TOKEN);
      expect(taken.text, 'a locked file holds no hook address in the clear').not.to.contain(HOOK_TOKEN);
    });

    // 2. Another AIM: nothing set up. The plain file brings the destinations and the card in; the token is typed into its box.
    cy.resetAim();
    cy.setupAndLogin();
    expectNothingStored();
    cy.get<TakenDownload>('@plain').then((taken) => chooseFile(taken));
    dialog().contains('without passwords and keys').should('be.visible');
    dialog().contains('li', 'nas').contains('new').should('be.visible');
    dialog().contains('li', 'hook').contains('new').should('be.visible');
    // The hook cannot come in without its address: the box asks for it, and the item is ticked once it holds something.
    dialog().contains('li', 'hook').find('input[type=checkbox]').should('not.be.checked');
    dialog().find('input[aria-label^="URL"]').type(HOOK_URL, { log: false });
    dialog().find('input[aria-label^="Bearer token"]').type(TOKEN, { log: false });
    dialog().contains('li', 'hook').find('input[type=checkbox]').check();
    // The window only lists what comes in: nothing is written before the Load button is pressed.
    expectNothingStored();
    loadWhatIsTicked();
    dialog().contains('li', 'hook').should('be.visible');
    dialog().contains('li', '1 card').should('be.visible');
    expectSetUpHere();

    // 3. Another AIM again: the locked file asks for its password. A wrong one gets nothing: the window stays on its question and says so.
    // The right one reads the file, and the token comes out of it with no box to type.
    cy.resetAim();
    cy.setupAndLogin();
    cy.get<TakenDownload>('@locked').then((taken) => chooseFile(taken));
    dialog().contains('This file is locked with a password.').should('be.visible');
    dialog().contains('label', 'Password').find('input').type(`not ${FILE_PASSWORD}`, { log: false });
    dialog().contains('button', 'Read the file').click();
    dialog().find('[role=alert]').should('contain.text', 'Wrong password, or the file is damaged');
    dialog().contains('This file is locked with a password.').should('be.visible');
    expectNothingStored();
    dialog().contains('label', 'Password').find('input').clear().type(FILE_PASSWORD, { log: false });
    dialog().contains('button', 'Read the file').click();
    dialog().contains('with passwords and keys').should('be.visible');
    dialog().find('input[aria-label^="Bearer token"]').should('not.exist');
    dialog().find('input[aria-label^="URL"]').should('not.exist');
    expectNothingStored();
    loadWhatIsTicked();
    expectSetUpHere();
  });
});
