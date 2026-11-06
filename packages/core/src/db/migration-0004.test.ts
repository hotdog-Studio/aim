import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0004_volumes_source_state';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0004 is the fifth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(4);
});

test('a 0003 database gains volumes.source_state, NULL on the rows it already has, and is at version 5', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(4, tmp) });
    expect(schemaVersion(db)).toBe(4);
    db.sqlite.prepare("insert into volumes (id, label, nickname) values ('v1', 'CARD_A', 'Card A'), ('drop-phone', 'phone', null)").run();

    migrateDb(db, { migrationsFolder: firstMigrations(5, tmp) });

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
