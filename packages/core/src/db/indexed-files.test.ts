import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importedFileExporters, importedFiles, migrateDb, openDb } from './index.ts';
import type { Db } from './index.ts';
import { indexedFilesSql } from './indexed-files.ts';

let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
  migrateDb(db);
});
afterEach(() => db.sqlite.close());

const HOUR = 3_600_000;
const countOf = (volume: string, withInstances: boolean): number =>
  (db.sqlite.prepare(`SELECT (${indexedFilesSql('@id', withInstances)}) AS n`).get({ id: volume }) as { n: number }).n;

describe('indexedFilesSql: how many files a card index holds', () => {
  it('keeps two rows with no checksum that differ by time as two files: with nothing to prove them one, a time tells them apart (ledger 451)', () => {
    db.insert(importedFiles)
      .values([
        { volume_id: 'v', relpath: 'a', size: 1, mtime: 1000, job_id: 1, checksum: null },
        { volume_id: 'v', relpath: 'a', size: 1, mtime: 1000 + HOUR, job_id: 1, checksum: null },
      ])
      .run();
    expect(countOf('v', false)).toBe(2);
    expect(countOf('v', true)).toBe(2);
  });

  it('counts two rows with the same checksum as one file and a re-used name with other bytes as another, with and without the instance rows', () => {
    db.insert(importedFiles)
      .values([
        { volume_id: 'v', relpath: 'a', size: 1, mtime: 1000, job_id: 1, checksum: 'a'.repeat(32) },
        { volume_id: 'v', relpath: 'a', size: 1, mtime: 1000 + HOUR, job_id: 1, checksum: 'a'.repeat(32) },
        { volume_id: 'v', relpath: 'a', size: 1, mtime: 1000 + 2 * HOUR, job_id: 2, checksum: 'b'.repeat(32) },
      ])
      .run();
    expect(countOf('v', false)).toBe(2);
    expect(countOf('v', true)).toBe(2);
  });

  it('counts a file only some instances covered with the instance rows, and not without them: the two counts a page and an answer must not mix (final review m2)', () => {
    db.insert(importedFiles).values({ volume_id: 'v', relpath: 'a', size: 1, mtime: 1000, job_id: 1, checksum: null }).run();
    db.insert(importedFileExporters)
      .values([
        { volume_id: 'v', relpath: 'a', size: 1, mtime: 1000, exporter_id: 'nas', job_id: 1 },
        { volume_id: 'v', relpath: 'c', size: 1, mtime: 1000, exporter_id: 'nas', job_id: 1 },
      ])
      .run();
    expect(countOf('v', true)).toBe(2);
    expect(countOf('v', false)).toBe(1);
  });
});
