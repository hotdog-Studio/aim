import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0017_jobs_autoincrement';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0017 is the eighteenth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(17);
});

test('before it a removed newest job gives its id to the next one; after it the id is never given again', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(17, tmp) });
    expect(schemaVersion(db)).toBe(17);
    db.sqlite.prepare("insert into jobs (id, volume_id, status) values (7, 'fake-a', 'success')").run();
    db.sqlite.prepare("insert into jobs (volume_id, status) values ('fake-a', 'success')").run();
    db.sqlite.prepare('delete from jobs where id = 8').run();
    // The control: without AUTOINCREMENT, SQLite hands out the removed id again.
    expect(db.sqlite.prepare("insert into jobs (volume_id, status) values ('fake-a', 'queued')").run().lastInsertRowid).toBe(8);
    db.sqlite.prepare('delete from jobs where id = 8').run();

    migrateDb(db);

    expect(schemaVersion(db)).toBe(18);
    // The rows survive, and the counter starts from the highest id they have.
    expect(db.sqlite.prepare('select id, volume_id, status from jobs order by id').all()).toEqual([{ id: 7, volume_id: 'fake-a', status: 'success' }]);
    const first = db.sqlite.prepare("insert into jobs (volume_id, status) values ('fake-a', 'queued')").run().lastInsertRowid;
    expect(first).toBe(8);
    db.sqlite.prepare('delete from jobs where id = 8').run();
    expect(db.sqlite.prepare("insert into jobs (volume_id, status) values ('fake-a', 'queued')").run().lastInsertRowid).toBe(9);
    expect(db.sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    db.sqlite.close();
  }
});

test('job_files still answers to its job after the table was rebuilt, and the newest-first index is kept', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db);
    expect(db.sqlite.prepare("select \"table\", \"from\" from pragma_foreign_key_list('job_files')").all()).toEqual([{ table: 'jobs', from: 'job_id' }]);
    expect(db.sqlite.prepare("select sql from sqlite_master where name = 'ix_jobs_started'").get()).toEqual({
      sql: 'CREATE INDEX `ix_jobs_started` ON `jobs` ("started_at" DESC)',
    });
    expect(() => db.sqlite.prepare("insert into job_files (job_id, relpath, status) values (99, 'X', 'done')").run()).toThrow(/FOREIGN KEY/);
  } finally {
    db.sqlite.close();
  }
});
