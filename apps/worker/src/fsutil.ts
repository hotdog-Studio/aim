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
