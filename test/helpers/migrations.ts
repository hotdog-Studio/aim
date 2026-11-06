import fs from 'node:fs';
import path from 'node:path';
import { coreMigrationsFolder } from '../../packages/core/src/db/open.ts';

interface Journal {
  entries: Array<{ tag: string }>;
}

function readJournal(): Journal {
  return JSON.parse(fs.readFileSync(path.join(coreMigrationsFolder(), 'meta', '_journal.json'), 'utf8')) as Journal;
}

/** The tags of core's migrations, in the order they run. */
export function migrationTags(): string[] {
  return readJournal().entries.map((e) => e.tag);
}

/**
 * A copy of core's migrations folder, made under `dir`, whose journal lists only its first `count`
 * entries: it migrates a database to version `count`.
 */
export function firstMigrations(count: number, dir: string): string {
  const full = coreMigrationsFolder();
  const journal = readJournal();
  const folder = path.join(dir, `first-${count}`);
  fs.mkdirSync(path.join(folder, 'meta'), { recursive: true });
  const entries = journal.entries.slice(0, count);
  for (const entry of entries) fs.copyFileSync(path.join(full, `${entry.tag}.sql`), path.join(folder, `${entry.tag}.sql`));
  fs.writeFileSync(path.join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
  return folder;
}
