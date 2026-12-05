import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { configDir } from './env.ts';
import { DatabaseNotReadyError } from './errors.ts';

let db: Db | undefined;
let dbPath: string | undefined;

/**
 * The web process's one connection to the shared SQLite file (WAL and
 * busy_timeout 5000, set by `openDb`). It never migrates: the worker owns the
 * migrations, and `/api/health` stays 503 until the schema version matches.
 */
export function getDb(): Db {
  if (db !== undefined) return db;
  const file = dbPath ?? join(configDir(), 'aim.db');
  // At the first start of a fresh install (the desktop app's per-user folder) the web can be asked before the worker has made
  // the folder, and the open would throw an untyped "directory does not exist". The web never makes the folder: the worker does.
  // A folder with no file yet is not waited for: the open makes an empty file there, as it always did (the Docker volume exists
  // before the web starts), and the worker migrates it.
  const folder = dirname(file);
  if (!existsSync(folder)) throw new DatabaseNotReadyError(folder);
  db = openDb(file);
  return db;
}

/** Closes the open connection; the next `getDb()` opens `path`, or `<configDir>/aim.db` when omitted. */
export function resetDbForTests(path?: string): void {
  db?.sqlite.close();
  db = undefined;
  dbPath = path;
}
