import { pressEscape } from '../../../cypress/support/escape.ts';
import type { CardView, FileList, ItemView } from '../../server/settings-file-list.ts';
import type { ApplyAnswer } from '../../server/settings-file-apply.ts';
import { LoadSettingsFile } from './LoadSettingsFile.tsx';

const READ = { method: 'POST', pathname: '/api/settings/file/read' };
const APPLY = { method: 'POST', pathname: '/api/settings/file/apply' };

/** What the person picks: the server reads it, so the spec only needs it to come back in the apply as it was. */
const FILE = { head: { kind: 'aim-settings', format: 1, secrets: false }, body: { settings: {}, left_out: {}, cards: [] } };
const LOCKED = { head: { kind: 'aim-settings', format: 1, secrets: true }, locked: { kdf: 'scrypt' } };

const HERE = { exporters: ['old-here'], transforms: [] };

function item(over: Partial<ItemView> & Pick<ItemView, 'list' | 'id' | 'name'>): ItemView {
  return {
    key: `${over.list}:${over.id}`,
    type: 'folder',
    mark: 'new',
    sameName: false,
    idTaken: false,
    notes: [],
    keys: [],
    values: {},
    tickable: true,
    ticked: true,
    ...over,
  };
}

function card(over: Partial<CardView> & Pick<CardView, 'id'>): CardView {
  return { mark: 'new', label: null, nickname: null, rules: null, notes: [], tickable: true, ticked: true, ...over };
}

const IMMICH = item({
  list: 'exporters',
  id: 'immich-home',
  name: 'Immich (home)',
  type: 'immich',
  ticked: false,
  keys: [{ path: 'api_key', label: 'API key', required: true, masked: true }],
  values: { url: 'http://immich.lan', concurrency: 4 },
});
const NAS = item({ list: 'exporters', id: 'nas', name: 'NAS folder', notes: ['comes in switched off: root is not on this machine'], values: { root: 'D:\\Photos' } });
const RESTIC = item({ list: 'exporters', id: 'restic', name: 'Backup (restic)' });
const OLD = item({ list: 'exporters', id: 'old-here', name: 'Old destination', mark: 'replaces', ticked: false });
const PROXY = item({ list: 'transforms', id: 'proxy', name: 'Proxy copies', mark: 'same', tickable: false, ticked: false });
const HEIC = item({ list: 'transforms', id: 'heic', name: 'HEIC to JPEG', notes: ['another one here has the same name'] });
const NTFY = item({ list: 'notifiers', id: 'ntfy', name: 'Phone (ntfy)' });
const BAD = item({ list: 'notifiers', id: 'bad', name: 'Broken notifier', mark: 'cannot_come_in', tickable: false, ticked: false, notes: ['cannot come in: Topic is empty'] });
const READER = item({ list: 'sources', id: 'reader', name: 'Card reader', mark: 'not_on_system', tickable: false, ticked: false });
const WIFI = item({ list: 'sources', id: 'wifi', name: 'Camera over Wi-Fi' });

const A7 = card({ id: 'A7', label: 'SONY_A7', rules: { exporters: ['restic'] } });
const A6 = card({ id: 'A6', nickname: 'SONY_A6', rules: { exporters: ['restic', 'old-here'] } });
const B1 = card({ id: 'B1', nickname: 'Body 1' });
const REPLACED = card({ id: 'REPLACED', nickname: 'EOS_R6', mark: 'replaces', ticked: false });

const LIST: FileList = {
  head: { aim_version: '1.20.9', platform: 'win32', packaging: 'desktop', saved_at: '2026-12-28T10:30:00.000Z', secrets: false },
  revision: 7,
  items: [IMMICH, NAS, RESTIC, OLD, PROXY, HEIC, NTFY, BAD, READER, WIFI],
  general: { mark: 'replaces', changes: ['unmount_when_done', 'thumb_size'], errors: [] },
  cards: [A7, A6, B1, REPLACED],
  errors: [],
};

/** The list of a locked file once opened: it holds the keys already, so no box asks for one. */
const OPENED: FileList = { ...LIST, head: { ...LIST.head, secrets: true }, items: LIST.items.map((one) => ({ ...one, keys: [] })) };

const APPLIED: ApplyAnswer = {
  ok: true,
  revision: 8,
  reloaded: true,
  came_in: ['exporters:nas', 'exporters:restic', 'general'],
  switched_off: [{ key: 'exporters:nas', why: 'root is not on this machine' }],
  left_out: [
    { key: 'sources:reader', why: 'not on this system' },
    { key: 'cards:A7', why: 'no longer uses "Backup (restic)"' },
  ],
  cards: { written: true, count: 3 },
};

