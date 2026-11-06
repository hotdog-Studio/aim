import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { firstMigrations, migrationTags } from '../../../../test/helpers/migrations.ts';
import { migrateDb, openDb, schemaVersion } from './open.ts';

const TAG = '0005_notifications';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('migration 0005 is the sixth entry of the journal', () => {
  expect(migrationTags().indexOf(TAG)).toBe(5);
});

test('a 0004 database gains the notifications table and notification_log.notification_id, NULL on the log rows it already has', () => {
  const db = openDb(path.join(tmp, 'aim.db'));
  try {
    migrateDb(db, { migrationsFolder: firstMigrations(5, tmp) });
    expect(schemaVersion(db)).toBe(5);
    db.sqlite
      .prepare(
        `insert into notification_log (ts, notifier_id, event, job_id, ok, error) values
          ('2026-11-01T10:00:00.000Z', 'phone', 'job.finished', 4, 1, null),
          ('2026-11-01T10:05:00.000Z', 'phone', 'system.error', null, 0, 'Timed out after 10 s')`,
      )
      .run();

    migrateDb(db, { migrationsFolder: firstMigrations(6, tmp) });

    expect(schemaVersion(db)).toBe(6);
    expect(db.sqlite.prepare('select ts, notifier_id, event, job_id, ok, error, notification_id from notification_log order by ts').all()).toEqual([
      { ts: '2026-11-01T10:00:00.000Z', notifier_id: 'phone', event: 'job.finished', job_id: 4, ok: 1, error: null, notification_id: null },
      { ts: '2026-11-01T10:05:00.000Z', notifier_id: 'phone', event: 'system.error', job_id: null, ok: 0, error: 'Timed out after 10 s', notification_id: null },
    ]);
    expect(db.sqlite.prepare('select count(*) as n from notifications').get()).toEqual({ n: 0 });
  } finally {
    db.sqlite.close();
  }
});

test('notifications has the text columns NOT NULL, the link and read columns nullable, and id as the rowid', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(db.sqlite.prepare("select name, type, \"notnull\", dflt_value, pk from pragma_table_info('notifications') order by cid").all()).toEqual([
    { name: 'id', type: 'INTEGER', notnull: 1, dflt_value: null, pk: 1 },
    { name: 'ts', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'event', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'level', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'title', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'body', type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
    { name: 'job_id', type: 'INTEGER', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'volume_id', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
    { name: 'read_at', type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 },
  ]);
  // A row needs no id: the rowid numbers it, one above the newest.
  const insert = db.sqlite.prepare("insert into notifications (ts, event, level, title, body) values ('t', 'job.finished', 'info', 'A imported', '')");
  expect([insert.run().lastInsertRowid, insert.run().lastInsertRowid]).toEqual([1, 2]);
});

test('notification_log.notification_id is a nullable INTEGER with no default and no foreign key (R330)', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(
    db.sqlite.prepare("select type, \"notnull\", dflt_value from pragma_table_info('notification_log') where name = 'notification_id'").all(),
  ).toEqual([{ type: 'INTEGER', notnull: 0, dflt_value: null }]);
  expect(db.sqlite.prepare("select * from pragma_foreign_key_list('notification_log')").all()).toEqual([]);
  // A log row naming a notification that is gone is allowed: the prune removes both, in any order.
  expect(() =>
    db.sqlite.prepare("insert into notification_log (ts, notifier_id, event, ok, notification_id) values ('t', 'phone', 'job.finished', 1, 99)").run(),
  ).not.toThrow();
});

test('the unread entries have a partial index on id, which the unread count uses', () => {
  const db = openDb(':memory:');
  migrateDb(db);
  expect(db.sqlite.prepare("select name, \"unique\", partial from pragma_index_list('notifications')").all()).toEqual([
    { name: 'ix_notifications_unread', unique: 0, partial: 1 },
  ]);
  expect(db.sqlite.prepare("select name from pragma_index_info('ix_notifications_unread')").all()).toEqual([{ name: 'id' }]);
  const plan = db.sqlite.prepare('explain query plan select count(*) from notifications where read_at is null').all() as { detail: string }[];
  expect(plan.map((p) => p.detail).join('\n')).toContain('ix_notifications_unread');
});
