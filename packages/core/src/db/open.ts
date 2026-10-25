import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import journal from '../../migrations/meta/_journal.json' with { type: 'json' };
import * as schema from './schema.ts';

export type Db = BetterSQLite3Database<typeof schema> & { sqlite: Database.Database };

export const EXPECTED_SCHEMA_VERSION: number = journal.entries.length;

const migrationsFolder = fileURLToPath(new URL('../../migrations', import.meta.url));

export function openDb(path: string): Db {
  const sqlite = new Database(path);
  if (path !== ':memory:') sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('foreign_keys = ON');
  return Object.assign(drizzle(sqlite, { schema }), { sqlite });
}

export function migrateDb(db: Db): void {
  migrate(db, { migrationsFolder });
}

export function schemaVersion(db: Db): number {
  const table = db.sqlite
    .prepare("select 1 from sqlite_master where type = 'table' and name = '__drizzle_migrations'")
    .get();
  if (!table) return 0;
  const row = db.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number };
  return row.n;
}
