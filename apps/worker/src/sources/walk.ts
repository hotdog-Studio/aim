import { constants } from 'node:fs';
import { access, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { SourceFile } from '@aim/core/plugins';

/** True when any segment starts with '.', or the basename starts with '._' (AppleDouble). */
export function isHiddenPath(relpath: string): boolean {
  const segments = relpath.split('/').filter((s) => s !== '');
  return segments.some((s) => s.startsWith('.'));
}

function errorText(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return code ?? (e instanceof Error ? e.message : String(e));
}

function failed(relpath: string, e: unknown): SourceFile {
  return { relpath, size: 0, mtime: 0, readError: errorText(e) };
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
  names.sort();
  for (const name of names) {
    const childRel = rel === '' ? name : `${rel}/${name}`;
    if (skipHidden && isHiddenPath(childRel)) continue;
    const childAbs = path.join(abs, name);
    try {
      const st = await lstat(childAbs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        yield* walk(childAbs, childRel, skipHidden);
      } else if (st.isFile()) {
        await access(childAbs, constants.R_OK);
        yield { relpath: childRel, size: st.size, mtime: Math.round(st.mtimeMs) };
      }
    } catch (e) {
      yield failed(childRel, e);
    }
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
  for (const name of names.sort()) {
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
