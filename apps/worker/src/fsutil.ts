import fs from 'node:fs';
import path from 'node:path';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';

/** Bytes free for an unprivileged writer on the filesystem holding `p`. */
export async function freeBytes(p: string): Promise<number> {
  const s = await fs.promises.statfs(p);
  return s.bsize * s.bavail;
}

/** `\\host\share`, then the end or a separator: a host and a share name. */
const UNC_SHARE = /^\\\\[^\\]+\\[^\\]+(?:\\|$)/;
const DRIVE_PATH = /^([A-Za-z]):\\/;
const SYSTEM_DRIVE = /^([A-Za-z]):/;

/**
 * Design 5.3 on Windows: a path is "mounted" when it is on a UNC share, or on a drive other than the system drive (`SystemDrive`,
 * `C:` when unset; compared without case). A relative, drive-relative (`E:photos`) or drive-less (`\photos`) path is not. The disk
 * is not asked: whether the drive exists is the export's own error to give.
 */
function onWindowsMount(p: string, env: NodeJS.ProcessEnv): boolean {
  let plain = path.win32.normalize(p);
  if (plain.startsWith('\\\\?\\') || plain.startsWith('\\\\.\\')) {
    // `\\?\UNC\host\share` is a share, `\\?\E:\x` a drive path.
    plain = plain.slice(4);
    if (/^UNC\\/i.test(plain)) plain = `\\\\${plain.slice(4)}`;
  }
  if (UNC_SHARE.test(plain)) return true;
  const drive = DRIVE_PATH.exec(plain)?.[1];
  const system = SYSTEM_DRIVE.exec(env.SystemDrive ?? '')?.[1] ?? 'C';
  return drive !== undefined && drive.toLowerCase() !== system.toLowerCase();
}

/**
 * True when `p` sits on a different device than its parent, or is a filesystem root (Linux and macOS). On Windows (`platform`) the
 * drive rule of `onWindowsMount`, with no disk access; `env` names the system drive.
 */
export async function isMountpoint(p: string, platform: Platform = currentPlatform(), env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (platform === 'win32') return onWindowsMount(p, env);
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
 * be read is false. `probe` is `isMountpoint`; tests pass their own. On Windows the probe already judges the whole path by its
 * drive, so its answer for `p` itself is the answer (a drive root `E:\` is a mounted disk, not "the filesystem root").
 */
export async function onMountedFilesystem(
  p: string,
  probe?: (dir: string) => Promise<boolean>,
  platform: Platform = currentPlatform(),
): Promise<boolean> {
  const asks = probe ?? ((dir: string) => isMountpoint(dir, platform));
  try {
    return platform === 'win32' ? await asks(path.win32.resolve(p)) : await mountedFrom(path.resolve(p), asks);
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
  // maxRetries/retryDelay: a file an antivirus scanner or the indexer still holds is retried, not a failed start (design 5.3).
  await Promise.all(
    entries.map((name) => fs.promises.rm(path.join(dir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
}

/** The waits before each retry of a refused rename: six retries, about one second in all (design 5.3). */
const RENAME_RETRY_WAITS_MS = [20, 40, 80, 160, 320, 400];

/** What a rename answers while an antivirus scanner, the indexer or a sync tool still holds a file for a moment. */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Seams of {@link renameRetry}: tests replace both to fail the rename and skip the waits. */
export interface RenameRetryDeps {
  rename?: (src: string, dst: string) => Promise<void>;
  wait?: (ms: number) => Promise<void>;
}

const waitFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `rename(src, dst)` that retries a refusal with EPERM, EBUSY or EACCES at 20, 40, 80, 160, 320 and 400 ms (six retries,
 * about a second), on every platform; any other error surfaces at once, and after the sixth retry the original error does.
 * For a FINISHED file renamed into place only: an exclusive placement (`link`, whose EEXIST means "taken") never goes through it.
 */
export async function renameRetry(src: string, dst: string, deps: RenameRetryDeps = {}): Promise<void> {
  const move = deps.rename ?? fs.promises.rename;
  const wait = deps.wait ?? waitFor;
  for (let retry = 0; ; retry += 1) {
    try {
      await move(src, dst); // NOSONAR S9382: each retry follows the refusal before it
      return;
    } catch (err) {
      const pause = RENAME_RETRY_WAITS_MS[retry];
      const code = (err as NodeJS.ErrnoException).code;
      if (pause === undefined || code === undefined || !RENAME_RETRY_CODES.has(code)) throw err;
      await wait(pause); // NOSONAR S9382: the wait before the next attempt
    }
  }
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
