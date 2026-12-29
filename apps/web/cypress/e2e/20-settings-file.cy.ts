// Flow 20: a set-up copied to another AIM through a settings file, in the browser against the real worker. The stack is one machine, so
// "another AIM" is the same stack after cy.resetAim() (no destinations, no card rows, no users). A Folder destination, a webhook
// destination with a bearer token and a card with a nickname and rules are saved to a file without keys and to a locked one, both
// read back from Cypress's downloads folder; after a reset the plain file brings them in (the token typed into the box the list
// offers) and, after another reset, the locked file does with its password, the token coming out of the file.

/** A made-up bearer token: the one value that must never be in the plain file, and must come back from the locked one. */
const TOKEN = 'e2e-token-7d41c9ab52';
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
  cy.addExporter('webhook', 'hook', { url: 'http://127.0.0.1:9/hook', token: TOKEN });
  // A card the stack has never plugged in: the seed writes its row, the rules go through the same call the Cards page uses.
  cy.apiRequest('POST', '/api/test/seed', { at: new Date().toISOString(), volumes: [{ id: CARD, label: 'WEDDING_SD', nickname: NICKNAME }] })
    .its('status')
    .should('eq', 200);
  cy.apiRequest('PATCH', `/api/volumes/${CARD}`, { rules: { exporters: ['nas', 'hook'], auto_import: false, clock_offset: '+1h' } })
    .its('status')
    .should('be.within', 200, 204);
}

/** The one new `.json` file in the downloads folder (not the browser's temporary one), asked every half second for half a minute. */
function newDownload(before: readonly string[], tries = 60): Cypress.Chainable<string> {
  return cy.task<string[]>('readTree', downloads(), { log: false }).then((now) => {
    const fresh = now.filter((name) => name.endsWith('.json') && !before.includes(name));
    if (fresh[0] !== undefined) return cy.wrap(`${downloads()}/${fresh[0]}`, { log: false });
    expect(tries, 'half-seconds left to see the file in the downloads folder').to.be.greaterThan(0);
    return cy.wait(500, { log: false }).then(() => newDownload(before, tries - 1));
  });
}

/** Opens the Save window on the Settings page. */
function openSave(): void {
  cy.visit('/settings');
  cy.contains('button', 'Save to a file…').should('be.enabled').click();
  dialog().contains('h3', 'Save settings to a file').should('be.visible');
}

/** Saves a file without keys and answers where the browser put it. */
function saveWithoutKeys(): Cypress.Chainable<string> {
  return cy.task<string[]>('readTree', downloads(), { log: false }).then((before) => {
    openSave();
    dialog().contains('label', 'Without passwords and keys').find('input').should('be.checked');
    dialog().contains('button', /^Save$/).click();
    dialog().contains(/^Saved as aim-settings-\d{4}-\d{2}-\d{2}\.json$/).should('be.visible');
    dialog().contains('button', 'Close').click();
    return newDownload(before);
  });
}

/** Saves a file locked with `FILE_PASSWORD` and answers where the browser put it. */
function saveLocked(): Cypress.Chainable<string> {
  return cy.task<string[]>('readTree', downloads(), { log: false }).then((before) => {
    openSave();
    dialog().contains('label', 'With passwords and keys, locked with a password').find('input').check();
    dialog().contains('label', /^Password$/).find('input').type(FILE_PASSWORD, { log: false });
    dialog().contains('label', 'Password again').find('input').type(FILE_PASSWORD, { log: false });
    dialog().contains('button', /^Save$/).click();
    dialog().contains(/^Saved as aim-settings-\d{4}-\d{2}-\d{2}\.json$/).should('be.visible');
    dialog().contains('button', 'Close').click();
    return newDownload(before);
  });
}

/** Opens the Load window and gives it the file at `file`, the way a person picks it. */
function chooseFile(file: string): void {
  cy.visit('/settings');
  cy.contains('button', 'Load from a file…').should('be.enabled').click();
  dialog().contains('h3', 'Load settings from a file').should('be.visible');
  dialog().find('input[type=file][aria-label="Settings file"]').selectFile(file, { force: true });
}

/** Presses the Load button of the window (it counts what is ticked: the cards are the one this spec set up) and waits for the result. */
function loadWhatIsTicked(): void {
  dialog().contains('button', /^Load \d+ items? and 1 card$/).click();
  dialog().contains('Settings loaded.').should('be.visible');
  dialog().contains('h4', 'Came in').should('be.visible');
}

/** What the stack now holds of this spec's set-up: the destinations by id with the masked token, and the card with its rules. */
function expectSetUpHere(): void {
  cy.readSettings().then((settings) => {
    expect(settings.exporters.map((one) => one.id)).to.deep.equal(['nas', 'hook']);
    const hook = settings.exporters.find((one) => one.id === 'hook');
    expect(hook?.config['token'], 'the stored token as the masked read shows it').to.equal(MASKED);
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

    // 1. Both files are saved from the Settings page and read from the downloads folder.
    saveWithoutKeys().as('plain');
    saveLocked().as('locked');
    cy.get<string>('@plain')
      .then((file) => cy.readFile(file))
      .then((plain) => {
        expect(plain.head).to.include({ kind: 'aim-settings', secrets: false });
        expect(JSON.stringify(plain), 'a file without keys holds no token').not.to.contain(TOKEN);
        expect(plain.body.left_out, 'the file says which field it left out, by name').to.deep.include({ hook: ['token'] });
        expect(plain.body.cards.map((card: { id: string }) => card.id)).to.deep.equal([CARD]);
      });
    cy.get<string>('@locked')
      .then((file) => cy.readFile(file))
      .then((locked) => {
        expect(locked.head).to.include({ kind: 'aim-settings', secrets: true });
        expect(locked, 'a locked file has its content sealed').to.have.property('locked');
        expect(locked, 'a locked file has no readable body').not.to.have.property('body');
        expect(JSON.stringify(locked), 'a locked file holds no token in the clear').not.to.contain(TOKEN);
        expect(JSON.stringify(locked), 'a locked file names no destination in the clear').not.to.contain('hook');
      });

    // 2. Another AIM: nothing set up. The plain file brings the destinations and the card in; the token is typed into its box.
    cy.resetAim();
    cy.setupAndLogin();
    cy.readSettings().its('exporters').should('have.length', 0);
    cy.get<string>('@plain').then((file) => chooseFile(file));
    dialog().contains('without passwords and keys').should('be.visible');
    dialog().contains('li', 'nas').contains('new').should('be.visible');
    dialog().contains('li', 'hook').contains('new').should('be.visible');
    dialog().find('input[aria-label^="Bearer token"]').type(TOKEN, { log: false });
    loadWhatIsTicked();
    dialog().contains('li', 'hook').should('be.visible');
    dialog().contains('li', '1 card').should('be.visible');
    expectSetUpHere();

    // 3. Another AIM again: the locked file asks for its password, and the token comes out of the file with no box to type.
    cy.resetAim();
    cy.setupAndLogin();
    cy.get<string>('@locked').then((file) => chooseFile(file));
    dialog().contains('This file is locked with a password.').should('be.visible');
    dialog().contains('label', 'Password').find('input').type(FILE_PASSWORD, { log: false });
    dialog().contains('button', 'Read the file').click();
    dialog().contains('with passwords and keys').should('be.visible');
    dialog().find('input[aria-label^="Bearer token"]').should('not.exist');
    loadWhatIsTicked();
    expectSetUpHere();
  });
});
