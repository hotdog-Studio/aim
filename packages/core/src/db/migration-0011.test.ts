import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0011_job_files_merged_head';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0011 is the twelfth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(11);
});

test('a 0010 database gains job_files.merged_head, null on the rows it already has', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(11, tmp) });
    expect(schemaVersion(db)).toBe(11);
    db.sqlite.prepare("insert into jobs (id, status) values (1, 'partial')").run();
    db.sqlite.prepare("insert into job_files (job_id, relpath, status, reason, error) values (1, 'D/B.JPG', 'skipped', 'merged', 'D/A.hdr.jpg (hdr)')").run();

    migrateDb(db, { migrationsFolder: firstMigrations(12, tmp) });

    expect(schemaVersion(db)).toBe(12);
    expect(db.sqlite.prepare('select relpath, merged_head from job_files').all()).toEqual([{ relpath: 'D/B.JPG', merged_head: null }]);
    expect(db.sqlite.prepare("select type, \"notnull\", dflt_value from pragma_table_info('job_files') where name = 'merged_head'").get()).toEqual({
      type: 'TEXT',
      notnull: 0,
      dflt_value: null,
    });
  } finally {
    db.sqlite.close();
  }
});
