import { readdir } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { ForbiddenError, NotFoundError } from './errors.ts';
import { freeBytes, isMountpoint } from './fsutil.ts';

export { ForbiddenError } from './errors.ts';

/** One level of the directory picker: the subfolders of `path`, or the allowed roots when `path` is ''. */
export interface DirListing {
  path: string;
  dirs: Array<{ name: string; path: string }>;
  free_bytes: number;
  is_mountpoint: boolean;
  roots: string[];
}

const DEFAULT_ROOTS = ['/import'];

/** `AIM_ALLOWED_ROOTS` split on the path delimiter (`:` on Linux, `;` on Windows); `/import` when empty. */
export function allowedRoots(env: NodeJS.ProcessEnv): string[] {
  const roots = (env.AIM_ALLOWED_ROOTS ?? '')
    .split(path.delimiter)
    .map((r) => r.trim())
    .filter((r) => r !== '');
  return roots.length > 0 ? roots : [...DEFAULT_ROOTS];
}

/** Whether the absolute path `abs` is `base` itself or lies below it. */
function isWithin(abs: string, base: string): boolean {
  // A filesystem root already ends in a separator.
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return abs === base || abs.startsWith(prefix);
}

/**
 * `p` resolved through symlinks: the path itself when it exists, else its nearest existing parent's
 * real path with the missing rest appended (a file a plugin is about to create has no real path yet).
 * A path that cannot be resolved for any other reason (a symlink loop, no permission) has no real
 * path: undefined, which `underAllowedRoots` reads as outside (fail closed).
 */
function realPathOf(p: string): string | undefined {
  const abs = path.resolve(p);
  const missing: string[] = [];
  for (let at = abs; ; at = path.dirname(at)) {
    try {
      return path.join(realpathSync.native(at), ...missing);
    } catch (e) {
      const parent = path.dirname(at);
      if (!isMissing(e)) return undefined;
      if (parent === at) return abs;
      missing.unshift(path.basename(at));
    }
  }
}

/**
 * Whether the absolute path `abs` is one of `roots` or lies below one, judged on real paths: a
 * symlink inside a root that leads out of it does not pass, and `..` cannot climb out. `abs` need
 * not exist yet. A built-in transform's path option is checked with this (R533), as the
 * directory picker is.
 */
export function underAllowedRoots(abs: string, roots: string[]): boolean {
  const real = realPathOf(abs);
  if (real === undefined) return false;
  return roots.some((root) => {
    const base = realPathOf(root);
    return base !== undefined && isWithin(real, base);
  });
}

const isMissing = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

async function entriesOf(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (isMissing(e)) throw new NotFoundError(`No such folder: ${dir}`);
    throw e;
  }
}

/**
 * The subfolders of `p` (hidden ones left out, sorted by name) with its free space. `p` is
 * resolved first and must be one of `roots` or lie below one, else ForbiddenError; without `p`
 * the listing holds the roots themselves.
 */
export async function listDirs(p: string | undefined, roots: string[]): Promise<DirListing> {
  if (p === undefined || p === '') {
    return { path: '', dirs: roots.map((r) => ({ name: r, path: r })), free_bytes: 0, is_mountpoint: false, roots };
  }
  const abs = path.resolve(p);
  if (!underAllowedRoots(abs, roots)) throw new ForbiddenError('Path is outside the allowed roots');
  const dirs = (await entriesOf(abs))
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ name, path: path.join(abs, name) }));
  const [free, mountpoint] = await Promise.all([
    freeBytes(abs),
    process.platform === 'win32' ? Promise.resolve(false) : isMountpoint(abs),
  ]);
  return { path: abs, dirs, free_bytes: free, is_mountpoint: mountpoint, roots };
}
