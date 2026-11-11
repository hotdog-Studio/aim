import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { EXPECTED_SCHEMA_VERSION, coreMigrationsFolder, migrateDb, openDb, schemaVersion } from './open.ts';

let tmp: string;
/** The in-memory databases a test opened, closed after it. */
let memory: Array<ReturnType<typeof openDb>> = [];
const memoryDb = (): ReturnType<typeof openDb> => {
  const db = openDb(':memory:');
  memory.push(db);
  return db;
};
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  for (const db of memory) if (db.sqlite.open) db.sqlite.close();
  memory = [];
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('openDb sets WAL and busy_timeout', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    expect(db.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
    expect(db.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  } finally {
    db.sqlite.close();
  }
});

test('coreMigrationsFolder is the folder migrateDb runs by default: the journal that sets the expected version', () => {
  const journal = JSON.parse(fs.readFileSync(path.join(coreMigrationsFolder(), 'meta', '_journal.json'), 'utf8')) as {
    entries: unknown[];
  };
  expect(journal.entries).toHaveLength(EXPECTED_SCHEMA_VERSION);
});

test('migrateDb creates every table and reports the version', () => {
  const db = memoryDb();
  migrateDb(db);
  const names = (
    db.sqlite.prepare("select name from sqlite_master where type='table'").all() as { name: string }[]
  ).map((r) => r.name);
  expect(names).toEqual(
    expect.arrayContaining([
      'users',
      'sessions',
      'settings',
      'volumes',
      'jobs',
      'job_files',
      'export_results',
      'notification_log',
      'imported_files',
      'imported_file_exporters',
      'job_log',
      'notifications',
    ]),
  );
  expect(schemaVersion(db)).toBe(EXPECTED_SCHEMA_VERSION);
});

test('imported_files primary key rejects a duplicate dedupe key', () => {
  const db = memoryDb();
  migrateDb(db);
  const insert = db.sqlite.prepare(
    'insert into imported_files (volume_id, relpath, size, mtime, job_id, imported_at) values (?, ?, ?, ?, ?, ?)',
  );
  insert.run('vol', 'DCIM/a.jpg', 10, 1000, 1, '2026-01-01T00:00:00Z');
  // better-sqlite3 puts the SQLITE_CONSTRAINT_* code on error.code, not in the message.
  expect(() => insert.run('vol', 'DCIM/a.jpg', 10, 1000, 2, '2026-01-02T00:00:00Z')).toThrow(
    expect.objectContaining({ code: expect.stringMatching(/SQLITE_CONSTRAINT/) }),
  );
});

test('imported_files rejects a NULL key column, which SQLite would let into the primary key (S0-R)', () => {
  const db = memoryDb();
  migrateDb(db);
  const insert = db.sqlite.prepare(
    'insert into imported_files (volume_id, relpath, size, mtime, job_id, imported_at) values (?, ?, ?, ?, ?, ?)',
  );
  expect(() => insert.run('vol', 'DCIM/a.jpg', 10, null, 1, '2026-01-01T00:00:00Z')).toThrow(
    expect.objectContaining({ code: 'SQLITE_CONSTRAINT_NOTNULL' }),
  );
});

test('schemaVersion is 0 before migration', () => {
  expect(schemaVersion(memoryDb())).toBe(0);
});

test('migrateDb leaves foreign keys on and enforced', () => {
  const db = memoryDb();
  migrateDb(db);
  expect(db.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  expect(() => db.sqlite.prepare('insert into job_files (job_id, relpath) values (?, ?)').run(999, 'DCIM/a.jpg')).toThrow(
    expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }),
  );
});

test('migrateDb creates the export_results and job_log indexes', () => {
  const db = memoryDb();
  migrateDb(db);
  const indexes = (
    db.sqlite.prepare("select name from sqlite_master where type='index'").all() as { name: string }[]
  ).map((r) => r.name);
  expect(indexes).toEqual(expect.arrayContaining(['ix_export_results_job_file', 'ix_job_log_job']));
});

/** The columns of each `job_files` index, by name. */
function jobFilesIndexes(db: ReturnType<typeof openDb>): Record<string, string[]> {
  const names = db.sqlite.prepare("select name from pragma_index_list('job_files')").all() as { name: string }[];
  return Object.fromEntries(
    names
      .filter(({ name }) => name.startsWith('ix_'))
      .map(({ name }) => [name, (db.sqlite.prepare(`select name from pragma_index_info('${name}')`).all() as { name: string }[]).map((c) => c.name)]),
  );
}

test('migrateDb indexes job_files by job, by relpath then job, and by checksum (D1)', () => {
  const db = memoryDb();
  migrateDb(db);
  expect(jobFilesIndexes(db)).toEqual({ ix_job_files_checksum: ['checksum'], ix_job_files_job: ['job_id'], ix_job_files_relpath_job: ['relpath', 'job_id'] });
});

/**
 * A copy of the migrations folder that stops before the entry tagged `tag` (default: before the
 * newest entry): it migrates a database to the version before that migration.
 */