function mountWindow(): void {
  cy.mount(<LoadSettingsFile open onClose={cy.stub().as('close')} tz="UTC" here={HERE} onLoaded={cy.stub().as('loaded')} />);
}

function chooseFile(file: unknown = FILE): void {
  cy.get('input[type=file]').selectFile({ contents: Cypress.Buffer.from(JSON.stringify(file)), fileName: 'aim-settings.json', mimeType: 'application/json' }, { force: true });
}

/** The window with `list` read from the chosen file. */
function mountList(list: FileList = LIST): void {
  cy.intercept(READ, { body: list }).as('read');
  mountWindow();
  chooseFile();
  cy.wait('@read');
  cy.get('dialog h4').should('exist');
}

const row = (name: string): string => `li[aria-label="${name}"]`;
const tick = (name: string) => cy.get(row(name)).find('input[type=checkbox]').first();
const loadButton = (label: string) => cy.contains('dialog button', label);

describe('<LoadSettingsFile> picking the file', () => {
  it('starts with a button that opens a hidden file input for json, and reads the file it is given', () => {
    cy.intercept(READ, { body: LIST }).as('read');
    mountWindow();
    cy.contains('h3', 'Load settings from a file').should('be.visible');
    cy.contains('button', 'Choose a file…').should('be.visible');
    cy.get('input[type=file]').should('have.attr', 'accept', '.json,application/json').and('have.attr', 'aria-label', 'Settings file').and('not.be.visible');
    chooseFile();
    cy.wait('@read').its('request.body').should('deep.equal', { file: FILE });
    cy.contains('h4', 'Destinations').should('be.visible');
    // The button that opened the picker is gone: the focus is on the first line of the list.
    cy.focused().should('contain.text', 'From: AIM 1.20.9');
  });

  it('says so on the window’s line when the file cannot be read at all, sends nothing, and lets another be chosen', () => {
    cy.intercept(READ, { body: LIST }).as('read');
    mountWindow();
    cy.window().then((win) => {
      cy.stub(win.File.prototype, 'text').as('text').rejects(new Error('NotReadableError'));
    });
    chooseFile();
    cy.get('[role=alert]').should('contain.text', 'This file could not be read');
    cy.focused().should('have.attr', 'role', 'alert');
    cy.contains('button', 'Choose a file…').should('be.visible');
    cy.get('@read.all').should('have.length', 0);
    cy.get('@text').invoke('restore');
    chooseFile();
    cy.wait('@read');
    cy.get('[role=alert]').should('not.exist');
    cy.contains('h4', 'Destinations').should('be.visible');
  });

  it('sends a text that is not JSON as it is, so the server says what is wrong, and shows its words', () => {
    cy.intercept(READ, { statusCode: 400, body: { error: 'file', message: 'This is not an AIM settings file' } }).as('read');
    mountWindow();
    cy.get('input[type=file]').selectFile({ contents: Cypress.Buffer.from('not json at all'), fileName: 'x.json' }, { force: true });
    cy.wait('@read').its('request.body').should('deep.equal', { file: 'not json at all' });
    cy.get('[role=alert]').should('contain.text', 'This is not an AIM settings file');
    cy.contains('button', 'Choose a file…').should('be.visible');
  });

  it('asks a locked file for its password, says so when it is wrong, and reads it with the right one', () => {
    cy.intercept(READ, (req) => {
      const body = req.body as { password?: string };
      if (body.password === undefined) req.reply({ statusCode: 400, body: { error: 'password' } });
      else if (body.password === 'right one') req.reply({ body: OPENED });
      else req.reply({ statusCode: 400, body: { error: 'locked', message: 'Wrong password, or the file is damaged' } });
    }).as('read');
    mountWindow();
    chooseFile(LOCKED);
    cy.contains('label', 'Password').find('input').should('have.attr', 'type', 'password').and('have.attr', 'autocomplete', 'off');
    cy.focused().should('have.attr', 'type', 'password');
    cy.contains('This file is locked').should('be.visible');
    cy.contains('label', 'Password').find('input').type('wrong one');
    cy.contains('button', 'Read the file').click();
    cy.get('[role=alert]').should('contain.text', 'Wrong password, or the file is damaged');
    cy.focused().should('have.attr', 'role', 'alert');
    cy.contains('h4', 'Destinations').should('not.exist');
    cy.contains('label', 'Password').find('input').clear().type('right one');
    cy.contains('button', 'Read the file').click();
    cy.contains('h4', 'Destinations').should('be.visible');
    cy.focused().should('contain.text', 'From: AIM 1.20.9');
    cy.contains('with passwords and keys').should('be.visible');
    cy.get('@read.all').then((calls) => {
      const sent = (calls as unknown as Array<{ request: { body: { password?: string } } }>).map((call) => call.request.body.password);
      expect(sent).to.deep.equal([undefined, 'wrong one', 'right one']);
    });
    cy.get('input[type=password]').should('not.exist');
  });
});

