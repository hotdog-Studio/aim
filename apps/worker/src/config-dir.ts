// The config folder at start-up (design 5.2, 5.4): private on Windows, and one AIM per folder on every platform.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link, mkdir as fsMkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultDirs } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { SourceRunner } from '@aim/core/plugins';
import { messageOf } from './errors.ts';

/** The lock file in the config folder; `node start.mjs stop` reads it and waits for it to go (Task 189). */
export const LOCK_FILE = 'aim.lock';

/** The exit code of a start that finds another AIM on the same config folder. */
export const ALREADY_RUNNING_EXIT = 3;

/** The grant: SYSTEM and Administrators by well-known SID (icacls takes `*SID`), whatever language Windows speaks. */
const SYSTEM_SID = '*S-1-5-18';
const ADMINISTRATORS_SID = '*S-1-5-32-544';
/** The trustees of the private list besides the account running AIM, as they stand in an SDDL (alias or SID). */
const KEPT_TRUSTEES = new Set(['SY', 'S-1-5-18', 'BA', 'S-1-5-32-544']);
/** Names for the trustees a folder inherited from %ProgramData% most often has, for the alert only (the check compares SIDs); any other is shown as it is. */
const TRUSTEE_NAMES: Record<string, string> = {
  WD: 'Everyone',
  'S-1-1-0': 'Everyone',
  BU: 'BUILTIN\\Users',
  'S-1-5-32-545': 'BUILTIN\\Users',
  AU: 'NT AUTHORITY\\Authenticated Users',
  'S-1-5-11': 'NT AUTHORITY\\Authenticated Users',
  CO: 'CREATOR OWNER',
  'S-1-3-0': 'CREATOR OWNER',
  IU: 'NT AUTHORITY\\INTERACTIVE',
  'S-1-5-4': 'NT AUTHORITY\\INTERACTIVE',
  NU: 'NT AUTHORITY\\NETWORK',
  'S-1-5-2': 'NT AUTHORITY\\NETWORK',
};

/** The Windows config folder could not be made private and is the default one: AIM does not start. */
export class ConfigDirNotPrivate extends Error {
  constructor(dir: string, reason: string) {
    super(
      `AIM could not make its config folder ${dir} private (${reason}). Set AIM_CONFIG_DIR to a folder in your own user profile, for example C:\\Users\\<you>\\AppData\\Local\\AIM, and start AIM again.`,
    );
    this.name = 'ConfigDirNotPrivate';
  }
}

/** Another AIM holds the lock on this config folder. */
export class AlreadyRunning extends Error {
  readonly pid: number;
  constructor(pid: number) {
    super(`AIM is already running on this config folder (process ${pid})`);
    this.name = 'AlreadyRunning';
    this.pid = pid;
  }
}

/** What `main.ts` prints and exits with for a start that one of the errors above stopped; undefined for any other error. */
export function startFailure(error: unknown): { code: number; message: string } | undefined {
  if (error instanceof AlreadyRunning) return { code: ALREADY_RUNNING_EXIT, message: error.message };
  if (error instanceof ConfigDirNotPrivate) return { code: 1, message: error.message };
  return undefined;
}

export interface ConfigDirDeps {
  /** Runs `icacls` (the worker's `sys.ts` `run`; tests pass a recorder). */
  run: SourceRunner;
  /** A line in the worker's log. */
  log(line: string): void;
  /** Raises one `system.error` (the notifications are not up yet at start-up; the worker queues it). Default: the log only. */
  report?(message: string): void;
  /** For `SystemRoot`, `USERDOMAIN`, `USERNAME`, `AIM_ALLOWED_ROOTS`. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** The account running AIM, as icacls names it. Default `USERDOMAIN\USERNAME` from the environment, else the OS's user name. */
  account?: string;
  /** Default `fs.promises.mkdir`; it resolves with the first folder it created, or undefined when the folder was there. */
  mkdir?: (dir: string, options: { recursive: true }) => Promise<string | undefined>;
  /** Removes an empty folder (the one AIM created and could not make private). Default `fs.promises.rmdir`. */
  rmdir?: (dir: string) => Promise<unknown>;
  /** Where `icacls /save` writes the list for the check (it is removed afterwards). Default a new name in the OS temp folder. */
  tempFile?: () => string;
  /** Reads that file. Default `fs.promises.readFile`. */
  readFile?: (file: string) => Promise<Buffer>;
  /** Removes it. Default `fs.promises.rm` with `force`. */
  removeFile?: (file: string) => Promise<unknown>;
}

