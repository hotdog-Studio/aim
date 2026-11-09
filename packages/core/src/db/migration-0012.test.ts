import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0012_settings_revision';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0012 is the thirteenth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(12);
});

test('a 0011 database gains settings.revision, 0 on the row it already has', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(12, tmp) });
    expect(schemaVersion(db)).toBe(12);
    db.sqlite.prepare("insert into settings (key, value) values ('app', '{\"general\":{}}')").run();

    migrateDb(db, { migrationsFolder: firstMigrations(13, tmp) });

    expect(schemaVersion(db)).toBe(13);
    expect(db.sqlite.prepare('select key, value, revision from settings').all()).toEqual([{ key: 'app', value: '{"general":{}}', revision: 0 }]);
    expect(db.sqlite.prepare("select type, \"notnull\", dflt_value from pragma_table_info('settings') where name = 'revision'").get()).toEqual({
      type: 'INTEGER',
      notnull: 1,
      dflt_value: '0',
    });
  } finally {
    db.sqlite.close();
  }
});
