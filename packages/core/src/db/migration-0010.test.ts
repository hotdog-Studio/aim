import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion, type Db } from './open.ts';

const TAG = '0010_rclone_card_ids_tilde';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0010 is the eleventh entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(10);
});

function source(id: string, remote: string, type = 'rclone'): object {
  return { id, type, name: id, enabled: true, config: { remote, path: '' } };
}

function storeSettings(db: Db, sources: object[]): void {
  db.sqlite.prepare("insert into settings (key, value) values ('app', ?)").run(JSON.stringify({ version: 1, sources }));
}

/** Sets columns of a volume row. */
function setVolume(db: Db, id: string, columns: Record<string, string | number>): void {
  const names = Object.keys(columns);
  const assignments = names.map((n) => n + ' = ?').join(', ');
  db.sqlite.prepare(`update volumes set ${assignments} where id = ?`).run(...names.map((n) => columns[n]), id);
}

/** A volume with a job, an index row, a per-exporter row and a notification, all under `id`. */
function seedCard(db: Db, id: string, jobId: number, extra: { nickname?: string } = {}): void {
  db.sqlite.prepare('insert into volumes (id, label, nickname, first_seen) values (?, ?, ?, ?)').run(id, 'Card', extra.nickname ?? null, '2026-11-01T10:00:00.000Z');
  db.sqlite.prepare("insert into jobs (id, volume_id, status) values (?, ?, 'success')").run(jobId, id);
  db.sqlite.prepare('insert into imported_files (volume_id, relpath, size, mtime, job_id) values (?, ?, 4, 5, ?)').run(id, 'A.JPG', jobId);
  db.sqlite
    .prepare("insert into imported_file_exporters (volume_id, relpath, size, mtime, exporter_id, job_id) values (?, 'A.JPG', 4, 5, 'folder', ?)")
    .run(id, jobId);
  db.sqlite.prepare("insert into notifications (ts, event, level, title, body, job_id, volume_id) values ('2026-11-01T10:00:00.000Z', 'job.finished', 'info', 't', 'b', ?, ?)").run(jobId, id);
}

function idsOf(db: Db): Record<string, string[]> {
  const column = (sql: string): string[] => (db.sqlite.prepare(sql).all() as Array<{ v: string }>).map((r) => r.v);
  return {
    volumes: column('select id as v from volumes order by id'),
    jobs: column('select volume_id as v from jobs order by id'),
    imported_files: column('select volume_id as v from imported_files order by volume_id'),
    imported_file_exporters: column('select volume_id as v from imported_file_exporters order by volume_id'),
    notifications: column('select volume_id as v from notifications order by id'),
  };
}

function at0009(): Db {
  const db = openDb(path.join(tmp, 'aim.db'));
  migrateDb(db, { migrationsFolder: firstMigrations(10, tmp) });
  expect(schemaVersion(db)).toBe(10);
  return db;
}

test('a 0009 database has the card ids of a configured rclone remote with a - rewritten to ~ in every table that holds one, and nothing else', () => {
  const db = at0009();
  try {
    storeSettings(db, [source('nas', 'my-nas'), source('plain', 'cam'), source('local', 'my-disk', 'block')]);
    seedCard(db, 'rclone-my-nas-card-1', 1, { nickname: 'Studio' });
    seedCard(db, 'rclone-cam-card-2', 2); // a remote with no `-` keeps its ids
    seedCard(db, 'rclone-unknown-remote-card', 3); // a remote no source names is left as it is
    seedCard(db, 'my-disk-1', 4); // not an rclone card
    seedCard(db, 'ptp-NIKON-Z9-123', 5);

    migrateDb(db);

    expect(schemaVersion(db)).toBe(migrationTags().length);
    expect(idsOf(db)).toEqual({
      volumes: ['my-disk-1', 'ptp-NIKON-Z9-123', 'rclone-cam-card-2', 'rclone-my~nas-card-1', 'rclone-unknown-remote-card'],
      jobs: ['rclone-my~nas-card-1', 'rclone-cam-card-2', 'rclone-unknown-remote-card', 'my-disk-1', 'ptp-NIKON-Z9-123'],
      imported_files: ['my-disk-1', 'ptp-NIKON-Z9-123', 'rclone-cam-card-2', 'rclone-my~nas-card-1', 'rclone-unknown-remote-card'],
      imported_file_exporters: ['my-disk-1', 'ptp-NIKON-Z9-123', 'rclone-cam-card-2', 'rclone-my~nas-card-1', 'rclone-unknown-remote-card'],
      notifications: ['rclone-my~nas-card-1', 'rclone-cam-card-2', 'rclone-unknown-remote-card', 'my-disk-1', 'ptp-NIKON-Z9-123'],
    });
    // The card keeps what the row held, and every reference still finds its volume.
    expect(db.sqlite.prepare("select label, nickname from volumes where id = 'rclone-my~nas-card-1'").get()).toEqual({ label: 'Card', nickname: 'Studio' });
    expect(db.sqlite.pragma('foreign_key_check')).toEqual([]);
    expect(db.sqlite.prepare("select relpath from imported_files where volume_id = 'rclone-my~nas-card-1'").all()).toEqual([{ relpath: 'A.JPG' }]);
    expect(db.sqlite.prepare("select name from sqlite_temp_master where name like 'aim_remap%'").all()).toEqual([]);
  } finally {
    db.sqlite.close();
  }
});