function previousMigrations(tag?: string): string {
  const tags = migrationTags();
  const end = tag === undefined ? tags.length - 1 : tags.indexOf(tag);
  if (end < 0) throw new Error(`no migration tagged ${tag}`);
  return firstMigrations(end, tmp);
}

test('the newest migration applies to a database at the version before it, keeping its rows', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: previousMigrations() });
    expect(schemaVersion(db)).toBe(EXPECTED_SCHEMA_VERSION - 1);
    db.sqlite.prepare("insert into volumes (id) values ('v1')").run();
    db.sqlite.prepare("insert into jobs (id, volume_id, status) values (1, 'v1', 'success')").run();
    db.sqlite.prepare("insert into job_files (id, job_id, relpath, status) values (10, 1, 'DCIM/A.JPG', 'imported')").run();

    migrateDb(db);

    expect(schemaVersion(db)).toBe(EXPECTED_SCHEMA_VERSION);
    expect(jobFilesIndexes(db)).toEqual({ ix_job_files_checksum: ['checksum'], ix_job_files_job: ['job_id'], ix_job_files_relpath_job: ['relpath', 'job_id'] });
    expect(db.sqlite.prepare('select id, job_id, relpath from job_files').all()).toEqual([{ id: 10, job_id: 1, relpath: 'DCIM/A.JPG' }]);
  } finally {
    db.sqlite.close();
  }
});

test('migration 0003 backfills per-instance rows from past results', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: previousMigrations('0003_imported_file_exporters') });
    const run = (sql: string) => db.sqlite.prepare(sql).run();
    run("insert into volumes (id) values ('v')");
    run("insert into jobs (id, volume_id, status) values (4, 'v', 'partial')");
    // A and B are on the index; C was forgotten (Forget history leaves its results behind); the last has no relpath.
    run(`insert into job_files (id, job_id, relpath, size, mtime, status) values
      (1, 4, 'DCIM/A.JPG', 10, 100, 'imported'), (2, 4, 'DCIM/B.JPG', 20, 200, 'partial'),
      (3, 4, 'DCIM/C.JPG', 30, 300, 'imported'), (5, 4, null, null, null, 'failed')`);
    run(`insert into export_results (job_id, file_rowid, exporter_id, status) values
      (4, 1, 'nas', 'done'), (4, 2, 'nas', 'done'), (4, 1, 'backup', 'done'), (4, 2, 'backup', 'failed'),
      (4, 3, 'nas', 'done'), (4, 5, 'nas', 'done')`);
    run(`insert into imported_files (volume_id, relpath, size, mtime, job_id, imported_at) values
      ('v', 'DCIM/A.JPG', 10, 100, 4, '2026-10-01T10:00:00.000Z'), ('v', 'DCIM/B.JPG', 20, 200, 4, '2026-10-01T10:00:01.000Z')`);

    migrateDb(db);

    expect(
      db.sqlite.prepare('select * from imported_file_exporters order by relpath, exporter_id desc').all(),
    ).toEqual([
      { volume_id: 'v', relpath: 'DCIM/A.JPG', size: 10, mtime: 100, exporter_id: 'nas', job_id: 4, imported_at: '2026-10-01T10:00:00.000Z' },
      { volume_id: 'v', relpath: 'DCIM/A.JPG', size: 10, mtime: 100, exporter_id: 'backup', job_id: 4, imported_at: '2026-10-01T10:00:00.000Z' },
      { volume_id: 'v', relpath: 'DCIM/B.JPG', size: 20, mtime: 200, exporter_id: 'nas', job_id: 4, imported_at: '2026-10-01T10:00:01.000Z' },
    ]);
  } finally {
    db.sqlite.close();
  }
});

/** A database at the version before 0003, with card 'v' and a job on it; `run` executes one statement. */
function beforeBackfill(): { db: ReturnType<typeof openDb>; run: (sql: string) => void } {
  const db = openDb(path.join(tmp, 'aim.db'));
  migrateDb(db, { migrationsFolder: previousMigrations('0003_imported_file_exporters') });
  const run = (sql: string): void => {
    db.sqlite.prepare(sql).run();
  };
  run("insert into volumes (id) values ('v')");
  return { db, run };
}

