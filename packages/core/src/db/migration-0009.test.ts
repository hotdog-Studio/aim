import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0009_imported_files_checksum_body';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0009 is the tenth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(9);
});

test('a 0008 database gains imported_files.checksum and body, null on the rows it already has', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(9, tmp) });
    expect(schemaVersion(db)).toBe(9);
    db.sqlite
      .prepare("insert into imported_files (volume_id, relpath, size, mtime, job_id) values ('v1', 'DCIM/A.JPG', 4, 5, 1)")
      .run();

    migrateDb(db, { migrationsFolder: firstMigrations(10, tmp) });

    expect(schemaVersion(db)).toBe(10);
    expect(db.sqlite.prepare('select relpath, checksum, body from imported_files').all()).toEqual([
      { relpath: 'DCIM/A.JPG', checksum: null, body: null },
    ]);
  } finally {
    db.sqlite.close();
  }
});

test('checksum and body are nullable TEXT columns with no default', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(
    db.sqlite
      .prepare("select name, type, \"notnull\", dflt_value from pragma_table_info('imported_files') where name in ('checksum', 'body') order by name")
      .all(),
  ).toEqual([
    { name: 'body', type: 'TEXT', notnull: 0, dflt_value: null },
    { name: 'checksum', type: 'TEXT', notnull: 0, dflt_value: null },
  ]);
});

test('imported_files has an index on (body, size) that a same-body, same-size lookup uses', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  const columns = db.sqlite.prepare("select name from pragma_index_info('ix_imported_files_body_size') order by seqno").all();
  expect(columns).toEqual([{ name: 'body' }, { name: 'size' }]);
  const plan = db.sqlite
    .prepare("explain query plan select relpath from imported_files where body = 'a' and size = 1 and checksum is not null")
    .all() as Array<{ detail: string }>;
  expect(plan.map((p) => p.detail).join('\n')).toContain('ix_imported_files_body_size');
});
