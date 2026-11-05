import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { EXPECTED_SCHEMA_VERSION, coreMigrationsFolder, migrateDb, openDb, schemaVersion } from './open.ts';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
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
  const db = openDb(':memory:');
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
    ]),
  );
  expect(schemaVersion(db)).toBe(EXPECTED_SCHEMA_VERSION);
});

test('imported_files primary key rejects a duplicate dedupe key', () => {
  const db = openDb(':memory:');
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
  const db = openDb(':memory:');
  migrateDb(db);
  const insert = db.sqlite.prepare(
    'insert into imported_files (volume_id, relpath, size, mtime, job_id, imported_at) values (?, ?, ?, ?, ?, ?)',
  );
  expect(() => insert.run('vol', 'DCIM/a.jpg', 10, null, 1, '2026-01-01T00:00:00Z')).toThrow(
    expect.objectContaining({ code: 'SQLITE_CONSTRAINT_NOTNULL' }),
  );
});

test('schemaVersion is 0 before migration', () => {
  expect(schemaVersion(openDb(':memory:'))).toBe(0);
});

test('migrateDb leaves foreign keys on and enforced', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(db.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  expect(() => db.sqlite.prepare('insert into job_files (job_id, relpath) values (?, ?)').run(999, 'DCIM/a.jpg')).toThrow(
    expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }),
  );
});

test('migrateDb creates the export_results and job_log indexes', () => {
  const db = openDb(':memory:');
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

test('migrateDb indexes job_files by job, and by relpath then job', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(jobFilesIndexes(db)).toEqual({ ix_job_files_job: ['job_id'], ix_job_files_relpath_job: ['relpath', 'job_id'] });
});

/**
 * A copy of the migrations folder that stops before the entry tagged `tag` (default: before the
 * newest entry): it migrates a database to the version before that migration.
 */
function previousMigrations(tag?: string): string {
  const full = coreMigrationsFolder();
  const journal = JSON.parse(fs.readFileSync(path.join(full, 'meta', '_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string }>;
  };
  const end = tag === undefined ? journal.entries.length - 1 : journal.entries.findIndex((e) => e.tag === tag);
  if (end < 0) throw new Error(`no migration tagged ${tag}`);
  const previous = path.join(tmp, 'previous');
  fs.mkdirSync(path.join(previous, 'meta'), { recursive: true });
  const older = journal.entries.slice(0, end);
  for (const { tag } of older) fs.copyFileSync(path.join(full, `${tag}.sql`), path.join(previous, `${tag}.sql`));
  fs.writeFileSync(path.join(previous, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: older }));
  return previous;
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
    expect(jobFilesIndexes(db)).toEqual({ ix_job_files_job: ['job_id'], ix_job_files_relpath_job: ['relpath', 'job_id'] });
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
  const db = openDb(':memory:');
  expect(() => migrateDb(db, { migrationsFolder: folder })).toThrow(/^foreign key check failed after migration: \[.*"child"/);
  expect(db.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
});
