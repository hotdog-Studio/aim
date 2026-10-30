import { constants } from 'node:fs';
import { access, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { SourceFile } from '@aim/core/plugins';

/**
 * True when any segment starts with '.', or the basename starts with '._' (AppleDouble). `.` and
 * `..` are path steps, not hidden names: a camera that lists one has the file marked unsafe and
 * read as an error (R164), which hiding it would bury.
 */
export function isHiddenPath(relpath: string): boolean {
  const segments = relpath.split('/').filter((s) => s !== '' && s !== '.' && s !== '..');
  return segments.some((s) => s.startsWith('.'));
}

function errorText(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return code ?? (e instanceof Error ? e.message : String(e));
}

function failed(relpath: string, e: unknown): SourceFile {
  return { relpath, size: 0, mtime: 0, readError: errorText(e) };
}

/** Plain UTF-16 code-unit order (what a bare `sort()` does), never locale order. */
export function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** One directory entry: a readable file, the subtree under a directory, or a read failure. */
async function* visit(
  abs: string,
  rel: string,
  skipHidden: boolean,
): AsyncGenerator<SourceFile, void, undefined> {
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      yield* walk(abs, rel, skipHidden);
    } else if (st.isFile()) {
      await access(abs, constants.R_OK);
      yield { relpath: rel, size: st.size, mtime: Math.round(st.mtimeMs) };
    }
  } catch (e) {
    yield failed(rel, e);
  }
}

async function* walk(
  abs: string,
  rel: string,
  skipHidden: boolean,
): AsyncGenerator<SourceFile, void, undefined> {
  let names: string[];
  try {
    names = await readdir(abs);
  } catch (e) {
    yield failed(rel === '' ? '.' : rel, e);
    return;
  }
  names.sort(compareCodeUnits);
  for (const name of names) {
    const childRel = rel === '' ? name : `${rel}/${name}`;
    if (skipHidden && isHiddenPath(childRel)) continue;
    yield* visit(path.join(abs, name), childRel, skipHidden);
  }
}

/**
 * Walks `root` with lstat only: symlinks are never followed or yielded. Relpaths are POSIX.
 * `under` restricts the walk to one top-level directory, matched case-insensitively.
 */
export async function* walkDir(
  root: string,
  opts: { skipHidden: boolean; under?: string },
): AsyncIterable<SourceFile> {
  if (opts.under === undefined) {
    yield* walk(root, '', opts.skipHidden);
    return;
  }
  let names: string[];
  try {
    names = await readdir(root);
  } catch (e) {
    yield failed('.', e);
    return;
  }
  const wanted = opts.under.toLowerCase();
  names.sort(compareCodeUnits);
  for (const name of names) {
    if (name.toLowerCase() !== wanted) continue;
    if (opts.skipHidden && isHiddenPath(name)) continue;
    try {
      const st = await lstat(path.join(root, name));
      if (!st.isDirectory()) continue;
    } catch (e) {
      yield failed(name, e);
      continue;
    }
    yield* walk(path.join(root, name), name, opts.skipHidden);
  }
}
