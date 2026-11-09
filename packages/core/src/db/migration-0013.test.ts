import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0013_jobs_volume_fk_dropped';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0013 is the fourteenth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(13);
});

test('a 0012 database keeps its jobs and their files, loses the foreign key on jobs.volume_id, and can then delete the volume', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(13, tmp) });
    expect(schemaVersion(db)).toBe(13);
    const fkTargets = (table: string) => db.sqlite.prepare(`select "table", "from" from pragma_foreign_key_list('${table}')`).all();
    expect(fkTargets('jobs')).toEqual([{ table: 'volumes', from: 'volume_id' }]);

    db.sqlite.prepare("insert into volumes (id, label, nickname) values ('fake-a', 'Card', 'Holiday')").run();
    db.sqlite
      .prepare("insert into jobs (id, volume_id, status, trigger, retry_of, files_total, started_at, audio) values (7, 'fake-a', 'success', 'manual', 3, 5, '2026-11-01T10:00:00.000Z', 2)")
      .run();
    db.sqlite.prepare("insert into job_files (job_id, relpath, status) values (7, 'D/A.JPG', 'done')").run();
    const before = db.sqlite.prepare('select * from jobs').all();

    migrateDb(db);

    expect(schemaVersion(db)).toBeGreaterThanOrEqual(14);
    expect(db.sqlite.prepare('select * from jobs').all()).toEqual(before);
    expect(db.sqlite.prepare('select job_id, relpath from job_files').all()).toEqual([{ job_id: 7, relpath: 'D/A.JPG' }]);
    expect(fkTargets('jobs')).toEqual([]);
    expect(fkTargets('job_files')).toEqual([{ table: 'jobs', from: 'job_id' }]);
    expect(db.sqlite.pragma('foreign_key_check')).toEqual([]);
    expect(db.sqlite.prepare("select name from pragma_index_list('jobs') order by name").all()).toEqual([{ name: 'ix_jobs_started' }]);
    // The index still sorts newest first.
    expect(db.sqlite.prepare("select sql from sqlite_master where name = 'ix_jobs_started'").get()).toEqual({
      sql: 'CREATE INDEX `ix_jobs_started` ON `jobs` ("started_at" DESC)',
    });
    // The id still counts upwards from the rows it has.
    expect(db.sqlite.prepare("insert into jobs (volume_id, status) values ('fake-a', 'queued')").run().lastInsertRowid).toBe(8);

    // With foreign keys on, as the worker runs, the volume goes and its jobs stay.
    expect(db.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    db.sqlite.prepare("delete from volumes where id = 'fake-a'").run();
    expect(db.sqlite.prepare('select id, volume_id from jobs order by id').all()).toEqual([
      { id: 7, volume_id: 'fake-a' },
      { id: 8, volume_id: 'fake-a' },
    ]);
    // job_files still answers to its job.
    expect(() => db.sqlite.prepare("insert into job_files (job_id, relpath, status) values (99, 'X', 'done')").run()).toThrow(/FOREIGN KEY/);
  } finally {
    db.sqlite.close();
  }
});
