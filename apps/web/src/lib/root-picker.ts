/** One level of the directory picker, as `GET /api/fs/dirs` answers (the worker's `DirListing`). */
export interface DirListing {
  /** '' for the listing of the allowed roots themselves. */
  path: string;
  dirs: Array<{ name: string; path: string }>;
  free_bytes: number;
  is_mountpoint: boolean;
  roots: string[];
  /**
   * The worker's operating system. A string union and not an import of `@aim/core/platform` (server-only code the browser must
   * not load); a type-level test keeps it equal to that `Platform`.
   */
  platform: 'linux' | 'win32' | 'darwin';
}

/** Whether the picker says "not a mountpoint" for a folder: only for a Linux worker, where the note means something (design 5.3). */
export const notesMountpoint = (listing: Pick<DirListing, 'platform'>): boolean => listing.platform === 'linux';

/**
 * Whether `value` starts with a scheme (`rest:https://…`, `s3:bucket`, `b2:bucket:path`, `rclone:remote:path`): it names a place that is
 * not a folder of this computer. A drive letter (`C:\`) is one letter and is not a scheme. A field that also takes a URL (restic's
 * repository) can hold one, also after a leading space (what a paste brings); the folder list is never asked about it.
 */
export const hasScheme = (value: string): boolean => /^[A-Za-z][A-Za-z0-9+.-]+:/.test(value.trimStart());

/** What the picker lists first for a field's text: the text's folder, or the allowed roots when it is empty or is not a folder (a URL). */
export const browseStart = (text: string): string => (hasScheme(text) ? '' : text);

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

/** A drive-letter path (`D:/…`) or a UNC one (`//host/…`), in the slash form of `comparable`. */
const WINDOWS_SHAPE = /^(?:[A-Za-z]:\/|\/\/[^/])/;

/**
 * `p` as compared with a root: trimmed, with either separator, and without case when it is a drive-letter or UNC path. The browser
 * does not know the worker's system, so the shape of the path decides (`DirListing.platform` is only for the mountpoint note); a POSIX
 * path stays case-sensitive.
 */
function comparable(p: string): string {
  const slashed = trimmed(p).replaceAll('\\', '/');
  return WINDOWS_SHAPE.test(slashed) ? slashed.toLowerCase() : slashed;
}

/** `\\host\share` (either slash): the top of a share, which nothing above can be listed from. */
const isShareRoot = (p: string): boolean => /^\/\/[^/]+\/[^/]+$/.test(comparable(p));

/**
 * The folder above `path` for the picker's `..`: undefined for the roots listing (''), at an
 * allowed root (nothing above it may be listed) and at the top of the filesystem. POSIX paths,
 * and Windows ones for a worker on a Windows host, which lists resolved paths (backslashes)
 * while its roots keep the spelling they were configured with.
 */
export function parentOf(path: string, roots: readonly string[]): string | undefined {
  if (path === '') return undefined;
  const here = trimmed(path);
  if (roots.some((root) => comparable(root) === comparable(here)) || isShareRoot(here)) return undefined;
  const cut = Math.max(here.lastIndexOf('/'), here.lastIndexOf('\\'));
  if (cut < 0) return undefined;
  const parent = trimmed(here.slice(0, cut + 1));
  return parent === here ? undefined : parent;
}