/** The account running AIM as `DOMAIN\name`; the environment first because `os.userInfo()` leaves the domain out, which the read-back needs. */
export function accountOf(env: NodeJS.ProcessEnv, osUser: () => string = () => os.userInfo().username): string {
  const name = env.USERNAME || osUser();
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${name}` : name;
}

/** `icacls.exe` at its fixed place under `%SystemRoot%\System32` (never found on PATH). */
export function icaclsPath(env: NodeJS.ProcessEnv): string {
  return path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
}

/** The arguments that make `dir` private: the parent's entries removed, full control for the account, SYSTEM and Administrators only. */
export function icaclsGrantArgs(dir: string, account: string): string[] {
  return [dir, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`, `${SYSTEM_SID}:(OI)(CI)F`, `${ADMINISTRATORS_SID}:(OI)(CI)F`];
}

/** `whoami.exe` at its fixed place under `%SystemRoot%\System32`. */
export function whoamiPath(env: NodeJS.ProcessEnv): string {
  return path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
}

/** The account's SID in what `whoami /user /fo csv /nh` prints (`"domain\name","S-1-5-21-…"`): the SID is the same in every language. */
export function ownSidOf(output: string): string | undefined {
  return /S-1-\d+(?:-\d+)+/.exec(output)?.[0];
}

/**
 * The trustees of the ALLOW entries in the SDDL `icacls <dir> /save <file>` writes (a first line with the folder's name, then
 * `D:<flags>(<type>;<flags>;<rights>;;;<trustee>)…`), each as the alias (`SY`, `BA`, `WD`…) or the SID Windows wrote. No `D:` line, or
 * none of its entries allowing anyone, gives an empty list.
 */
export function trusteesOf(sddl: string): string[] {
  const dacl = sddl.split(/\r?\n/).find((line) => line.trim().startsWith('D:'));
  if (dacl === undefined) return [];
  return [...dacl.matchAll(/\((?:A|OA|XA|ZA);[^;)]*;[^;)]*;[^;)]*;[^;)]*;([^;)]+)/g)].map((m) => m[1]!);
}

/** The trustees other than SYSTEM, Administrators and the account (its SID), each once, with a name where the table has one. */
export function strangersOf(trustees: readonly string[], ownSid: string): string[] {
  const kept = new Set([...KEPT_TRUSTEES, ownSid.toUpperCase()]);
  const others = trustees.filter((t) => !kept.has(t.toUpperCase()));
  return [...new Set(others.map((t) => TRUSTEE_NAMES[t.toUpperCase()] ?? t))];
}

/**
 * Creates the config folder. On Windows, a folder AIM just created gets its access list set to the account running AIM, SYSTEM
 * and Administrators with the parent's entries removed (`%ProgramData%` is readable by every account, and the folder holds the
 * worker token and the database); a refused `icacls` stops the start with a message when this is the default folder, and is
 * reported when the owner chose the folder. At every start the list is read back (as an SDDL, so in any language of Windows), and
 * one `system.error` names any other principal that is allowed in. An existing folder's list is never rewritten, since the owner may have set it on purpose. On Windows the default
 * import root is created when `AIM_ALLOWED_ROOTS` leaves it in use and it is missing, with no list change.
 */
export async function prepareConfigDir(dir: string, platform: Platform, deps: ConfigDirDeps): Promise<void> {
  const env = deps.env ?? process.env;
  const mkdir = deps.mkdir ?? fsMkdir;
  const created = (await mkdir(dir, { recursive: true })) !== undefined;
  if (platform !== 'win32') return;
  const account = deps.account ?? accountOf(env);
  const icacls = icaclsPath(env);
  if (created) await makePrivate(dir, account, icacls, env, deps);
  await checkPrivate(dir, icacls, env, deps);
  if (!env.AIM_ALLOWED_ROOTS?.trim()) await ensureImportRoot(env, mkdir, deps.log);
}

