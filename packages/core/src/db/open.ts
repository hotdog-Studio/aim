import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import journal from '../../migrations/meta/_journal.json' with { type: 'json' };
import * as schema from './schema.ts';

export type Db = BetterSQLite3Database<typeof schema> & { sqlite: Database.Database };

export const EXPECTED_SCHEMA_VERSION: number = journal.entries.length;

export function openDb(path: string): Db {
  const sqlite = new Database(path);
  if (path !== ':memory:') sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('foreign_keys = ON');
  return Object.assign(drizzle(sqlite, { schema }), { sqlite });
}

/**
 * `packages/core/migrations`, beside this file: the folder `migrateDb` runs by
 * default, and the one tests copy. Built with `join(import.meta.dirname, …)`,
 * not `new URL('…', import.meta.url)`: Next's bundler (the web imports this
 * module) resolves the URL form as an asset and fails on a directory. A
 * function, so nothing is resolved until a caller asks.
 */
export function coreMigrationsFolder(): string {
  return join(import.meta.dirname, '..', '..', 'migrations');
}

/**
 * Run the drizzle migrations. Foreign keys are switched off for the run
 * (the pragma is a no-op inside the migrator's transaction, so drizzle-kit's
 * own table-rebuild pragmas cannot do it), checked afterwards and always
 * switched back on. `migrationsFolder` defaults to `coreMigrationsFolder()`;
 * a bundled build passes the folder it copied them to.
 */
export function migrateDb(db: Db, opts?: { migrationsFolder?: string }): void {
  const migrationsFolder = opts?.migrationsFolder ?? coreMigrationsFolder();
  db.sqlite.pragma('foreign_keys = OFF');
  try {
    migrate(db, { migrationsFolder });
    const rows = db.sqlite.pragma('foreign_key_check') as unknown[];
    if (rows.length > 0) throw new Error('foreign key check failed after migration: ' + JSON.stringify(rows));
  } finally {
    db.sqlite.pragma('foreign_keys = ON');
  }
}

export function schemaVersion(db: Db): number {
  const table = db.sqlite
    .prepare("select 1 from sqlite_master where type = 'table' and name = '__drizzle_migrations'")
    .get();
  if (!table) return 0;
  const row = db.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number };
  return row.n;
}
