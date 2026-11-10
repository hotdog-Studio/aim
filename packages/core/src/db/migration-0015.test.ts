import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0015_sidecar_copies';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0015 is the sixteenth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(15);
});

test('a 0014 database keeps its rows and gains sidecar_copies (one row per sidecar and instance) and an index on job_files.checksum (D1, R745)', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(15, tmp) });
    expect(schemaVersion(db)).toBe(15);
    db.sqlite.prepare("insert into jobs (id, status) values (1, 'success')").run();
    db.sqlite.prepare("insert into job_files (id, job_id, relpath, status, checksum) values (1, 1, 'D/A.JPG', 'imported', 'abc')").run();

    migrateDb(db, { migrationsFolder: firstMigrations(16, tmp) });

    expect(schemaVersion(db)).toBe(16);
    expect(db.sqlite.prepare('select relpath, checksum from job_files').all()).toEqual([{ relpath: 'D/A.JPG', checksum: 'abc' }]);
    expect(db.sqlite.prepare("select name from pragma_table_info('sidecar_copies') order by cid").all()).toEqual(
      ['volume_id', 'relpath', 'size', 'mtime', 'exporter_id', 'job_id', 'copied_at'].map((name) => ({ name })),
    );
    const insert = db.sqlite.prepare("insert into sidecar_copies (volume_id, relpath, size, mtime, exporter_id, job_id) values ('v', 'D/A.xmp', 5, 7, 'nas', 1)");
    insert.run();
    // One row per (sidecar, instance): a second report of the same copy is refused by the key, not duplicated.
    expect(() => insert.run()).toThrow(/UNIQUE|PRIMARY/);
    expect(db.sqlite.prepare("select name from pragma_index_list('job_files') order by name").all().map((r) => (r as { name: string }).name)).toContain('ix_job_files_checksum');
  } finally {
    db.sqlite.close();
  }
});
