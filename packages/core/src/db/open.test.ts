import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { EXPECTED_SCHEMA_VERSION, migrateDb, openDb, schemaVersion } from './open.ts';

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

test('schemaVersion is 0 before migration', () => {
  expect(schemaVersion(openDb(':memory:'))).toBe(0);
});
