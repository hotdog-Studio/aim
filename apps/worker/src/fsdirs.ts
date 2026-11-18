import { readdir, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { allowedRootsOf, anyRootAllowed, configDirOf, currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { ForbiddenError, NotFoundError } from './errors.ts';
import { ROOT_STAT_TIMEOUT_MS, boundedStat, freeBytes, isMountpoint } from './fsutil.ts';
import type { RootStat, StatTimer } from './fsutil.ts';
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
export function underAllowedRoots(abs: string, roots: string[], platform: Platform = currentPlatform(), anyRoot = false): boolean {
  const real = realPathOf(abs, platform);
  if (real === undefined) return false;
  // Any folder allowed (D113): every absolute path that resolves passes. The caller says so, from `anyRootAllowed`.
  if (anyRoot) return pathFor(platform).isAbsolute(abs);
  return roots.some((root) => {
    const base = realPathOf(root, platform);
    return base !== undefined && isWithinRoot(real, base, platform);
  });
}

/**
 * `underAllowedRoots` for a path a person typed, judged by this environment's policy: any absolute path when any folder is allowed
 * (`anyRootAllowed`), else under `AIM_ALLOWED_ROOTS` (the import root when unset). A relative path is judged as written, never
 * resolved against the worker's folder, when any folder is allowed.
 */
export function underAllowedFolders(value: string, env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): boolean {
  const path = pathFor(platform);
  if (anyRootAllowed(env, platform)) {
    // With any folder allowed, the config folder (which holds the database, the worker token and the scripts) and what lies inside it is not one.
    return underAllowedRoots(value, [], platform, true) && !underConfigDir(value, env, platform);
  }
  return underAllowedRoots(path.resolve(value), allowedRoots(env, platform), platform);
}

/** What the picker's drive probe takes: the stat, its bound and timer, and the letters whose stat is still open. All default to the real ones. */
export interface DriveProbe {
  /** Asks a drive root; any answer is "there", a refusal is "not". Default `fs.promises.stat`. */
  stat?: RootStat;
  /** Default `ROOT_STAT_TIMEOUT_MS`, the bound the card lister uses. */
  timeoutMs?: number;
  /** A one-shot timer; tests fire it by hand. */
  timer?: StatTimer;
  /** The letters whose stat has not ended, with what a request can share of it; one stat per letter is ever open. Default the module's own map. */
  outstanding?: Map<string, OpenDriveProbe>;
}

/** The open stat of one letter: the bounded answer of the request that started it (later requests share it), and whether that bound has run out. */
export interface OpenDriveProbe {
  /** Whether the letter answered within the bound; settles when the bound runs out or the stat ends. */
  answer: Promise<boolean>;
  /** The bound ran out and the stat is still open: later requests leave the letter out at once. */
  expired: boolean;
}

/** The letters whose stat the picker has open now, across requests: a mapped drive that is down holds its thread for a minute or more, and is not asked again meanwhile. */
const drivesOutstanding = new Map<string, OpenDriveProbe>();

/**
 * The drive letters A-Z whose root answers a stat within the bound, as `A:\`: all 26 probed together on `boundedStat` (the card lister's probe,
 * `fsutil.ts`), never a synchronous call, so a drive that is down cannot hold the worker's event loop. A request that finds a letter's stat
 * open shares its bounded answer, so overlapping requests get the same list; a letter is left out when its probe ran into the bound or the
 * system said it is not there. Once the bound has run out, later requests leave the letter out without waiting and without a second stat, until
 * the first stat has ended.
 */
export async function existingDrives(probe: DriveProbe = {}): Promise<string[]> {
  const asks = probe.stat ?? ((root: string) => stat(root));
  const outstanding = probe.outstanding ?? drivesOutstanding;
  const timeoutMs = probe.timeoutMs ?? ROOT_STAT_TIMEOUT_MS;
  const letters = Array.from({ length: 26 }, (_, i) => String.fromCodePoint(65 + i));
  const there = await Promise.all(
    letters.map(async (letter) => {
      const open = outstanding.get(letter);
      if (open !== undefined) return open.expired ? false : await open.answer;
      const entry: OpenDriveProbe = { answer: Promise.resolve(false), expired: false };
      outstanding.set(letter, entry);
      // The letter stays open until its own stat ends, whenever that is: a late answer is never raced by a second stat.
      const tracked = async (root: string): Promise<unknown> => {
        try {
          return await asks(root);
        } finally {
          if (outstanding.get(letter) === entry) outstanding.delete(letter);
        }
      };
      entry.answer = boundedStat(`${letter}:\\`, tracked, timeoutMs, probe.timer).then((outcome) => {
        entry.expired = outcome.kind === 'timeout';
        return outcome.kind === 'answered';
      });
      return await entry.answer;
    }),
  );
  return letters.filter((_, i) => there[i]).map((letter) => `${letter}:\\`);
}

/**
 * The roots the directory picker starts from: `/` on POSIX and the drives that answer now on Windows when any folder is allowed
 * (`anyRootAllowed`), else the allowed roots.
 */
export async function pickerRoots(env: NodeJS.ProcessEnv, platform: Platform = currentPlatform(), probe?: DriveProbe): Promise<string[]> {
  if (!anyRootAllowed(env, platform)) return allowedRoots(env, platform);
  return platform === 'win32' ? await existingDrives(probe) : ['/'];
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
 * resolved first and must be one of `roots` or lie below one (any absolute path, bar the config folder and what is inside it, when any folder
 * is allowed), else ForbiddenError; without `p`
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
  const anyRoot = anyRootAllowed(env, platform);
  // With any folder allowed a relative path would mean the worker's own folder: the picker only walks absolute ones.
  if (anyRoot && !path.isAbsolute(p)) throw new ForbiddenError('Path must be absolute');
  const abs = path.resolve(p);
  if (!underAllowedRoots(abs, roots, platform, anyRoot)) {
    // A folder that refuses us is not "outside": say so when the path as written lies under a root (any path does, with any folder allowed).
    if (resolveReal(abs, platform).denied === true && (anyRoot || roots.some((root) => isWithinRoot(abs, path.resolve(root), platform)))) {
      throw new ForbiddenError(`Cannot access ${abs}`);
    }
    throw new ForbiddenError('Path is outside the allowed roots');
  }
  // With any folder allowed the config folder is not an allowed folder: refused as a path outside, and not offered as a child to browse into.
  if (anyRoot && underConfigDir(abs, env, platform)) throw new ForbiddenError('Path is outside the allowed roots');
  const hidden = anyRoot ? [path.resolve(configDirOf(env, platform)), realPathOf(configDirOf(env, platform), platform)] : [];
  const dirs = (await entriesOf(abs))
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .filter((e) => !hidden.some((h) => h !== undefined && isWithinRoot(path.join(abs, e.name), h, platform)))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ name, path: path.join(abs, name) }));
  const [free, mountpoint] = await Promise.all([freeBytes(abs), isMountpoint(abs, platform, env)]);
  return { path: abs, dirs, free_bytes: free, is_mountpoint: mountpoint, roots, platform };
}
