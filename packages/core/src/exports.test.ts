import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };

const pkgDir = fileURLToPath(new URL('..', import.meta.url));
const exportsMap: Record<string, string> = pkg.exports;

// Entries the Next.js client bundle may import: no node:* module and no
// native SQLite driver may be reachable from them at runtime. './db',
// './media' (its thumbPath joins with node:path) and './retry' (it queries
// through './db') are server-only.
const CLIENT_SAFE = ['./plugins', './events', './settings', './secrets', './rules', './notifications', './layout', './upload', './drop', './util'];
const SERVER_ONLY = /^node:|^better-sqlite3$|^drizzle-orm\/better-sqlite3/;
// Runtime imports and re-exports only; `import type` / `export type` are erased.
const IMPORT_RE = /^\s*(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;

function runtimeImports(entry: string): string[] {
  const seen = new Set<string>();
  const bare = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, spec] of fs.readFileSync(file, 'utf8').matchAll(IMPORT_RE)) {
      if (spec!.startsWith('.')) visit(path.resolve(path.dirname(file), spec!));
      else bare.add(spec!);
    }
  };
  visit(path.resolve(pkgDir, entry));
  return [...bare];
}

test('package.json exports the full barrel and every subpath entry', () => {
  expect(Object.keys(exportsMap).sort()).toEqual(
    ['.', './db', './drop', './events', './layout', './media', './notifications', './plugins', './retry', './rules', './secrets', './settings', './upload', './util'],
  );
  for (const target of Object.values(exportsMap)) expect(fs.existsSync(path.resolve(pkgDir, target))).toBe(true);
  expect(pkg.sideEffects).toBe(false);
});

test.each(CLIENT_SAFE)('%s reaches no node:* module or native driver at runtime', (entry) => {
  const imports = runtimeImports(exportsMap[entry]!);
  expect(imports.filter((s) => SERVER_ONLY.test(s))).toEqual([]);
});

test('the full barrel does reach the SQLite driver (guards the import scan itself)', () => {
  expect(runtimeImports(exportsMap['.']!)).toEqual(expect.arrayContaining(['node:path', 'better-sqlite3']));
});
