import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { coreMigrationsFolder, migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0004_volumes_source_state';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function readJournal(): { entries: Array<{ tag: string }> } {
  return JSON.parse(fs.readFileSync(path.join(coreMigrationsFolder(), 'meta', '_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string }>;
  };
}

/** A copy of the migrations folder with only its first `count` entries: it migrates a database to version `count`. */
function firstMigrations(count: number): string {
  const full = coreMigrationsFolder();
  const journal = readJournal();
  const folder = path.join(tmp, `first-${count}`);
  fs.mkdirSync(path.join(folder, 'meta'), { recursive: true });
  const entries = journal.entries.slice(0, count);
  for (const { tag } of entries) fs.copyFileSync(path.join(full, `${tag}.sql`), path.join(folder, `${tag}.sql`));
  fs.writeFileSync(path.join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
  return folder;
}

test('migration 0004 is the fifth entry of the journal', () => {
  expect(readJournal().entries.map((e) => e.tag).indexOf(TAG)).toBe(4);
});

test('a 0003 database gains volumes.source_state, NULL on the rows it already has, and is at version 5', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(4) });
    expect(schemaVersion(db)).toBe(4);
    db.sqlite.prepare("insert into volumes (id, label, nickname) values ('v1', 'CARD_A', 'Card A'), ('drop-phone', 'phone', null)").run();

    migrateDb(db, { migrationsFolder: firstMigrations(5) });

    expect(schemaVersion(db)).toBe(5);
    expect(db.sqlite.prepare('select id, label, nickname, source_state from volumes order by id').all()).toEqual([
      { id: 'drop-phone', label: 'phone', nickname: null, source_state: null },
      { id: 'v1', label: 'CARD_A', nickname: 'Card A', source_state: null },
    ]);
  } finally {
    db.sqlite.close();
  }
});

test('volumes.source_state is a nullable TEXT column with no default', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(
    db.sqlite.prepare("select type, \"notnull\", dflt_value from pragma_table_info('volumes') where name = 'source_state'").all(),
  ).toEqual([{ type: 'TEXT', notnull: 0, dflt_value: null }]);
});
