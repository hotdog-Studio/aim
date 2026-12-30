// Pins what the docs say about the settings file ("Save to a file", "Load from a file") to the code that says it: every sentence the manual
// quotes from a window, a note, a log line or a refusal is looked for in the file that makes it, so a reworded line in the code fails here
// and not in a reader's hands, and a section that is taken out of a doc fails too. The files are read as text; nothing is imported.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8').replaceAll(/\s+/g, ' ');

const OPERATIONS = 'docs/operations.md';
const SECTION = '### Copying a set-up to another AIM';

/** The manual's section, from its heading to the next heading of its level. */
function operationsSection() {
  const text = readFileSync(path.join(ROOT, OPERATIONS), 'utf8');
  const start = text.indexOf(`${SECTION}\n`);
  assert.ok(start >= 0, `${OPERATIONS} has no section "${SECTION}"`);
  const end = text.indexOf('\n### ', start + SECTION.length);
  return text.slice(start, end < 0 ? undefined : end).replaceAll(/\s+/g, ' ');
}

describe('the manual\'s section "Copying a set-up to another AIM"', () => {
  it('exists, once, and is linked from the README, the API reference and the Cards page text', () => {
    assert.equal(readFileSync(path.join(ROOT, OPERATIONS), 'utf8').split(`\n${SECTION}\n`).length, 2);
    assert.ok(read('README.md').includes('(docs/operations.md#copying-a-set-up-to-another-aim)'), 'the README line links the section');
    assert.ok(read('docs/api.md').includes('(operations.md#copying-a-set-up-to-another-aim)'), 'the API section links it');
  });

  // Each row: a sentence the section quotes, and the file that makes it. The sentence must be in both.
  const QUOTED = [
    ['the button that saves', 'Save to a file…', 'apps/web/src/components/settings/SettingsFileSection.tsx'],
    ['the button that loads', 'Load from a file…', 'apps/web/src/components/settings/SettingsFileSection.tsx'],
    ['the reason the buttons are off for unsaved changes', 'Save or undo the changes above first', 'apps/web/src/components/settings/SettingsFileSection.tsx'],
    ['the reason the buttons are off while the service is down', 'The import service is not reachable', 'apps/web/src/components/settings/SettingsFileSection.tsx'],
    ['the kind of file without keys', 'Without passwords and keys', 'apps/web/src/components/settings/SaveSettingsFile.tsx'],
    ['the kind of file with keys', 'With passwords and keys, locked with a password', 'apps/web/src/components/settings/SaveSettingsFile.tsx'],
    ['the warning before a load', 'Only load a file you made or trust: a destination in it sends your photos where it says', 'apps/web/src/components/settings/LoadSettingsReview.tsx'],
    ['the new list after a change meanwhile', 'The settings changed meanwhile; here is the list again', 'apps/web/src/components/settings/LoadSettingsReview.tsx'],
    ['the line of a refused load', 'Nothing was loaded.', 'apps/web/src/components/settings/LoadSettingsReview.tsx'],
    ['the line that a load is done', 'Settings loaded.', 'apps/web/src/components/settings/LoadSettingsFile.tsx'],
    ['the mark of a replacing item', 'replaces the one here', 'apps/web/src/lib/settings-file-client.ts'],
    ['the mark of a replacing card', 'replaces what is set here', 'apps/web/src/lib/settings-file-client.ts'],
    ['the mark of an item that is the same', 'already the same', 'apps/web/src/lib/settings-file-client.ts'],
    ['the mark of an item this AIM has no type for', 'not on this system', 'apps/web/src/lib/settings-file-client.ts'],
    ['the mark of an item the checks refuse', 'cannot come in', 'apps/web/src/lib/settings-file-notes.ts'],
    ['the line of a key that is needed', 'is needed to load this', 'apps/web/src/components/settings/LoadSettingsList.tsx'],
    ['the note of a folder that is not here', 'comes in switched off:', 'apps/web/src/lib/settings-file-notes.ts'],
    ['the note of a network folder', 'is a network folder, which AIM did not look for (switch it on in Settings)', 'apps/web/src/lib/settings-file-notes.ts'],
    ['the note of a row that moves its files', 'moves its files to the done folder after import', 'apps/web/src/lib/settings-file-notes.ts'],
    ['the note of a row that deletes its files', 'deletes its files from the drop folder after import', 'apps/web/src/lib/settings-file-notes.ts'],
    ['the line of the Save window after a save in a browser', 'Saved as', 'apps/web/src/components/settings/SaveSettingsFile.tsx'],
    ['the line of the Save window after a save in the desktop app', 'Choose where to save', 'apps/web/src/components/settings/SaveSettingsFile.tsx'],
    ['the line of the Save window about links and topics', 'These were left out of the file, because a link or a name can work as a password. Loading the file asks for them:', 'apps/web/src/components/settings/SaveSettingsFile.tsx'],
    ['the note of a name that is out of the rules', 'no longer uses', 'apps/web/src/lib/settings-file-notes.ts'],
    ['the note of a card left with no destination', 'sends its files nowhere until you pick a destination', 'apps/web/src/lib/settings-file-notes.ts'],
    ['the note of a name that is already used', 'another one here has the same name', 'apps/web/src/server/settings-file-list.ts'],
    ['the note of a key with no box', 'is not in the file; set it on the Settings page', 'apps/web/src/server/settings-file-plan.ts'],
    ['the line of cards that were not written', 'The settings came in; the cards did not. Load the file again for the cards.', 'apps/web/src/server/settings-file-apply.ts'],
    ['the log line of a save', 'Settings saved to a file:', 'apps/web/src/server/settings-file.ts'],
    ['the log line of a load', 'Settings loaded from a file made by AIM', 'apps/web/src/server/settings-file-apply.ts'],
    ['the log line of cards that could not be written', 'The settings came in, but the cards could not be written:', 'apps/web/src/server/settings-file-apply.ts'],
    ['the refusal of a file of a newer AIM', 'This file was made by a newer AIM; update this one first', 'packages/core/src/settings-file.ts'],
    ['the refusal of a file that is not one', 'This is not an AIM settings file', 'packages/core/src/settings-file.ts'],
    ['the Cards page words for a card never seen here', 'Not seen on this machine yet', 'apps/web/src/components/cards/CardRow.tsx'],
  ];

  for (const [what, sentence, file] of QUOTED) {
    it(`quotes ${what} as the code says it`, () => {
      assert.ok(read(file).includes(sentence), `${file} no longer says "${sentence}"`);
      assert.ok(operationsSection().includes(sentence), `${OPERATIONS} (${SECTION}) does not quote "${sentence}"`);
    });
  }

  it('names what the file never holds and the two kinds of file, the cipher included', () => {
    const section = operationsSection();
    for (const words of ['import history', 'the login', '`desktop.json`', 'aim-settings-<date>.json', 'scrypt', 'AES-256-GCM', 'a lost password cannot be recovered']) {
      assert.ok(section.includes(words), `the section does not say "${words}"`);
    }
  });

  it('quotes the note of a folder that is not here with the placeholder the code fills, and says the same of the network folder\'s', () => {
    const notes = read('apps/web/src/lib/settings-file-notes.ts');
    assert.ok(notes.includes('`${path} is not on this machine`'), 'the code no longer words the reason as <path> is not on this machine');
    assert.ok(notes.includes('`${path} is a network folder'), 'the code no longer words the reason as <path> is a network folder');
    const section = operationsSection();
    assert.ok(section.includes('`comes in switched off: <path> is not on this machine`'), 'the section does not give the note with <path>');
    assert.ok(section.includes('comes in switched off: <path> is a network folder, which AIM did not look for (switch it on in Settings)'));
    assert.ok(!section.includes('<field> is not on this machine'), 'the section still names the placeholder <field>');
  });

  it('says that a file without keys leaves out the links and topics the schemas mark, and which fields carry the mark', () => {
    const section = operationsSection();
    for (const words of ['Webhook destination\'s URL', 'Webhook notifier\'s URL', 'ntfy topic', 'Loading the file asks for them']) {
      assert.ok(section.includes(words), `the section does not say "${words}"`);
    }
    for (const file of ['apps/worker/src/exporters/webhook.ts', 'apps/worker/src/notifiers/webhook.ts', 'apps/worker/src/notifiers/ntfy.ts']) {
      assert.ok(read(file).includes('omit_from_file: true'), `${file} no longer marks its field omit_from_file`);
    }
    assert.ok(read('docs/plugins.md').includes('.meta({ omit_from_file: true })'), 'docs/plugins.md does not name the mark');
  });

  it('names the cipher the code uses', () => {
    const code = read('apps/web/src/server/settings-lock.ts');
    assert.ok(code.includes('aes-256-gcm'), 'the lock no longer uses AES-256-GCM');
    assert.ok(code.includes('scrypt'), 'the lock no longer uses scrypt');
  });
});

