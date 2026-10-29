/** One level of the directory picker, as `GET /api/fs/dirs` answers (the worker's `DirListing`). */
export interface DirListing {
  /** '' for the listing of the allowed roots themselves. */
  path: string;
  dirs: Array<{ name: string; path: string }>;
  free_bytes: number;
  is_mountpoint: boolean;
  roots: string[];
}

/** The URL listing the folders under `path`; the allowed roots for ''. */
export function dirsUrl(path: string): string {
  return path === '' ? '/api/fs/dirs' : `/api/fs/dirs?path=${encodeURIComponent(path)}`;
}

/** `p` without trailing separators, but a filesystem root (`/`, `C:\`) keeps its one. */
function trimmed(p: string): string {
  let end = p.length;
  while (end > 0 && (p[end - 1] === '/' || p[end - 1] === '\\')) end--;
  const bare = p.slice(0, end);
  return bare === '' || /^[A-Za-z]:$/.test(bare) ? p.slice(0, end + 1) : bare;
}

/** `p` as compared with a root: trimmed, with either separator. */
const comparable = (p: string): string => trimmed(p).replaceAll('\\', '/');

/**
 * The folder above `path` for the picker's `..`: undefined for the roots listing (''), at an
 * allowed root (nothing above it may be listed) and at the top of the filesystem. POSIX paths,
 * and Windows ones for a worker on a Windows host, which lists resolved paths (backslashes)
 * while its roots keep the spelling they were configured with.
 */
export function parentOf(path: string, roots: readonly string[]): string | undefined {
  if (path === '') return undefined;
  const here = trimmed(path);
  if (roots.some((root) => comparable(root) === comparable(here))) return undefined;
  const cut = Math.max(here.lastIndexOf('/'), here.lastIndexOf('\\'));
  if (cut < 0) return undefined;
  const parent = trimmed(here.slice(0, cut + 1));
  return parent === here ? undefined : parent;
}
