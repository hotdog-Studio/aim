import { existsSync, readdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

/** Every file under `root`, as sorted POSIX paths relative to it. */
export async function tree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * The `.part` files under `root` right now, as POSIX paths; for a check inside a copy's progress
 * callback, where nothing may be awaited. A `root` that is not there yet holds none.
 */
export function partFilesSync(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.part'))
    .map((e) => path.join(e.parentPath, e.name).split(path.sep).join('/'));
}
