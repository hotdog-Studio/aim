import fs from 'node:fs';
import path from 'node:path';

/** Bytes free for an unprivileged writer on the filesystem holding `p`. */
export async function freeBytes(p: string): Promise<number> {
  const s = await fs.promises.statfs(p);
  return s.bsize * s.bavail;
}

/** True when `p` sits on a different device than its parent, or is a filesystem root. */
export async function isMountpoint(p: string): Promise<boolean> {
  const full = path.resolve(p);
  const parent = path.dirname(full);
  if (parent === full) return true;
  const [self, above] = await Promise.all([fs.promises.stat(full), fs.promises.stat(parent)]);
  return self.dev !== above.dev;
}

/**
 * True when `p` sits on a mounted filesystem other than the root one (R114): the nearest
 * mountpoint at or above `p` is not the filesystem root (`/`, `C:\`). So `/import/photos` on a
 * mounted `/import` is true, and a folder on the container's own disk is false. A path that cannot
 * be read is false. `probe` is `isMountpoint`; tests pass their own.
 */
export async function onMountedFilesystem(
  p: string,
  probe: (dir: string) => Promise<boolean> = isMountpoint,
): Promise<boolean> {
  try {
    return await mountedFrom(path.resolve(p), probe);
  } catch {
    return false;
  }
}

/** Walks up from `dir` to the first mountpoint; true unless that is the filesystem root. */
async function mountedFrom(dir: string, probe: (dir: string) => Promise<boolean>): Promise<boolean> {
  if (await probe(dir)) return dir !== path.parse(dir).root;
  const parent = path.dirname(dir);
  return parent !== dir && mountedFrom(parent, probe);
}

/** Removes everything inside `dir` and keeps `dir` itself; a missing `dir` is fine. */
export async function emptyDir(dir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  await Promise.all(entries.map((name) => fs.promises.rm(path.join(dir, name), { recursive: true, force: true })));
}

/** Recursive copy of `src` to `dst` that keeps file mtimes, which are part of the dedupe key. */
export async function copyDirPreservingMtimes(src: string, dst: string): Promise<void> {
  await fs.promises.cp(src, dst, { recursive: true, preserveTimestamps: true });
}

/**
 * Bytes of the config volume AIM keeps free beyond a job's own needs (D5, C4-04, C3-03): the volume holds `aim.db` and its WAL, so a
 * job's work dir never plans to fill it. The transform estimate and the Immich (CLI) staging both leave this much.
 */
export const WORK_RESERVE_BYTES = 1024 ** 3;
