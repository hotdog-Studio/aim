import fs from 'node:fs';
import path from 'node:path';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';

/** Bytes free for an unprivileged writer on the filesystem holding `p`. */
export async function freeBytes(p: string): Promise<number> {
  const s = await fs.promises.statfs(p);
  return s.bsize * s.bavail;
}

/** `\\host\share`, then the end or a separator: a host and a share name (captured: the share root without its last separator). */
const UNC_SHARE = /^(\\\\[^\\]+\\[^\\]+)(?:\\|$)/;
const DRIVE_PATH = /^([A-Za-z]):\\/;
const SYSTEM_DRIVE = /^([A-Za-z]):/;

/**
 * Design 5.3 on Windows: the drive root (`E:\`) or share root (`\\host\share\`) of a path that is "mounted" in the sense of
 * `require_mountpoint`: on a UNC share, or on a drive other than the system drive (`SystemDrive`, `C:` when unset; compared without
 * case). Undefined for the system drive and for a relative, drive-relative (`E:photos`) or drive-less (`\photos`) path. Pure string
 * work: the disk is not asked.
 */
export function driveRootOf(p: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let plain = path.win32.normalize(p);
  if (plain.startsWith('\\\\?\\') || plain.startsWith('\\\\.\\')) {
    // `\\?\UNC\host\share` is a share, `\\?\E:\x` a drive path.
    plain = plain.slice(4);
    if (/^UNC\\/i.test(plain)) plain = `\\\\${plain.slice(4)}`;
  }
  const share = UNC_SHARE.exec(plain)?.[1];
  if (share !== undefined) return `${share}\\`;
  const drive = DRIVE_PATH.exec(plain)?.[1];
  const system = SYSTEM_DRIVE.exec(env.SystemDrive ?? '')?.[1] ?? 'C';
  return drive !== undefined && drive.toLowerCase() !== system.toLowerCase() ? `${drive}:\\` : undefined;
}

/** What `mountedNow` asks of a drive or share root: any answer is "there", a refusal or no answer is "not". */
export type RootStat = (root: string) => Promise<unknown>;

/**
 * How long a drive or share root has to answer before it counts as not there. A stat of a network share that is down can hang for a
 * minute or more; the health check runs every 60 s, so 5 s keeps one stuck share from stalling it while a slow, healthy share still passes.
 */
export const ROOT_STAT_TIMEOUT_MS = 5000;

/** What {@link boundedStat} ends in: the stat's answer, its refusal (ENOENT, UNKNOWN, ...), or no answer within the bound. */
export type BoundedStat<T> = { kind: 'answered'; value: T } | { kind: 'refused' } | { kind: 'timeout' };

/** A one-shot timer returning its cancel; tests fire these by hand. */
export type StatTimer = (fn: () => void, ms: number) => () => void;

const unrefTimer: StatTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  handle.unref?.();
  return () => clearTimeout(handle);
};

/**
 * `stat(root)` raced against `timeoutMs`: the one bounded stat (R1055). A refusal is an answer of its own, not a rejection. A stat of a mapped network drive that is down
 * can hold a libuv thread for a minute or more; the bound frees the CALLER, not the thread, so a caller that asks again must not start a
 * second stat of the same root while the first is still open (the card readers' lister keeps one per letter).
 */
export async function boundedStat<T>(root: string, stat: (root: string) => Promise<T>, timeoutMs: number, timer: StatTimer = unrefTimer): Promise<BoundedStat<T>> {
  let cancel: (() => void) | undefined;
  const silent = new Promise<BoundedStat<T>>((resolve) => {
    // A timer that fires gives the stat one more turn (D94): Node runs due timers before it hands out the file-system calls that finished
    // meanwhile, so after a long-held event loop a stat whose answer is already there would lose to its own timer. `setImmediate` runs after
    // that delivery; an answer that has arrived wins the race (it is first in it), a stat that is still open is a timeout one turn later.
    cancel = timer(() => {
      setImmediate(() => resolve({ kind: 'timeout' }));
    }, timeoutMs);
  });
  try {
    const answer = stat(root).then(
      (value): BoundedStat<T> => ({ kind: 'answered', value }),
      (): BoundedStat<T> => ({ kind: 'refused' }),
    );
    return await Promise.race([answer, silent]);
  } finally {
    cancel?.();
  }
}