async function makePrivate(dir: string, account: string, icacls: string, env: NodeJS.ProcessEnv, deps: ConfigDirDeps): Promise<void> {
  try {
    await deps.run(icacls, icaclsGrantArgs(dir, account), { timeoutMs: 15_000 });
  } catch (e) {
    const sameAsDefault = path.win32.normalize(dir).toLowerCase() === path.win32.normalize(defaultDirs('win32', env).configDir).toLowerCase();
    if (sameAsDefault) {
      // Left as it was found, so the next start tries again and does not take an open folder for a private one.
      await (deps.rmdir ?? rmdir)(dir).catch(() => undefined);
      throw new ConfigDirNotPrivate(dir, messageOf(e));
    }
    const problem = `The AIM config folder ${dir} could not be made private (${messageOf(e)}); other accounts on this PC may be able to read it`;
    deps.log(problem);
    deps.report?.(problem);
  }
}

/**
 * Reads the folder's list back in a way that does not depend on the language of Windows: `icacls <dir> /save <file>` writes the
 * SDDL, whose trustees are SIDs or fixed aliases, and `whoami /user` gives the account's SID. Whatever cannot be read is one log
 * line, not an alert: the check says nothing it cannot back.
 */
async function checkPrivate(dir: string, icacls: string, env: NodeJS.ProcessEnv, deps: ConfigDirDeps): Promise<void> {
  try {
    const ownSid = ownSidOf((await deps.run(whoamiPath(env), ['/user', '/fo', 'csv', '/nh'], { timeoutMs: 15_000 })).stdout);
    if (ownSid === undefined) throw new Error('whoami did not print the account SID');
    const trustees = trusteesOf(await savedList(dir, icacls, deps));
    if (trustees.length === 0) throw new Error('the saved list has no entries to read');
    const strangers = strangersOf(trustees, ownSid);
    if (strangers.length === 0) return;
    const problem = `The AIM config folder can be read by other accounts: ${strangers.join(', ')}`;
    deps.log(problem);
    deps.report?.(problem);
  } catch (e) {
    deps.log(`Could not check who can read the AIM config folder ${dir}: ${messageOf(e)}`);
  }
}

/** The SDDL text of `dir`, through a temp file that is removed again (UTF-16LE, with or without a byte order mark). */
async function savedList(dir: string, icacls: string, deps: ConfigDirDeps): Promise<string> {
  const file = (deps.tempFile ?? (() => path.join(os.tmpdir(), `aim-acl-${randomUUID()}.txt`)))();
  try {
    await deps.run(icacls, [dir, '/save', file], { timeoutMs: 15_000 });
    return (await (deps.readFile ?? readFile)(file)).toString('utf16le').replace(/^\uFEFF/, '');
  } finally {
    await (deps.removeFile ?? ((f: string) => rm(f, { force: true })))(file).catch(() => undefined);
  }
}

async function ensureImportRoot(env: NodeJS.ProcessEnv, mkdir: NonNullable<ConfigDirDeps['mkdir']>, log: (line: string) => void): Promise<void> {
  const { importRoot } = defaultDirs('win32', env);
  try {
    if ((await mkdir(importRoot, { recursive: true })) !== undefined) log(`Created the import folder ${importRoot}`);
  } catch (e) {
    log(`Could not create the import folder ${importRoot}: ${messageOf(e)}`);
  }
}

export interface LockDeps {
  /** This process's id; default `process.pid`. */
  pid?: number;
  /** The clock: the lock's `started`, the age of an unreadable lock, the boot time. Default the system clock. */
  now?: () => Date;
  /** Whether a process with this id is running; default `process.kill(pid, 0)`, where EPERM (alive, not ours) counts as running. */
  isAlive?: (pid: number) => boolean;
  /**
   * When the process with this id started, as the system reports it (an opaque string, equal for the same process); undefined when
   * the system gives none. Default: `/proc/<pid>/stat` on Linux. Compared between the lock and the holder now, so a pid that
   * another process has since taken over is told apart.
   */
  startTimeOf?: (pid: number) => string | undefined;
  /** The system's boot id (Linux: `/proc/sys/kernel/random/boot_id`), undefined where there is none. Default that file. */
  bootIdOf?: () => string | undefined;
  /** Seconds since the system booted; default `os.uptime()`. */
  uptimeS?: () => number;
  /** Hard-links `existing` to `created`, failing with EEXIST when `created` is there. Default `fs.promises.link`. */
  link?: (existing: string, created: string) => Promise<unknown>;
  /** Waits `ms` before a lock that may be half written is read again. Default a timer. */
  sleep?: (ms: number) => Promise<unknown>;
}

