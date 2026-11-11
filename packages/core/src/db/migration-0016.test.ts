import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0016_sidecar_locations_destinations';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0016 is the seventeenth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(16);
});

test('a 0015 database keeps its rows; export_results gains destination and sidecar_copies gains location, xxh128 and destination, all null on old rows (R869, R870)', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(16, tmp) });
    expect(schemaVersion(db)).toBe(16);
    db.sqlite.prepare("insert into jobs (id, status) values (1, 'success')").run();
    db.sqlite.prepare("insert into job_files (id, job_id, relpath, status) values (1, 1, 'D/A.JPG', 'imported')").run();
    db.sqlite.prepare("insert into export_results (job_id, file_rowid, exporter_id, status, location, variant) values (1, 1, 'nas', 'done', '/nas/A.JPG', '')").run();
    db.sqlite.prepare("insert into sidecar_copies (volume_id, relpath, size, mtime, exporter_id, job_id) values ('v', 'D/A.xmp', 5, 7, 'nas', 1)").run();

    migrateDb(db, { migrationsFolder: firstMigrations(17, tmp) });

    expect(schemaVersion(db)).toBe(17);
    expect(db.sqlite.prepare('select exporter_id, location, destination from export_results').all()).toEqual([{ exporter_id: 'nas', location: '/nas/A.JPG', destination: null }]);
    expect(db.sqlite.prepare('select relpath, exporter_id, location, xxh128, destination from sidecar_copies').all()).toEqual([
      { relpath: 'D/A.xmp', exporter_id: 'nas', location: null, xxh128: null, destination: null },
    ]);
  } finally {
    db.sqlite.close();
  }
});
