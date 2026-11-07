import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0006_notification_log_index_history_floor';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0006 is the seventh entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(6);
});

test('a 0005 database gains volumes.history_floor, NULL on the cards it already has, and keeps its log rows', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(6, tmp) });
    expect(schemaVersion(db)).toBe(6);
    db.sqlite
      .prepare("insert into volumes (id, label, source_state) values ('drop-A', 'A', '{}')")
      .run();
    db.sqlite
      .prepare(
        "insert into notification_log (ts, notifier_id, event, ok, notification_id) values ('2026-11-01T10:00:00.000Z', 'phone', 'job.finished', 1, 3)",
      )
      .run();

    migrateDb(db, { migrationsFolder: firstMigrations(7, tmp) });

    expect(schemaVersion(db)).toBe(7);
    expect(db.sqlite.prepare('select id, source_state, history_floor from volumes').all()).toEqual([
      { id: 'drop-A', source_state: '{}', history_floor: null },
    ]);
    expect(db.sqlite.prepare('select notification_id from notification_log').all()).toEqual([
      { notification_id: 3 },
    ]);
  } finally {
    db.sqlite.close();
  }
});

test('volumes.history_floor is a nullable INTEGER with no default', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(
    db.sqlite
      .prepare(
        "select type, \"notnull\", dflt_value from pragma_table_info('volumes') where name = 'history_floor'",
      )
      .all(),
  ).toEqual([{ type: 'INTEGER', notnull: 0, dflt_value: null }]);
});

test('notification_log.notification_id has a plain index, which the delivery lookups use', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(
    db.sqlite
      .prepare('select name, "unique", partial from pragma_index_list(\'notification_log\')')
      .all(),
  ).toEqual([{ name: 'ix_notification_log_notification', unique: 0, partial: 0 }]);
  expect(
    db.sqlite
      .prepare("select name from pragma_index_info('ix_notification_log_notification')")
      .all(),
  ).toEqual([{ name: 'notification_id' }]);
  const plan = db.sqlite
    .prepare('explain query plan select * from notification_log where notification_id = 4')
    .all() as { detail: string }[];
  expect(plan.map((p) => p.detail).join('\n')).toContain('ix_notification_log_notification');
});
