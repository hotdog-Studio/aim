// The one place the worker decides "same root" and "inside this root" (Task 184, design 5.3). It takes the platform, so a
// Windows root typed `d:/Photos/` is the root `D:\Photos` whatever machine the code runs on, and Linux and macOS keep the exact
// comparison they always had. Pure string work: nothing here touches the disk.
import path from 'node:path';
import type { Platform } from '@aim/core/platform';

/** The `node:path` module of `platform`, whatever the host: Windows paths are walked with `path.win32`, the others with `path.posix`. */
export function pathFor(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * What two spellings of a root must share to be one root. On Windows: normalised (`/` is `\`, repeats collapse, `..` resolves),
 * without a trailing separator (a drive root `d:\` and a share root `\\nas\share\` keep theirs) and lower-cased; NTFS's own case
 * table differs from `toLowerCase` for a handful of characters, which is accepted. On Linux and macOS the path itself.
 */
export function rootKey(p: string, platform: Platform): string {
  if (platform !== 'win32') return p;
  const normal = path.win32.normalize(p);
  const keep = path.win32.parse(normal).root.length;
  let end = normal.length;
  while (end > keep && normal[end - 1] === '\\') end--;
  return normal.slice(0, end).toLowerCase();
}

/** Whether `a` and `b` name the same root (`rootKey`). */
export const sameRoot = (a: string, b: string, platform: Platform): boolean => rootKey(a, platform) === rootKey(b, platform);

/** Whether the absolute path `abs` is `base` itself or lies below it, by `rootKey` on Windows and by exact prefix elsewhere. */
export function isWithinRoot(abs: string, base: string, platform: Platform): boolean {
  const sep = platform === 'win32' ? '\\' : '/';
  const [a, b] = [rootKey(abs, platform), rootKey(base, platform)];
  // A filesystem root already ends in a separator.
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
}

/** `roots` with each root once: the first spelling of every `rootKey` stays. */
export function dedupeRoots(roots: readonly string[], platform: Platform): string[] {
  const seen = new Set<string>();
  return roots.filter((root) => {
    const key = rootKey(root, platform);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
