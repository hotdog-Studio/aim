import { join } from 'node:path';
import { openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { configDir } from './env.ts';

let db: Db | undefined;
let dbPath: string | undefined;

/**
 * The web process's one connection to the shared SQLite file (WAL and
 * busy_timeout 5000, set by `openDb`). It never migrates: the worker owns the
 * migrations, and `/api/health` stays 503 until the schema version matches.
 */
export function getDb(): Db {
  db ??= openDb(dbPath ?? join(configDir(), 'aim.db'));
  return db;
}

/** Closes the open connection; the next `getDb()` opens `path`, or `<configDir>/aim.db` when omitted. */
export function resetDbForTests(path?: string): void {
  db?.sqlite.close();
  db = undefined;
  dbPath = path;
}