describe('<LoadSettingsFile> the list', () => {
  it('says where the file came from and warns to load only a file made or trusted', () => {
    mountList();
    cy.contains('From: AIM 1.20.9 on Windows, 2026-12-28, without passwords and keys').should('be.visible');
    cy.contains('Only load a file you made or trust: a destination in it sends your photos where it says.').should('be.visible');
  });

  it('groups the items under their names, then the general settings, then the cards', () => {
    mountList();
    cy.get('dialog h4')
      .then((h) => [...h].map((e) => e.textContent))
      .should('deep.equal', ['Destinations', 'Transforms', 'Notifiers', 'Sources', 'General', 'Cards']);
  });

  it('gives every item its mark and its notes', () => {
    mountList();
    cy.get(row('Immich (home)')).should('contain.text', 'new').and('contain.text', 'API key is needed to load this');
    cy.get(row('NAS folder')).should('contain.text', 'new').and('contain.text', 'comes in switched off: root is not on this machine');
    cy.get(row('Old destination')).should('contain.text', 'replaces the one here');
    cy.get(row('Proxy copies')).should('contain.text', 'already the same');
    cy.get(row('HEIC to JPEG')).should('contain.text', 'another one here has the same name');
    cy.get(row('Broken notifier')).should('contain.text', 'cannot come in: Topic is empty');
    cy.get(row('Card reader')).should('contain.text', 'not on this system');
  });

  it('starts the tick boxes as the answer says, and gives none to what cannot come in', () => {
    mountList();
    for (const name of ['NAS folder', 'Backup (restic)', 'HEIC to JPEG', 'Phone (ntfy)', 'Camera over Wi-Fi']) tick(name).should('be.checked');
    // The destination that needs a key cannot be ticked until the key is typed.
    tick('Immich (home)').should('not.be.checked').and('be.disabled');
    tick('Old destination').should('not.be.checked').and('be.enabled');
    for (const name of ['Proxy copies', 'Broken notifier', 'Card reader']) cy.get(row(name)).find('input[type=checkbox]').should('not.exist');
    cy.contains('li', 'General settings').find('input[type=checkbox]').should('not.be.checked');
    loadButton('Load 5 items and 3 cards').should('be.enabled');
  });

  it('names the values the general settings would change, as the Settings page names them', () => {
    mountList();

    cy.contains('li', 'General settings').should('contain.text', 'changes 2 values: Unmount when done, Thumbnail size (px)');
    cy.contains('li', 'General settings').find('input[type=checkbox]').check();
    loadButton('Load 6 items and 3 cards').should('be.enabled');
  });

  it('leaves out the general settings when they are the same', () => {
    mountList({ ...LIST, general: null });
    cy.contains('h4', 'General').should('not.exist');
  });

  it('opens each item to its values as text', () => {
    mountList();
    cy.get(row('Immich (home)')).contains('summary', 'See details').click();
    cy.get(row('Immich (home)')).find('details').should('contain.text', 'url').and('contain.text', 'http://immich.lan').and('contain.text', 'concurrency').and('contain.text', '4');
  });

  it('never shows a key typed into a box in the item’s details', () => {
    mountList();
    cy.get(row('Immich (home)')).contains('label', 'API key').find('input').type('the typed key');
    cy.get(row('Immich (home)')).contains('summary', 'See details').click();
    cy.get(row('Immich (home)')).find('details').should('be.visible').and('contain.text', 'http://immich.lan').and('not.contain.text', 'the typed key');
    cy.get(row('Immich (home)')).find('details').invoke('html').should('not.contain', 'the typed key');
    // It is in its box, and nowhere else the person can read in the list.
    cy.get(row('Immich (home)')).contains('label', 'API key').find('input').should('have.value', 'the typed key');
    cy.get('dialog').invoke('text').should('not.contain', 'the typed key');
  });

  it('says why a tick box is off by the line that names the key it needs, for a screen reader too', () => {
    mountList();
    tick('Immich (home)').should('be.disabled').and('have.attr', 'aria-describedby').then((id) => {
      cy.get(`[id="${String(id)}"]`).should('contain.text', 'API key is needed to load this');
    });
    cy.get(row('Immich (home)')).contains('label', 'API key').find('input').type('the key');
    tick('Immich (home)').should('be.enabled').and('not.have.attr', 'aria-describedby');
    tick('NAS folder').should('not.have.attr', 'aria-describedby');
  });

  it('puts what the checks found on the general settings on their row, with no tick box, and still loads the rest', () => {
    mountList({ ...LIST, general: { mark: 'replaces', changes: ['thumb_size'], errors: ['Thumbnail size is too small', 'Unmount is not allowed'] } });
    cy.contains('li', 'General settings').should('contain.text', 'cannot come in: Thumbnail size is too small; Unmount is not allowed');
    cy.contains('li', 'General settings').find('input[type=checkbox]').should('not.exist');
    cy.contains("This machine's settings do not pass their checks").should('not.exist');
    loadButton('Load 5 items and 3 cards').should('be.enabled');
  });

  it('shows a key box for what needs one, which can be ticked only once it is filled', () => {
    mountList();
    tick('Immich (home)').should('be.disabled');
    loadButton('Load 5 items and 3 cards').should('be.enabled');
    cy.get(row('Immich (home)')).contains('label', 'API key').find('input').should('have.attr', 'type', 'password').and('have.attr', 'autocomplete', 'off');
    cy.get(row('Immich (home)')).contains('label', 'API key').find('input').type('the key');
    tick('Immich (home)').should('be.enabled').check();
    loadButton('Load 6 items and 3 cards').should('be.enabled');
    cy.get(row('Immich (home)')).contains('label', 'API key').find('input').clear();
    tick('Immich (home)').should('be.disabled').and('not.be.checked');
    loadButton('Load 5 items and 3 cards').should('be.enabled');
  });

  it('masks the box of a real key and shows the box of a field that only the file leaves out, side by side', () => {
    const both = item({
      list: 'exporters',
      id: 'hook',
      name: 'Home hook',
      type: 'webhook',
      keys: [
        { path: 'token', label: 'Token', required: true, masked: true },
        { path: 'url', label: 'URL', required: true, masked: false },
      ],
    });
    mountList({ ...LIST, items: [both], cards: [] });
    cy.get(row('Home hook')).contains('label', 'Token').find('input').should('have.attr', 'type', 'password');
    cy.get(row('Home hook')).contains('label', 'URL').find('input').should('not.have.attr', 'type', 'password').and('have.attr', 'autocomplete', 'off');
    cy.get(row('Home hook')).contains('label', 'URL').find('input').type('https://hooks.invalid/in').should('have.value', 'https://hooks.invalid/in');
    tick('Home hook').should('be.disabled');
    cy.get(row('Home hook')).contains('label', 'Token').find('input').type('the token');
    tick('Home hook').should('be.enabled');
  });

  it('may leave a key box the item does not need empty', () => {
    const optional = item({ list: 'notifiers', id: 'hook', name: 'Webhook', keys: [{ path: 'token', label: 'Token', required: false, masked: true }] });
    mountList({ ...LIST, items: [optional], cards: [] });
    tick('Webhook').should('be.checked').and('be.enabled');
    cy.get(row('Webhook')).contains('label', 'Token').find('input').should('have.value', '');
    loadButton('Load 1 item and 0 cards').should('be.enabled');
  });

  it('folds the new cards into one line that opens to one tick box per card', () => {
    mountList();
    cy.contains('li', '3 new cards').scrollIntoView().should('be.visible');
    cy.get(row('SONY_A7')).should('not.be.visible');
    cy.contains('summary', 'See the cards').click();
    for (const name of ['SONY_A7', 'SONY_A6', 'Body 1']) tick(name).should('be.checked');
    cy.get(row('EOS_R6')).should('contain.text', 'replaces what is set here');
    tick('EOS_R6').should('not.be.checked');
    tick('Body 1').uncheck();
    loadButton('Load 5 items and 2 cards').should('be.enabled');
    cy.contains('li', '3 new cards').find('input[type=checkbox]').first().check();
    loadButton('Load 5 items and 3 cards').should('be.enabled');
    cy.contains('li', '3 new cards').find('input[type=checkbox]').first().uncheck();
    loadButton('Load 5 items and 0 cards').should('be.enabled');
  });

  it('follows the ticks in a card’s note: a destination left out is one the card no longer uses, and the card sends its files nowhere until you pick one', () => {
    mountList();
    cy.contains('summary', 'See the cards').click();
    cy.get(row('SONY_A7')).should('not.contain.text', 'no longer uses');
    tick('Backup (restic)').uncheck();
    cy.get(row('SONY_A7')).should('contain.text', 'no longer uses "Backup (restic)"').and('contain.text', 'sends its files nowhere until you pick a destination');
    cy.get(row('SONY_A6')).should('contain.text', 'no longer uses "Backup (restic)"').and('not.contain.text', 'sends its files nowhere until you pick a destination');
    cy.get(row('Body 1')).should('not.contain.text', 'no longer uses');
    cy.contains('li', '3 new cards').should('contain.text', '2 lose a destination or a transform from their rules');
    tick('Backup (restic)').check();
    cy.get(row('SONY_A7')).should('not.contain.text', 'no longer uses');
    cy.contains('li', '3 new cards').should('not.contain.text', 'a destination or a transform');
  });

  it('says on a card that moves or deletes after import what happens to its files, starts it unticked, and counts such cards in the folded line', () => {
    const ftp = card({ id: 'drop-ftp', nickname: 'Camera FTP', rules: { after_import: 'delete' }, ticked: false });
    const done = card({ id: 'drop-done', nickname: 'Phone drop', rules: { exporters: ['restic'], after_import: 'move' }, ticked: false });
    mountList({ ...LIST, cards: [A7, ftp, done] });
    cy.contains('li', '3 new cards').should('contain.text', '2 move or delete their files after import');
    cy.contains('li', '3 new cards').find('input[type=checkbox]').first().should('have.prop', 'indeterminate', true);
    cy.contains('summary', 'See the cards').click();
    cy.get(row('Camera FTP')).should('contain.text', 'deletes its files from the drop folder after import');
    cy.get(row('Phone drop')).should('contain.text', 'moves its files to the done folder after import');
    cy.get(row('SONY_A7')).should('not.contain.text', 'after import');
    tick('Camera FTP').should('not.be.checked');
    tick('SONY_A7').should('be.checked');
    loadButton('Load 5 items and 1 card').should('be.enabled');
    tick('Camera FTP').check();
    loadButton('Load 5 items and 2 cards').should('be.enabled');
    cy.get(row('Camera FTP')).should('contain.text', 'deletes its files from the drop folder after import');
  });

  it('says the folded line’s count in the singular, and keeps the count of the names taken out apart', () => {
    const ftp = card({ id: 'drop-ftp', nickname: 'Camera FTP', rules: { after_import: 'delete' }, ticked: false });
    mountList({ ...LIST, cards: [A7, ftp] });
    cy.contains('li', '2 new cards').should('contain.text', '1 moves or deletes its files after import').and('not.contain.text', 'a destination or a transform');
    cy.contains('summary', 'See the cards').click();
    tick('Backup (restic)').uncheck();
    cy.contains('li', '2 new cards').should('contain.text', '1 loses a destination or a transform from its rules').and('contain.text', '1 moves or deletes its files after import');
  });

  it('says on a source that deletes after import what happens to its files, and does not tick it', () => {
    const drop = item({
      list: 'sources',
      id: 'drop-ftp',
      name: 'Camera FTP',
      type: 'drop',
      ticked: false,
      notes: ['deletes its files from the drop folder after import'],
      values: { dir: '/srv/ftp', after_import: 'delete' },
    });
    mountList({ ...LIST, items: [drop], cards: [] });
    cy.get(row('Camera FTP')).should('contain.text', 'deletes its files from the drop folder after import');
    tick('Camera FTP').should('not.be.checked').and('be.enabled');
    loadButton('Load 0 items and 0 cards').should('be.disabled');
    tick('Camera FTP').check();
    loadButton('Load 1 item and 0 cards').should('be.enabled');
  });

  it('says that an item whose network folder was not looked for comes in switched off', () => {
    const share = item({
      list: 'exporters',
      id: 'share',
      name: 'Photo share',
      notes: ['comes in switched off: \\\\nas\\photos is a network folder, which AIM did not look for (switch it on in Settings)'],
      values: { root: '\\\\nas\\photos' },
    });
    mountList({ ...LIST, items: [share], cards: [] });
    cy.get(row('Photo share')).should('contain.text', 'is a network folder, which AIM did not look for (switch it on in Settings)');
    tick('Photo share').should('be.checked');
  });

  it('counts a destination that is here already, so a card’s name for it stays', () => {
    mountList();
    cy.contains('summary', 'See the cards').click();
    tick('Backup (restic)').uncheck();
    cy.get(row('SONY_A6')).should('contain.text', 'no longer uses "Backup (restic)"').and('not.contain.text', 'old-here');
  });

  it('shows the list’s own words on a card that cannot come in', () => {
    const bad = card({ id: 'BAD', nickname: 'Bad card', mark: 'cannot_come_in', tickable: false, ticked: false, notes: ['cannot come in: rules refused'] });
    mountList({ ...LIST, cards: [A7, bad] });
    cy.get(row('Bad card')).should('contain.text', 'cannot come in: rules refused');
    cy.get(row('Bad card')).find('input[type=checkbox]').should('not.exist');
  });

  it('puts what the checks found on no item above the items, and will not load while any is there', () => {
    mountList({ ...LIST, errors: ['Poll interval must be at least 1'] });
    cy.contains("This machine's settings do not pass their checks; fix them on the Settings page, then load the file again:").should('be.visible');
    cy.contains('li', 'Poll interval must be at least 1').should('be.visible');
    loadButton('Load 5 items and 3 cards').should('be.disabled');
  });
});