/**
 * Field 22 of `/proc/<pid>/stat` (`starttime`, in clock ticks since boot). The command name in field 2 may hold spaces and
 * parentheses, so the fields are counted from after the LAST `)`, where field 3 comes first. Undefined when the text is not that.
 */
export function startTimeFromStat(stat: string): string | undefined {
  const close = stat.lastIndexOf(')');
  if (close < 0) return undefined;
  const value = stat.slice(close + 1).trim().split(/\s+/)[19];
  return value !== undefined && /^\d+$/.test(value) ? value : undefined;
}

/** The start time of `pid` from `/proc`; undefined where there is no `/proc` (Windows, macOS) or no such process. */
export function processStartTime(pid: number): string | undefined {
  try {
    return startTimeFromStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return undefined;
  }
}

/** The kernel's boot id: it changes at every boot of the host, and a container sees the host's. Undefined where there is none. */
export function processBootId(): string | undefined {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/** `process.kill(pid, 0)` sends nothing: it throws ESRCH for a process that is not there and EPERM for one we may not signal. */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * A lock whose `started` is earlier than the system's boot by more than this is no running AIM's, whatever its pid. Generous: a
 * forward step of the clock after boot moves the computed boot time later by the same amount, and judging a live AIM's lock stale
 * lets two run, which is worse than a refusal; a lock within the slack of the boot is kept to the pid rules.
 */
export const BOOT_SLACK_MS = 10 * 60_000;
/** An unreadable lock younger than this may be being written by another start, and is waited for, not taken over. */
export const YOUNG_LOCK_MS = 5000;
const RETRY_MS = 200;
/** Enough rounds to wait out a young unreadable lock (about 8 s) and a few takeovers. */
const LOCK_ROUNDS = 40;
/** The errors of `link()` on a file system without hard links (exFAT, some network shares): the exclusive create is used instead. */
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EXDEV']);

interface Holder {
  pid: number;
  started?: string;
  procStart?: string;
  bootId?: string;
}

/** What a lock file says; undefined when its text is not `{ pid, started, … }` with a positive integer pid. */
function holderOf(text: string): Holder | undefined {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const pid = raw.pid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
    const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    return { pid, started: str(raw.started), procStart: str(raw.procStart), bootId: str(raw.bootId) };
  } catch {
    return undefined;
  }
}

interface Probes {
  pid: number;
  now: () => Date;
  isAlive: (pid: number) => boolean;
  startTimeOf: (pid: number) => string | undefined;
  bootId: string | undefined;
  uptimeS: () => number;
}

/** True when the lock says it started before this boot (beyond the slack): the process it names did not survive a reboot. */
function startedBeforeBoot(started: string | undefined, p: Probes): boolean {
  const at = started === undefined ? Number.NaN : Date.parse(started);
  return at < p.now().getTime() - p.uptimeS() * 1000 - BOOT_SLACK_MS;
}

/**
 * Whether the lock's holder is a running AIM other than us: its pid is alive and is not ours, the lock is not from before this
 * boot nor from another boot id, and wherever both start times are known they are equal.
 */
function heldBy(holder: Holder, p: Probes): boolean {
  if (holder.pid === p.pid || !p.isAlive(holder.pid)) return false;
  if (startedBeforeBoot(holder.started, p)) return false;
  if (holder.bootId !== undefined && p.bootId !== undefined && holder.bootId !== p.bootId) return false;
  const now = p.startTimeOf(holder.pid);
  return holder.procStart === undefined || now === undefined || now === holder.procStart;
}

/**
 * Takes the exclusive `aim.lock` of `dir` and returns the function that releases it. The file is
 * `{ pid, started, procStart?, bootId? }` as JSON, published whole: it is written under a name of its own and hard-linked to
 * `aim.lock`, which fails if the lock is there, so no start ever sees it half written. A lock is taken over when its process is not
 * running, is this very process, started before this boot or under another boot id, is a process that started at another time than the
 * lock says (the pid was reused, as a restarted container does), or is unreadable and older than a few seconds (a younger one may be
 * being written: it is waited for). One held by a running process throws AlreadyRunning. A takeover renames the stale file away
 * first, so two starters cannot both take it over. Where no start time can be read and the lock is not from before the boot, a
 * live pid counts as the holder, so a pid that a stranger reused reads as running there: delete `aim.lock` by hand. The release
 * removes the file only while it is still ours.
 */
