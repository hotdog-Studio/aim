import { readdir } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { allowedRootsOf, configDirOf, currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { ForbiddenError, NotFoundError } from './errors.ts';
import { freeBytes, isMountpoint } from './fsutil.ts';
import { isWithinRoot, pathFor } from './root-compare.ts';

export { ForbiddenError } from './errors.ts';

/** One level of the directory picker: the subfolders of `path`, or the allowed roots when `path` is ''. */
export interface DirListing {
  path: string;
  dirs: Array<{ name: string; path: string }>;
  free_bytes: number;
  is_mountpoint: boolean;
  roots: string[];
  /** The worker's operating system: the picker notes "not a mountpoint" only for a Linux worker (design 5.3). */
  platform: Platform;
}

/** `AIM_ALLOWED_ROOTS` split on the platform's delimiter (`:` on Linux, `;` on Windows); the platform's import root when empty (`@aim/core/platform`). */
export function allowedRoots(env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): string[] {
  return allowedRootsOf(env, platform);
}

/** `p` resolved through symlinks, or why it was not: `denied` when a folder on the way refuses us (EACCES, EPERM). */
interface Resolved {
  real?: string;
  denied?: boolean;
}

/**
 * `p` resolved through symlinks: the path itself when it exists, else its nearest existing parent's
 * real path with the missing rest appended (a file a plugin is about to create has no real path yet).
 * A path that cannot be resolved for any other reason (a symlink loop, no permission) has no real
 * path, which `underAllowedRoots` reads as outside (fail closed); `denied` tells the directory picker
 * that permission was the reason, so it says "Cannot access" and not "outside the allowed roots".
 */
function resolveReal(p: string, platform: Platform): Resolved {
  const path = pathFor(platform);
  const abs = path.resolve(p);
  const missing: string[] = [];
  for (let at = abs; ; at = path.dirname(at)) {
    try {
      return { real: path.join(realpathSync.native(at), ...missing) };
    } catch (e) {
      const parent = path.dirname(at);
      if (!isMissing(e)) return { denied: isDenied(e) };
      if (parent === at) return { real: abs };
      missing.unshift(path.basename(at));
    }
  }
}

const realPathOf = (p: string, platform: Platform): string | undefined => resolveReal(p, platform).real;

/**
 * Whether the absolute path `abs` is one of `roots` or lies below one, judged on real paths: a
 * symlink inside a root that leads out of it does not pass, and `..` cannot climb out. `abs` need
 * not exist yet. A built-in transform's path option is checked with this (R533), as the
 * directory picker is. On Windows (`platform`) the comparison ignores case and treats `/` as `\` (`isWithinRoot`): a root typed
 * `d:/Photos/` is the root `D:\Photos`.
 */
export function underAllowedRoots(abs: string, roots: string[], platform: Platform = currentPlatform()): boolean {
  const real = realPathOf(abs, platform);
  if (real === undefined) return false;
  return roots.some((root) => {
    const base = realPathOf(root, platform);
    return base !== undefined && isWithinRoot(real, base, platform);
  });
}

/**
 * Whether the absolute path `abs` is the config folder (`AIM_CONFIG_DIR`, the platform's config folder when unset) or lies below it, on real paths like
 * `underAllowedRoots`. A path that cannot be resolved is not reported as inside: the roots policy is not this check's to enforce (D12).
 */
export function underConfigDir(abs: string, env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): boolean {
  const real = realPathOf(abs, platform);
  const base = realPathOf(configDirOf(env, platform), platform);
  return real !== undefined && base !== undefined && isWithinRoot(real, base, platform);
}

const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const isMissing = (e: unknown): boolean => codeOf(e) === 'ENOENT' || codeOf(e) === 'ENOTDIR';
const isDenied = (e: unknown): boolean => codeOf(e) === 'EACCES' || codeOf(e) === 'EPERM';

async function entriesOf(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (isMissing(e)) throw new NotFoundError(`No such folder: ${dir}`);
    if (isDenied(e)) throw new ForbiddenError(`Cannot access ${dir}`);
    throw e;
  }
}

/**
 * The subfolders of `p` (hidden ones left out, sorted by name) with its free space. `p` is
 * resolved first and must be one of `roots` or lie below one, else ForbiddenError; without `p`
 * the listing holds the roots themselves. `is_mountpoint` on Windows is the drive rule of `isMountpoint` (`env` names the system
 * drive); the listing carries `platform` so the picker knows which worker it is talking to.
 */
export async function listDirs(
  p: string | undefined,
  roots: string[],
  platform: Platform = currentPlatform(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<DirListing> {
  if (p === undefined || p === '') {
    return { path: '', dirs: roots.map((r) => ({ name: r, path: r })), free_bytes: 0, is_mountpoint: false, roots, platform };
  }
  const path = pathFor(platform);
  const abs = path.resolve(p);
  if (!underAllowedRoots(abs, roots, platform)) {
    // A folder that refuses us is not "outside": say so when the path as written lies under a root.
    if (resolveReal(abs, platform).denied === true && roots.some((root) => isWithinRoot(abs, path.resolve(root), platform))) {
      throw new ForbiddenError(`Cannot access ${abs}`);
    }
    throw new ForbiddenError('Path is outside the allowed roots');
  }
  const dirs = (await entriesOf(abs))
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ name, path: path.join(abs, name) }));
  const [free, mountpoint] = await Promise.all([freeBytes(abs), isMountpoint(abs, platform, env)]);
  return { path: abs, dirs, free_bytes: free, is_mountpoint: mountpoint, roots, platform };
}