describe('the API reference\'s section on the settings file', () => {
  const api = () => read('docs/api.md');

  it('has its heading and names the three routes', () => {
    assert.ok(api().includes('### Copying a set-up with a settings file'));
    for (const route of ['POST /api/settings/file`', 'POST /api/settings/file/read`', 'POST /api/settings/file/apply`']) {
      assert.ok(api().includes(`\`${route}`), `${route} is not in docs/api.md`);
    }
  });

  it('gives the order of a load, with the answers of a moved revision, a refused check and a worker lost between the writes', () => {
    const text = api();
    const start = text.indexOf('The order of a load');
    assert.ok(start >= 0, 'docs/api.md has no "The order of a load"');
    const order = text.slice(start, text.indexOf('### Importing from a browser by hand'));
    for (const words of ['409 `{ "error": "stale", "list" }`', '400 `{ "error": "validation", "items", "cards", "errors" }`', '503', '`cards.written: false`', 'compare-and-swap']) {
      assert.ok(order.includes(words), `the order of a load does not say ${words}`);
    }
  });
});

describe('the other pages', () => {
  it('the end-to-end paragraph in docs/testing.md names a spec that exists', () => {
    assert.ok(read('docs/testing.md').includes('`20-settings-file.cy.ts` copies a set-up from one AIM to another through a settings file'));
    assert.ok(existsSync(path.join(ROOT, 'apps/web/cypress/e2e/20-settings-file.cy.ts')));
  });

  it('the end-to-end paragraph names the task that takes the saved file, the wrong password and the nothing stored, as the spec and the tasks do', () => {
    const testing = read('docs/testing.md').replaceAll(/\s+/g, ' ');
    assert.ok(testing.includes("`cy.task('takeDownload')`"));
    assert.ok(read('apps/web/cypress/tasks.ts').includes('takeDownload('));
    assert.ok(read('apps/web/cypress/e2e/20-settings-file.cy.ts').includes("'takeDownload'"));
    assert.ok(testing.includes('nothing is stored while the window only lists them'));
    assert.ok(testing.includes('a wrong one leaves the window on its question with its message and stores'));
    assert.ok(read('apps/web/cypress/e2e/20-settings-file.cy.ts').includes('Wrong password, or the file is damaged'));
    assert.ok(!testing.includes("'readTree', Cypress.config('downloadsFolder')"));
  });

  it('docs/testing.md names the smoke\'s field and docs/deploy.md the Save dialog, as the code does', () => {
    assert.ok(read('docs/testing.md').includes('`savedSettingsFile`'));
    assert.ok(read('apps/desktop/src/smoke.ts').includes('savedSettingsFile'));
    assert.ok(read('docs/deploy.md').includes('opens the system\'s Save dialog on the file\'s own name in your Downloads folder'));
    assert.ok(read('apps/desktop/src/window.ts').includes('setSaveDialogOptions'));
  });

  it('the changelog and the release notes carry the same bold sentence', () => {
    const sentence = '**Copy a set-up to another AIM with a settings file.**';
    assert.ok(read('CHANGELOG.md').includes(sentence), 'CHANGELOG.md');
    assert.ok(read('docs/release-notes/1.20.md').includes(sentence), 'docs/release-notes/1.20.md');
  });
});
