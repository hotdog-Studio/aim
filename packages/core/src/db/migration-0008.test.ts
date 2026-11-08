import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0008_job_files_support';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0008 is the ninth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(8);
});

test('a 0007 database gains job_files.support, null on the rows it already has', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(8, tmp) });
    expect(schemaVersion(db)).toBe(8);
    db.sqlite.prepare("insert into volumes (id, label, source_state) values ('v1', 'A', '{}')").run();
    db.sqlite.prepare("insert into jobs (volume_id, status) values ('v1', 'success')").run();
    db.sqlite
      .prepare("insert into job_files (job_id, relpath, size, mtime, status, reason) values (1, 'DCIM/LASTCLIP.TXT', 4, 5, 'ignored', 'support')")
      .run();

    migrateDb(db, { migrationsFolder: firstMigrations(9, tmp) });

    expect(schemaVersion(db)).toBe(9);
    expect(db.sqlite.prepare('select relpath, reason, support from job_files').all()).toEqual([
      { relpath: 'DCIM/LASTCLIP.TXT', reason: 'support', support: null },
    ]);
  } finally {
    db.sqlite.close();
  }
});

test('job_files.support is a nullable INTEGER with no default', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(
    db.sqlite
      .prepare("select type, \"notnull\", dflt_value from pragma_table_info('job_files') where name = 'support'")
      .all(),
  ).toEqual([{ type: 'INTEGER', notnull: 0, dflt_value: null }]);
});