test('running the rewrite again changes nothing', () => {
  const db = at0009();
  try {
    storeSettings(db, [source('nas', 'my-nas')]);
    seedCard(db, 'rclone-my-nas-card-1', 1);
    migrateDb(db);
    const once = idsOf(db);
    // Run the migration's statements a second time, as a copy of the journal one entry back would.
    const sql = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'migrations', `${TAG}.sql`), 'utf8');
    for (const statement of sql.split('--> statement-breakpoint')) db.sqlite.exec(statement);
    expect(idsOf(db)).toEqual(once);
  } finally {
    db.sqlite.close();
  }
});

test('an id two configured remotes could have written is left alone', () => {
  const db = at0009();
  try {
    // `rclone-a-b-c` is remote `a-b` with folder `c`, or remote `a` with folder `b-c`.
    storeSettings(db, [source('one', 'a-b'), source('two', 'a')]);
    seedCard(db, 'rclone-a-b-c', 1);
    seedCard(db, 'rclone-a-b-folder', 2); // also both
    seedCard(db, 'rclone-a-b-c-d', 3); // also both
    migrateDb(db);
    expect(idsOf(db).volumes).toEqual(['rclone-a-b-c', 'rclone-a-b-c-d', 'rclone-a-b-folder']);
  } finally {
    db.sqlite.close();
  }
});

test('a remote with several - and a card folder with its own - rewrite only the remote part', () => {
  const db = at0009();
  try {
    storeSettings(db, [source('nas', 'my-big-nas')]);
    seedCard(db, 'rclone-my-big-nas-day-1-a', 1);
    migrateDb(db);
    expect(idsOf(db).volumes).toEqual(['rclone-my~big~nas-day-1-a']);
  } finally {
    db.sqlite.close();
  }
});

test('a card seen under both forms is merged into the ~ one: its history is moved, a row both hold stays one, the volume keeps its nickname', () => {
  const db = at0009();
  try {
    storeSettings(db, [source('nas', 'my-nas')]);
    seedCard(db, 'rclone-my-nas-card-1', 1, { nickname: 'Studio' });
    seedCard(db, 'rclone-my~nas-card-1', 2);
    // The old row was named, ruled, ignored and forgotten and first seen earlier; the new row is the newer sighting.
    setVolume(db, 'rclone-my-nas-card-1', { rules: '{"x":1}', first_seen: '2026-10-01T00:00:00.000Z', history_floor: 1, ignored: 1, last_seen: '2026-10-02T00:00:00.000Z', label: 'Old label' });
    setVolume(db, 'rclone-my~nas-card-1', { first_seen: '2026-11-03T00:00:00.000Z', history_floor: 2, last_seen: '2026-11-05T00:00:00.000Z', ignored: 0 });
    db.sqlite.prepare("insert into imported_files (volume_id, relpath, size, mtime, job_id) values ('rclone-my-nas-card-1', 'B.JPG', 6, 7, 1)").run();

    migrateDb(db);

    expect(idsOf(db).volumes).toEqual(['rclone-my~nas-card-1']);
    expect(db.sqlite.prepare('select id, volume_id from jobs order by id').all()).toEqual([
      { id: 1, volume_id: 'rclone-my~nas-card-1' },
      { id: 2, volume_id: 'rclone-my~nas-card-1' },
    ]);
    expect(db.sqlite.prepare('select relpath from imported_files order by relpath').all()).toEqual([{ relpath: 'A.JPG' }, { relpath: 'B.JPG' }]);
    expect(db.sqlite.prepare('select count(*) as n from imported_file_exporters').get()).toEqual({ n: 1 });
    expect(db.sqlite.prepare("select nickname, rules, first_seen, history_floor, ignored, last_seen, label from volumes where id = 'rclone-my~nas-card-1'").get()).toEqual({
      nickname: 'Studio',
      rules: '{"x":1}',
      first_seen: '2026-10-01T00:00:00.000Z',
      history_floor: 2,
      ignored: 1,
      // The survivor's own, on purpose.
      last_seen: '2026-11-05T00:00:00.000Z',
      label: 'Card',
    });
    expect(db.sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    db.sqlite.close();
  }
});

test('sources that are not objects, or a settings value that is a scalar, do not stop the migration', () => {
  for (const value of ['5', '"text"', '{"sources": 7}', '{"sources": [1, "rclone", null, {"type": "rclone", "config": 3}, {"type": "rclone", "config": {"remote": 4}}]}']) {
    const db = openDb(':memory:');
    try {
      migrateDb(db, { migrationsFolder: firstMigrations(10, tmp) });
      db.sqlite.prepare("insert into settings (key, value) values ('app', ?)").run(value);
      seedCard(db, 'rclone-my-nas-card-1', 1);
      migrateDb(db, { migrationsFolder: firstMigrations(11, tmp) });
      expect(idsOf(db).volumes, value).toEqual(['rclone-my-nas-card-1']);
    } finally {
      db.sqlite.close();
    }
  }
});

test('a database with no settings row, or one that is not JSON, migrates and keeps its ids', () => {
  const none = at0009();
  try {
    seedCard(none, 'rclone-my-nas-card-1', 1);
    migrateDb(none);
    expect(idsOf(none).volumes).toEqual(['rclone-my-nas-card-1']);
  } finally {
    none.sqlite.close();
  }
  fs.rmSync(path.join(tmp, 'aim.db'));
  const broken = at0009();
  try {
    broken.sqlite.prepare("insert into settings (key, value) values ('app', 'not json')").run();
    seedCard(broken, 'rclone-my-nas-card-1', 1);
    migrateDb(broken);
    expect(schemaVersion(broken)).toBe(migrationTags().length);
    expect(idsOf(broken).volumes).toEqual(['rclone-my-nas-card-1']);
  } finally {
    broken.sqlite.close();
  }
});
