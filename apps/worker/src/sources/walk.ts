import { constants } from 'node:fs';
import { access, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { SourceFile } from '@aim/core/plugins';
import { isWriteTestFile } from './write-test.ts';

/**
 * The folders Windows keeps at the top of a volume (lower case, compared in any case): the volume's index and tracking data and the
 * recycle bin. A card that carries one is read without it, on every platform (D63); only the FIRST segment is looked at, so a folder
 * of that name deeper down, or a longer name that starts with one, is the user's own.
 */
const SYSTEM_FOLDERS: ReadonlySet<string> = new Set(['system volume information', '$recycle.bin', 'recycler']);

/**
 * True when any segment starts with '.', or the basename starts with '._' (AppleDouble), or the first segment is a Windows system folder
 * (`SYSTEM_FOLDERS`). `.` and `..` are path steps, not hidden names: a camera that lists one has the file marked unsafe and
 * read as an error (R164), which hiding it would bury.
 */
export function isHiddenPath(relpath: string): boolean {
  const segments = relpath.split('/').filter((s) => s !== '' && s !== '.' && s !== '..');
  return segments.some((s) => s.startsWith('.')) || (segments[0] !== undefined && SYSTEM_FOLDERS.has(segments[0].toLowerCase()));
}

/** A file-system error as a walk reports it: its code (`EACCES`), else its message. */
export function errorText(e: unknown): string {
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

/**
 * `under` restricts the walk to one top-level directory, matched case-insensitively. `maxDepth`
 * caps the segments of a yielded relpath: a directory at that depth is not entered (`1` = the
 * root's own files).
 */
export interface WalkOptions { skipHidden: boolean; under?: string; maxDepth?: number }

/** One directory entry, `depth` segments below the root: a readable file, the subtree under a directory, or a read failure. */
async function* visit(abs: string, rel: string, depth: number, opts: WalkOptions): AsyncGenerator<SourceFile, void, undefined> {
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      yield* walk(abs, rel, depth, opts);
    } else if (st.isFile() && !isWriteTestFile(path.basename(abs), st)) {
      // The file `canWrite` makes (or a crash left) is nobody's data and no walk lists it (D116). This walker is shared with the card scans
      // (block cards, Windows drive cards, fake cards): a zero-byte regular file of that exact name is hidden from every walk, which is harmless on a
      // card because AIM never makes one there and a hidden file without an extension is never imported anyway.
      await access(abs, constants.R_OK);
      yield { relpath: rel, size: st.size, mtime: Math.round(st.mtimeMs) };
    }
  } catch (e) {
    yield failed(rel, e);
  }
}

/** The entries of the directory `depth` segments below the root; none once `maxDepth` is reached. */
async function* walk(abs: string, rel: string, depth: number, opts: WalkOptions): AsyncGenerator<SourceFile, void, undefined> {
  if (opts.maxDepth !== undefined && depth >= opts.maxDepth) return;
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
    if (opts.skipHidden && isHiddenPath(childRel)) continue;
    yield* visit(path.join(abs, name), childRel, depth + 1, opts);
  }
}

/** Walks `root` with lstat only: symlinks are never followed or yielded. Relpaths are POSIX. */
export async function* walkDir(root: string, opts: WalkOptions): AsyncIterable<SourceFile> {
  if (opts.under === undefined) {
    yield* walk(root, '', 0, opts);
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
    yield* walk(path.join(root, name), name, 1, opts);
  }
}