/** `root` answered `stat` within `timeoutMs`. A rejection (ENOENT for a letter that went away, UNKNOWN for an empty reader slot) is no. */
async function rootAnswers(root: string, stat: RootStat, timeoutMs: number): Promise<boolean> {
  return (await boundedStat(root, stat, timeoutMs)).kind === 'answered';
}

/**
 * Whether the filesystem holding `p` is there right now, which the health check and the start-up `.part` sweep ask. Linux and macOS:
 * the same device test as `isMountpoint`. Windows: `driveRootOf(p)` exists and its root answers `statRoot` (default `fs.stat`) within
 * `timeoutMs`, so an unplugged drive, an empty reader slot and a share that is down are all "not mounted". `isMountpoint` stays the
 * pure test the Folder exporter's `require_mountpoint` asks at export time.
 */
export async function mountedNow(
  p: string,
  platform: Platform = currentPlatform(),
  env: NodeJS.ProcessEnv = process.env,
  statRoot: RootStat = (root) => fs.promises.stat(root),
  timeoutMs: number = ROOT_STAT_TIMEOUT_MS,
): Promise<boolean> {
  if (platform !== 'win32') return isMountpoint(p, platform, env);
  const root = driveRootOf(p, env);
  return root !== undefined && (await rootAnswers(root, statRoot, timeoutMs));
}

/**
 * True when `p` sits on a different device than its parent, or is a filesystem root (Linux and macOS). On Windows (`platform`) the
 * drive rule of `driveRootOf`, with no disk access; `env` names the system drive.
 */
export async function isMountpoint(p: string, platform: Platform = currentPlatform(), env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (platform === 'win32') return driveRootOf(p, env) !== undefined;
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
 * be read is false. `probe` is `mountedNow`; tests pass their own. On Windows the probe already judges the whole path by its
 * drive, so its answer for `p` itself is the answer (a drive root `E:\` is a mounted disk, not "the filesystem root"); the default
 * probe also asks the drive root (`statRoot`), so a drive that went away is not mounted.
 */
export async function onMountedFilesystem(
  p: string,
  probe?: (dir: string) => Promise<boolean>,
  platform: Platform = currentPlatform(),
  statRoot?: RootStat,
): Promise<boolean> {
  const asks = probe ?? ((dir: string) => mountedNow(dir, platform, process.env, statRoot));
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
export const RENAME_RETRY_WAITS_MS = [20, 40, 80, 160, 320, 400];

/** What a rename answers while an antivirus scanner, the indexer or a sync tool still holds a file for a moment. */
export const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Seams of {@link renameRetry}: tests replace both to fail the rename and skip the waits. */
export interface RenameRetryDeps {
  rename?: (src: string, dst: string) => Promise<void>;
  wait?: (ms: number) => Promise<void>;
  /** Asked before every attempt, the first included: false (the job was cancelled) means no rename is made or retried, and the answer is false. */
  keep?: () => boolean;
}

export const waitFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `rename(src, dst)` that retries a refusal with EPERM, EBUSY or EACCES at 20, 40, 80, 160, 320 and 400 ms (six retries,
 * about a second), on every platform; any other error surfaces at once, and after the sixth retry the original error does.
 * For a FINISHED file renamed into place only: an exclusive placement (`link`, whose EEXIST means "taken") never goes through it.
 */
export async function renameRetry(src: string, dst: string, deps: RenameRetryDeps = {}): Promise<boolean> {
  const move = deps.rename ?? fs.promises.rename;
  const wait = deps.wait ?? waitFor;
  for (let retry = 0; ; retry += 1) {
    if (deps.keep?.() === false) return false;
    try {
      await move(src, dst); // NOSONAR S9382: each retry follows the refusal before it
      return true;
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
