import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0007_jobs_audio';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0007 is the eighth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(7);
});

test('a 0006 database gains jobs.audio, 0 on the jobs it already has, and keeps their photo and video tallies', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(7, tmp) });
    expect(schemaVersion(db)).toBe(7);
    db.sqlite.prepare("insert into volumes (id, label, source_state) values ('v1', 'A', '{}')").run();
    db.sqlite.prepare("insert into jobs (volume_id, status, photos, videos) values ('v1', 'success', 5, 2)").run();

    migrateDb(db, { migrationsFolder: firstMigrations(8, tmp) });

    expect(schemaVersion(db)).toBe(8);
    expect(db.sqlite.prepare('select photos, videos, audio from jobs').all()).toEqual([{ photos: 5, videos: 2, audio: 0 }]);
  } finally {
    db.sqlite.close();
  }
});

test('jobs.audio is an INTEGER defaulting to 0, like photos and videos', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(
    db.sqlite
      .prepare("select type, \"notnull\", dflt_value from pragma_table_info('jobs') where name = 'audio'")
      .all(),
  ).toEqual([{ type: 'INTEGER', notnull: 0, dflt_value: '0' }]);
});