test('migration 0003 backfill leaves out a result with a NULL exporter, a file with a NULL size or mtime, a job with no card, and a result of another job (NULL cases)', () => {
  const { db, run } = beforeBackfill();
  try {
    run("insert into jobs (id, volume_id, status) values (1, 'v', 'success'), (2, null, 'success'), (3, 'v', 'success')");
    run(`insert into job_files (id, job_id, relpath, size, mtime, status) values
      (1, 1, 'DCIM/OK.JPG', 10, 100, 'imported'), (2, 1, 'DCIM/NOSIZE.JPG', null, 200, 'imported'),
      (3, 1, 'DCIM/NOMTIME.JPG', 30, null, 'imported'), (4, 2, 'DCIM/NOCARD.JPG', 40, 400, 'imported'),
      (5, 3, 'DCIM/OTHER.JPG', 50, 500, 'imported')`);
    // Every file but the last two is on the index where its columns allow; the last result names a file row of job 3 under job 1.
    run(`insert into export_results (job_id, file_rowid, exporter_id, status) values
      (1, 1, 'nas', 'done'), (1, 1, null, 'done'), (1, 2, 'nas', 'done'), (1, 3, 'nas', 'done'), (2, 4, 'nas', 'done'), (1, 5, 'nas', 'done')`);
    run(`insert into imported_files (volume_id, relpath, size, mtime, job_id, imported_at) values
      ('v', 'DCIM/OK.JPG', 10, 100, 1, '2026-10-01T10:00:00.000Z'), ('v', 'DCIM/OTHER.JPG', 50, 500, 3, '2026-10-01T10:00:03.000Z')`);

    migrateDb(db);

    expect(db.sqlite.prepare('select relpath, exporter_id, job_id from imported_file_exporters').all()).toEqual([
      { relpath: 'DCIM/OK.JPG', exporter_id: 'nas', job_id: 1 },
    ]);
  } finally {
    db.sqlite.close();
  }
});

test('migration 0003 backfill counts a file a failed result of the same exporter and job undoes, and keeps one row per key across two jobs (multi-row, two-job cases)', () => {
  const { db, run } = beforeBackfill();
  try {
    run("insert into jobs (id, volume_id, status) values (4, 'v', 'partial'), (6, 'v', 'success')");
    run(`insert into job_files (id, job_id, relpath, size, mtime, status) values
      (1, 4, 'DCIM/A.JPG', 10, 100, 'imported'), (2, 4, 'DCIM/B.JPG', 20, 200, 'imported'), (3, 4, 'DCIM/C.JPG', 30, 300, 'imported'),
      (4, 6, 'DCIM/A.JPG', 10, 100, 'imported'), (5, 6, 'DCIM/C.JPG', 31, 301, 'imported')`);
    run(`insert into export_results (job_id, file_rowid, exporter_id, status) values
      (4, 1, 'nas', 'done'), (4, 1, 'backup', 'done'), (4, 2, 'nas', 'done'), (4, 2, 'nas', 'failed'), (4, 3, 'nas', 'done'),
      (6, 4, 'nas', 'done'), (6, 5, 'nas', 'done')`);
    run(`insert into imported_files (volume_id, relpath, size, mtime, job_id, imported_at) values
      ('v', 'DCIM/A.JPG', 10, 100, 6, '2026-10-02T10:00:00.000Z'), ('v', 'DCIM/B.JPG', 20, 200, 4, '2026-10-01T10:00:01.000Z'),
      ('v', 'DCIM/C.JPG', 30, 300, 4, '2026-10-01T10:00:02.000Z'), ('v', 'DCIM/C.JPG', 31, 301, 6, '2026-10-02T10:00:01.000Z')`);

    migrateDb(db);

    const rows = db.sqlite.prepare('select relpath, size, exporter_id, job_id from imported_file_exporters order by relpath, size, exporter_id').all();
    // B.JPG: one result done and one failed for the same exporter and job, so it is not recorded. A.JPG under 'nas' was
    // landed by both jobs: one row stands (the older job's, as the grouping reads the results by job), with 'backup' beside it.
    expect(rows).toEqual([
      { relpath: 'DCIM/A.JPG', size: 10, exporter_id: 'backup', job_id: 4 },
      { relpath: 'DCIM/A.JPG', size: 10, exporter_id: 'nas', job_id: 4 },
      { relpath: 'DCIM/C.JPG', size: 30, exporter_id: 'nas', job_id: 4 },
      { relpath: 'DCIM/C.JPG', size: 31, exporter_id: 'nas', job_id: 6 },
    ]);
  } finally {
    db.sqlite.close();
  }
});

test('migrateDb runs a given migrations folder with foreign keys off and rejects a dangling reference', () => {
  const folder = path.join(tmp, 'migrations');
  fs.mkdirSync(path.join(folder, 'meta'), { recursive: true });
  fs.writeFileSync(
    path.join(folder, 'meta', '_journal.json'),
    JSON.stringify({ version: '7', dialect: 'sqlite', entries: [{ idx: 0, version: '6', when: 1, tag: '0000_bad', breakpoints: true }] }),
  );
  fs.writeFileSync(
    path.join(folder, '0000_bad.sql'),
    [
      'CREATE TABLE parent (id integer PRIMARY KEY);',
      'CREATE TABLE child (parent_id integer REFERENCES parent(id));',
      'INSERT INTO child (parent_id) VALUES (7);',
    ].join('\n--> statement-breakpoint\n'),
  );
  const db = memoryDb();
  expect(() => migrateDb(db, { migrationsFolder: folder })).toThrow(/^foreign key check failed after migration: \[.*"child"/);
  expect(db.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
});