export async function acquireInstanceLock(dir: string, deps: LockDeps = {}): Promise<() => Promise<void>> {
  const probes: Probes = {
    pid: deps.pid ?? process.pid,
    now: deps.now ?? (() => new Date()),
    isAlive: deps.isAlive ?? processIsAlive,
    startTimeOf: deps.startTimeOf ?? processStartTime,
    bootId: (deps.bootIdOf ?? processBootId)(),
    uptimeS: deps.uptimeS ?? (() => os.uptime()),
  };
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  const file = path.join(dir, LOCK_FILE);
  const procStart = probes.startTimeOf(probes.pid);
  const mine = JSON.stringify({
    pid: probes.pid,
    started: probes.now().toISOString(),
    ...(procStart === undefined ? {} : { procStart }),
    ...(probes.bootId === undefined ? {} : { bootId: probes.bootId }),
  });
  // Rounds: each takeover, release or wait by a racing start may need one more try, and a stuck file must not loop for ever.
  for (let round = 0; round < LOCK_ROUNDS; round++) {
    if (await publishLock(dir, file, mine, deps.link ?? link)) return () => release(file, mine); // NOSONAR S9382: each round depends on the last
    const text = await readLock(file); // NOSONAR S9382: each round depends on the last
    if (text === undefined) continue; // released between the create and the read: try again
    const holder = holderOf(text);
    if (holder !== undefined && heldBy(holder, probes)) throw new AlreadyRunning(holder.pid);
    if (holder === undefined && (await isYoung(file, probes.now()))) { // NOSONAR S9382: each round depends on the last
      await sleep(RETRY_MS); // NOSONAR S9382: each round depends on the last
      continue;
    }
    await takeOver(dir, file, text); // NOSONAR S9382: each round depends on the last
  }
  throw new Error(`Could not take the lock ${file}: it keeps changing under us`);
}

/**
 * Makes `file` appear with `text` already in it: written under a name of its own and hard-linked to `file`, which fails with EEXIST
 * when the lock is there. false when it is. Where hard links are not supported, the exclusive create is used (the lock may then be
 * seen empty for a moment, which the young-lock wait covers).
 */
async function publishLock(dir: string, file: string, text: string, linkFile: NonNullable<LockDeps['link']>): Promise<boolean> {
  const temp = path.join(dir, `${LOCK_FILE}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, text, { flag: 'wx' });
    try {
      await linkFile(temp, file);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (code === 'EEXIST') return false;
      if (!LINK_UNSUPPORTED.has(code)) throw e;
      return await createExclusive(file, text);
    }
  } finally {
    await rm(temp, { force: true });
  }
}

/** Creates `file` exclusively with `text`; false when it is already there. */
async function createExclusive(file: string, text: string): Promise<boolean> {
  try {
    await writeFile(file, text, { flag: 'wx' });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

/** Whether `file` was changed less than a few seconds ago; false when it is not there. */
async function isYoung(file: string, now: Date): Promise<boolean> {
  try {
    return now.getTime() - (await stat(file)).mtimeMs < YOUNG_LOCK_MS;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * Removes the lock `judged` stale by renaming it to a name of its own, which only one starter can do to a given file. If what was
 * moved is not the text that was judged (another start replaced it in between), it is put back when the name is still free.
 */
async function takeOver(dir: string, file: string, judged: string): Promise<void> {
  const moved = path.join(dir, `${LOCK_FILE}.stale.${randomUUID()}`);
  try {
    await rename(file, moved);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; // another starter took it first
    throw e;
  }
  try {
    if ((await readFile(moved, 'utf8').catch(() => undefined)) !== judged) await link(moved, file).catch(() => undefined);
  } finally {
    await rm(moved, { force: true });
  }
}

/** The lock file's text; undefined when it is not there (any other failure is thrown). */
async function readLock(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

async function release(file: string, mine: string): Promise<void> {
  const current = await readLock(file).catch(() => undefined);
  if (current === mine) await rm(file, { force: true });
}