describe('<LoadSettingsFile> loading', () => {
  it('posts the file, the revision, exactly the ticked keys and the typed keys, then shows what came in, what came in switched off and what was left out', () => {
    cy.intercept(APPLY, { body: APPLIED }).as('apply');
    mountList();
    cy.get(row('Immich (home)')).contains('label', 'API key').find('input').type('the key');
    tick('Immich (home)').check();
    tick('Backup (restic)').uncheck();
    cy.contains('li', 'General settings').find('input[type=checkbox]').check();
    cy.contains('summary', 'See the cards').click();
    tick('Body 1').uncheck();
    loadButton('Load 6 items and 2 cards').click();
    cy.wait('@apply').its('request.body').should('deep.equal', {
      file: FILE,
      revision: 7,
      ticked: {
        items: ['exporters:immich-home', 'exporters:nas', 'transforms:heic', 'notifiers:ntfy', 'sources:wifi'],
        general: true,
        cards: ['A7', 'A6'],
      },
      keys: { 'exporters:immich-home': { api_key: 'the key' } },
    });
    cy.contains('h4', 'Came in').should('be.visible');
    cy.contains('h4', 'Came in switched off').should('be.visible');
    cy.contains('h4', 'Left out').should('be.visible');
    cy.contains('li', 'Backup (restic)').should('exist');
    cy.contains('li', 'General').should('exist');
    cy.contains('li', '3 cards').should('exist');
    cy.contains('li', 'NAS folder: root is not on this machine').should('be.visible');
    cy.contains('li', 'Card reader: not on this system').should('be.visible');
    cy.contains('li', 'SONY_A7: no longer uses "Backup (restic)"').should('be.visible');
    cy.get('@loaded').should('have.been.calledOnce');
    cy.contains('h4', 'Destinations').should('not.exist');
    // The Load button went with the list: the focus is on the line that says it is done.
    cy.focused().should('have.text', 'Settings loaded.');
    cy.contains('dialog button', 'Close').click();
    cy.get('@close').should('have.been.calledOnce');
  });

  it('sends the password of a locked file with the apply, and holds no password box once it has moved on', () => {
    cy.intercept(READ, (req) => {
      if ((req.body as { password?: string }).password === 'right one') req.reply({ body: OPENED });
      else req.reply({ statusCode: 400, body: { error: 'password' } });
    }).as('read');
    cy.intercept(APPLY, { body: APPLIED }).as('apply');
    mountWindow();
    chooseFile(LOCKED);
    cy.contains('label', 'Password').find('input').type('right one');
    cy.contains('button', 'Read the file').click();
    cy.contains('h4', 'Destinations').should('be.visible');
    loadButton('Load 5 items and 3 cards').click();
    cy.wait('@apply').its('request.body.password').should('equal', 'right one');
    cy.contains('h4', 'Came in').should('be.visible');
    cy.get('input[type=password]').should('not.exist');
  });

  it('says what the cards came to when they were not written, with the server’s message', () => {
    const message = 'The settings came in; the cards did not. Load the file again for the cards.';
    cy.intercept(APPLY, { body: { ...APPLIED, cards: { written: false, count: 3 }, message } }).as('apply');
    mountList();
    loadButton('Load 5 items and 3 cards').click();
    cy.get('[role=alert]').should('contain.text', message);
    cy.contains('li', '3 cards').should('not.exist');
  });

  it('shows the new list, with the line that says the settings changed, when the answer is stale, and keeps the ticks it still has', () => {
    const fresh: FileList = { ...LIST, revision: 9, items: LIST.items.filter((one) => one.id !== 'restic') };
    cy.intercept(APPLY, { statusCode: 409, body: { error: 'stale', list: fresh } }).as('apply');
    mountList();
    tick('Old destination').check();
    tick('NAS folder').uncheck();
    loadButton('Load 5 items and 3 cards').click();
    cy.wait('@apply');
    cy.contains('The settings changed meanwhile; here is the list again').scrollIntoView().should('be.visible');
    cy.focused().should('have.text', 'The settings changed meanwhile; here is the list again');
    cy.get(row('Backup (restic)')).should('not.exist');
    tick('Old destination').should('be.checked');
    tick('NAS folder').should('not.be.checked');
    tick('HEIC to JPEG').should('be.checked');
    // The stored settings changed under the window: the page is told, so it reads them again.
    cy.get('@loaded').should('have.been.calledOnce');
    cy.intercept(APPLY, { body: APPLIED }).as('again');
    loadButton('Load 4 items and 3 cards').click();
    cy.wait('@again').its('request.body.revision').should('equal', 9);
  });

  it('shows each reason the checks gave on its row as "cannot come in", and the rest above the items, with nothing loaded', () => {
    cy.intercept(APPLY, {
      statusCode: 400,
      body: {
        error: 'validation',
        items: [{ key: 'exporters:nas', errors: ['Root is not a folder', 'Root is empty'] }],
        cards: [{ id: 'A7', errors: ['rules refused'] }],
        errors: [{ path: 'exporters.0.name', message: 'Destination name is empty' }],
      },
    }).as('apply');
    mountList();
    cy.contains('summary', 'See the cards').click();
    loadButton('Load 5 items and 3 cards').click();
    cy.wait('@apply');
    cy.get(row('NAS folder')).should('contain.text', 'cannot come in: Root is not a folder').and('contain.text', 'cannot come in: Root is empty');
    cy.get(row('SONY_A7')).should('contain.text', 'cannot come in: rules refused');
    cy.contains("This machine's settings do not pass their checks; fix them on the Settings page, then load the file again:").scrollIntoView().should('be.visible');
    cy.contains('li', 'Destination name is empty').should('be.visible');
    // The error is on this machine's own settings: nothing here can be unticked to put it right, so Load waits for the file to be read again.
    loadButton('Load 5 items and 3 cards').should('be.disabled');
    cy.contains('Nothing was loaded').scrollIntoView().should('be.visible');
    cy.focused().should('have.text', 'Nothing was loaded.');
    cy.get('@loaded').should('not.have.been.called');
    cy.contains('h4', 'Came in').should('not.exist');
  });

  it('shows a refusal of the general settings on their row, which load again once they are unticked', () => {
    cy.intercept(APPLY, {
      statusCode: 400,
      body: { error: 'validation', items: [{ key: 'general', errors: ['Thumbnail size is too small'] }], cards: [], errors: [] },
    }).as('apply');
    mountList();
    cy.contains('li', 'General settings').find('input[type=checkbox]').check();
    loadButton('Load 6 items and 3 cards').click();
    cy.wait('@apply');
    cy.contains('li', 'General settings').should('contain.text', 'cannot come in: Thumbnail size is too small');
    cy.contains("This machine's settings do not pass their checks").should('not.exist');
    cy.contains('Nothing was loaded').scrollIntoView().should('be.visible');
    cy.contains('li', 'General settings').find('input[type=checkbox]').uncheck();
    cy.intercept(APPLY, { body: APPLIED }).as('again');
    loadButton('Load 5 items and 3 cards').should('be.enabled').click();
    cy.wait('@again').its('request.body.ticked.general').should('equal', false);
    cy.contains('h4', 'Came in').should('be.visible');
  });

  it('shows why a load could not be made when the service did not answer, and keeps the list', () => {
    cy.intercept(APPLY, { statusCode: 503, body: { error: 'Import service restarting' } }).as('apply');
    mountList();
    loadButton('Load 5 items and 3 cards').click();
    cy.get('[role=alert]').should('contain.text', 'Import service restarting');
    cy.focused().should('have.attr', 'role', 'alert');
    cy.get(row('NAS folder')).scrollIntoView().should('be.visible');
    loadButton('Load 5 items and 3 cards').should('be.enabled');
  });

  it('cannot be closed while a load runs: Cancel is off, Escape does nothing, and the result is shown', () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    cy.intercept(APPLY, (req) => gate.then(() => req.reply({ body: APPLIED }))).as('apply');
    mountList();
    loadButton('Load 5 items and 3 cards').click();
    cy.contains('dialog button', 'Cancel').should('be.disabled');
    pressEscape();
    pressEscape();
    cy.get('dialog[open]').should('be.visible');
    cy.get('@close').should('not.have.been.called');
    cy.then(() => release());
    cy.wait('@apply');
    cy.contains('h4', 'Came in').should('be.visible');
    cy.get('dialog[open]').should('be.visible');
    // Once it is done the window closes as it always did.
    pressEscape();
    cy.get('@close').should('have.been.calledOnce');
  });

  it('closes on Cancel without sending anything', () => {
    cy.intercept(APPLY, { body: APPLIED }).as('apply');
    mountList();
    cy.contains('dialog button', 'Cancel').click();
    cy.get('@close').should('have.been.calledOnce');
    cy.get('@apply.all').should('have.length', 0);
  });

  for (const scheme of ['light', 'dark'] as const) {
    it(`passes axe on the password step, with a wrong password, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      cy.intercept(READ, (req) => {
        if ((req.body as { password?: string }).password === undefined) req.reply({ statusCode: 400, body: { error: 'password' } });
        else req.reply({ statusCode: 400, body: { error: 'locked', message: 'Wrong password, or the file is damaged' } });
      }).as('read');
      mountWindow();
      chooseFile(LOCKED);
      cy.contains('This file is locked').should('be.visible');
      cy.checkA11y();
      cy.contains('label', 'Password').find('input').type('wrong one');
      cy.contains('button', 'Read the file').click();
      cy.get('[role=alert]').should('contain.text', 'Wrong password, or the file is damaged');
      cy.checkA11y();
    });

    it(`passes axe with a file that cannot be read, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      cy.intercept(READ, { statusCode: 400, body: { error: 'file', message: 'This is not an AIM settings file' } }).as('read');
      mountWindow();
      chooseFile('not json');
      cy.get('[role=alert]').should('contain.text', 'This is not an AIM settings file');
      cy.checkA11y();
    });

    it(`passes axe with a refused load, with the line that settings changed, and with a load that failed, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      cy.intercept(APPLY, {
        statusCode: 400,
        body: { error: 'validation', items: [{ key: 'exporters:nas', errors: ['Root is not a folder'] }], cards: [{ id: 'A7', errors: ['rules refused'] }], errors: [{ path: 'exporters.0.name', message: 'Destination name is empty' }] },
      }).as('apply');
      mountList();
      cy.contains('summary', 'See the cards').click();
      loadButton('Load 5 items and 3 cards').click();
      cy.contains('Nothing was loaded').scrollIntoView().should('be.visible');
      cy.checkA11y();
    });

    it(`passes axe with the new list after the settings changed meanwhile, and with a load that failed, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      cy.intercept(APPLY, { statusCode: 409, body: { error: 'stale', list: { ...LIST, revision: 9 } } }).as('apply');
      mountList();
      loadButton('Load 5 items and 3 cards').click();
      cy.contains('The settings changed meanwhile; here is the list again').scrollIntoView().should('be.visible');
      cy.checkA11y();
      cy.intercept(APPLY, { statusCode: 503, body: { error: 'Import service restarting' } }).as('down');
      loadButton('Load 5 items and 3 cards').click();
      cy.get('[role=alert]').should('contain.text', 'Import service restarting');
      cy.checkA11y();
    });

    it(`passes axe with the list, and with what came in, ${scheme}`, () => {
      cy.emulateColorScheme(scheme);
      cy.intercept(APPLY, { body: APPLIED }).as('apply');
      mountList();
      cy.contains('summary', 'See the cards').click();
      cy.get(row('Immich (home)')).contains('summary', 'See details').click();
      cy.checkA11y();
      loadButton('Load 5 items and 3 cards').click();
      cy.contains('h4', 'Came in').should('be.visible');
      cy.checkA11y();
    });
  }
});
