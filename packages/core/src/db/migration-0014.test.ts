import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0014_export_results_variant';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0014 is the fifteenth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(14);
});

test('a 0013 database gains export_results.variant, null on the rows it already has', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(14, tmp) });
    expect(schemaVersion(db)).toBe(14);
    db.sqlite.prepare("insert into jobs (id, status) values (1, 'success')").run();
    db.sqlite.prepare("insert into job_files (id, job_id, relpath, status) values (1, 1, 'D/A.JPG', 'imported')").run();
    db.sqlite
      .prepare("insert into export_results (job_id, file_rowid, exporter_id, status, location) values (1, 1, 'nas', 'done', 'proxy:/nas/A.mp4')")
      .run();

    migrateDb(db, { migrationsFolder: firstMigrations(15, tmp) });

    expect(schemaVersion(db)).toBe(15);
    expect(db.sqlite.prepare('select exporter_id, location, variant from export_results').all()).toEqual([
      { exporter_id: 'nas', location: 'proxy:/nas/A.mp4', variant: null },
    ]);
    expect(db.sqlite.prepare("select type, \"notnull\", dflt_value from pragma_table_info('export_results') where name = 'variant'").get()).toEqual({
      type: 'TEXT',
      notnull: 0,
      dflt_value: null,
    });
  } finally {
    db.sqlite.close();
  }
});
