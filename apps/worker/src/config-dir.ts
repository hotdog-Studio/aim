// The config folder at start-up: private on Windows and in a Linux desktop install, and one AIM per folder on every platform.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod as fsChmod, link, mkdir as fsMkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { anyRootAllowed, currentPlatform, defaultConfigDirOf, defaultImportRoot, isDesktop } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { SourceRunner } from '@aim/core/plugins';
import { messageOf } from './errors.ts';

/** The lock file in the config folder; `node start.mjs stop` reads it and waits for it to go. */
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
  BU: String.raw`BUILTIN\Users`,
  'S-1-5-32-545': String.raw`BUILTIN\Users`,
  AU: String.raw`NT AUTHORITY\Authenticated Users`,
  'S-1-5-11': String.raw`NT AUTHORITY\Authenticated Users`,
  CO: 'CREATOR OWNER',
  'S-1-3-0': 'CREATOR OWNER',
  IU: String.raw`NT AUTHORITY\INTERACTIVE`,
  'S-1-5-4': String.raw`NT AUTHORITY\INTERACTIVE`,
  NU: String.raw`NT AUTHORITY\NETWORK`,
  'S-1-5-2': String.raw`NT AUTHORITY\NETWORK`,
};

/** What stopped the config folder being made private: `icacls` (Windows), `account` (Windows: `whoami` could not say which), `chmod` (a Linux desktop install). */
type NotPrivateCause = 'icacls' | 'account' | 'chmod';

/** The config folder could not be made private (the Windows default folder, or a Linux desktop install's): AIM does not start. */
export class ConfigDirNotPrivate extends Error {
  /** `cause` is `account` when the account AIM runs as could not be read (`whoami`): the folder's place is then not what is wrong, and the message does not advise moving it. */
  constructor(dir: string, reason: string, cause: NotPrivateCause = 'icacls') {
    super(NOT_PRIVATE_MESSAGES[cause](dir, reason));
    this.name = 'ConfigDirNotPrivate';
  }
}

/** The sentence for each cause. */
const NOT_PRIVATE_MESSAGES: Record<NotPrivateCause, (dir: string, reason: string) => string> = {
  account: (dir, reason) => `AIM could not read which Windows account it runs as (${reason}), so it did not make its config folder ${dir} private.`,
  icacls: (dir, reason) =>
    String.raw`AIM could not make its config folder ${dir} private (${reason}). Set AIM_CONFIG_DIR to a folder in your own user profile, for example C:\Users\<you>\AppData\Local\AIM, and start AIM again.`,
  chmod: (dir, reason) => `AIM could not make its config folder ${dir} private (${reason}). Set AIM_CONFIG_DIR to a folder in your own home folder, and start AIM again.`,
};

/** Another AIM holds the lock on this config folder. */
export class AlreadyRunning extends Error {
  readonly pid: number;
  constructor(pid: number) {
    super(`AIM is already running on this config folder (process ${pid})`);
    this.name = 'AlreadyRunning';
    this.pid = pid;
  }
}

/** `AIM_DESKTOP=1` on a system without the desktop app (macOS): a worker there does not start with it. */
export class DesktopNotSupported extends Error {
  constructor() {
    super('The AIM desktop app runs on Windows and Linux. On this system, run the server image (docker).');
    this.name = 'DesktopNotSupported';
  }
}

/** What `main.ts` prints and exits with for a start that one of the errors above stopped; undefined for any other error. */
export function startFailure(error: unknown): { code: number; message: string } | undefined {
  if (error instanceof AlreadyRunning) return { code: ALREADY_RUNNING_EXIT, message: error.message };
  if (error instanceof ConfigDirNotPrivate || error instanceof DesktopNotSupported) return { code: 1, message: error.message };
  return undefined;
}

export interface ConfigDirDeps {
  /** Runs `icacls` (the worker's `sys.ts` `run`; tests pass a recorder). */
  run: SourceRunner;
  /** A line in the worker's log. */
  log(line: string): void;
  /** Raises one `system.error` (the notifications are not up yet at start-up; the worker queues it). Default: the log only. */
  report?(message: string): void;
  /** For `SystemRoot` (where `icacls` and `whoami` are), `AIM_ALLOWED_ROOTS` and the default folders. The account is not read from it: it is the token's, which `whoami` says. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Default `fs.promises.mkdir`; it resolves with the first folder it created, or undefined when the folder was there. */
  mkdir?: (dir: string, options: { recursive: true; mode?: number }) => Promise<string | undefined>;
  /** A Linux desktop install's check of the config folder: its permission bits (`mode & 0o777`). Default `fs.promises.stat`. */
  statMode?: (dir: string) => Promise<number>;
  /** Sets the permission bits of a Linux desktop install's config folder. Default `fs.promises.chmod`. */
  chmod?: (dir: string, mode: number) => Promise<unknown>;
  /** Removes an empty folder (the one AIM created and could not make private). Default `fs.promises.rmdir`. */
  rmdir?: (dir: string) => Promise<unknown>;
  /** Where `icacls /save` writes the list for the check (it is removed afterwards). Default a new name in the OS temp folder. */
  tempFile?: () => string;
  /** Reads that file. Default `fs.promises.readFile`. */
  readFile?: (file: string) => Promise<Buffer>;
  /** Removes it. Default `fs.promises.rm` with `force`. */
  removeFile?: (file: string) => Promise<unknown>;
}

/** `icacls.exe` at its fixed place under `%SystemRoot%\System32` (never found on PATH). */
export function icaclsPath(env: NodeJS.ProcessEnv): string {
  return path.win32.join(env.SystemRoot || String.raw`C:\Windows`, 'System32', 'icacls.exe');
}

/** The arguments that make `dir` private: the parent's entries removed, full control for the account (named by its SID, icacls's `*SID` form), SYSTEM and Administrators only. */
export function icaclsGrantArgs(dir: string, ownSid: string): string[] {
  return [dir, '/inheritance:r', '/grant:r', `*${ownSid}:(OI)(CI)F`, `${SYSTEM_SID}:(OI)(CI)F`, `${ADMINISTRATORS_SID}:(OI)(CI)F`];
}

/** `whoami.exe` at its fixed place under `%SystemRoot%\System32`. */
export function whoamiPath(env: NodeJS.ProcessEnv): string {
  return path.win32.join(env.SystemRoot || String.raw`C:\Windows`, 'System32', 'whoami.exe');
}

/**
 * The account's SID in what `whoami /user /fo csv /nh` prints (`"domain\name","S-1-5-21-…"`): the SID is the same in every language. Only the LAST field counts, so a name that
 * holds an SID-shaped part is never taken for the account. The same pattern is in the desktop shell and in the smoke (scripts/whoami-sid.test.mjs keeps the three alike).
 */
export function ownSidOf(output: string): string | undefined {
  return /"(S-1-\d+(?:-\d+)+)"\s*$/m.exec(output)?.[1];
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

/** The permission bits of a Linux desktop install's config folder: its owner alone. */
const PRIVATE_MODE = 0o700;

/**
 * Creates the config folder. On Windows, a folder AIM just created gets its access list set to the account running AIM, SYSTEM
 * and Administrators with the parent's entries removed (`%ProgramData%` is readable by every account, and the folder holds the
 * worker token and the database); a refused `icacls` stops the start with a message when this is the default folder, and is
 * reported when the owner chose the folder. At every start the list is read back (as an SDDL, so in any language of Windows), and
 * one `system.error` names any other principal that is allowed in. An existing folder's list is never rewritten, since the owner may have set it on purpose. On Windows
 * the import root (`AIM_IMPORT_ROOT`, else the default) is created when `AIM_ALLOWED_ROOTS` is unset or `*` and it is missing, with no list change.
 * In a Linux desktop install (`AIM_DESKTOP=1`) the folder is created with mode 0700 and one with looser bits is made 0700 (logged); when that cannot be done the start is
 * refused (`ConfigDirNotPrivate`) for the default folder, and reported (log and `report`, the start goes on) for a folder the owner chose; the import root is created as on Windows. On a Linux server nothing is made but the config folder (a container's `/import` is the
 * volume the owner mounted). `AIM_DESKTOP=1` on macOS refuses the start (`DesktopNotSupported`) before any folder is made.
 */
export async function prepareConfigDir(dir: string, platform: Platform, deps: ConfigDirDeps): Promise<void> {
  const env = deps.env ?? process.env;
  if (platform === 'darwin' && isDesktop(env)) throw new DesktopNotSupported();
  const mkdir = deps.mkdir ?? fsMkdir;
  if (platform === 'linux' && isDesktop(env)) return prepareLinuxDesktop(dir, env, mkdir, deps);
  const created = (await mkdir(dir, { recursive: true })) !== undefined;
  // A container's `/import` is the volume the owner mounted: only Windows makes its own import folder.
  if (platform !== 'win32') return;
  const icacls = icaclsPath(env);
  // The account is the token's, read once and before the grant, so the grant and the read-back name the same one.
  const own = await readOwnSid(env, deps);
  if (created) await makePrivate(dir, own, icacls, env, deps);
  await checkPrivate(dir, own, icacls, deps);
  if (importRootInUse(env, platform)) await ensureImportRoot(env, platform, mkdir, deps.log);
}

/** The config folder of a Linux desktop install: made with 0700 (the folder holds the worker token and the database; a failure to make it throws as is), made 0700 when it was there with more, then the import root. */
async function prepareLinuxDesktop(dir: string, env: NodeJS.ProcessEnv, mkdir: NonNullable<ConfigDirDeps['mkdir']>, deps: ConfigDirDeps): Promise<void> {
  // A folder that cannot be made at all is not a privacy question: the creation error stops the start as it does everywhere else.
  await mkdir(dir, { recursive: true, mode: PRIVATE_MODE });
  try {
    const mode = (await (deps.statMode ?? readMode)(dir)) & 0o777;
    if (mode !== PRIVATE_MODE) {
      await (deps.chmod ?? fsChmod)(dir, PRIVATE_MODE);
      deps.log(`made the config folder private: ${dir}`);
    }
  } catch (e) {
    if (path.posix.resolve(dir) === path.posix.resolve(defaultConfigDirOf('linux', env))) throw new ConfigDirNotPrivate(dir, messageOf(e), 'chmod');
    // A folder the owner chose is theirs to judge: AIM says what it found and goes on.
    const problem = `The AIM config folder ${dir} could not be made private (${messageOf(e)}); other accounts on this computer may be able to read it`;
    deps.log(problem);
    deps.report?.(problem);
  }
  if (importRootInUse(env, 'linux')) await ensureImportRoot(env, 'linux', mkdir, deps.log);
}

const readMode = async (dir: string): Promise<number> => (await stat(dir)).mode;

/** The SID of the account whose token this process holds (`whoami /user`), or why it could not be read: no name is ever guessed in its place. */
type OwnSid = { sid: string } | { reason: string };

async function readOwnSid(env: NodeJS.ProcessEnv, deps: ConfigDirDeps): Promise<OwnSid> {
  try {
    const sid = ownSidOf((await deps.run(whoamiPath(env), ['/user', '/fo', 'csv', '/nh'], { timeoutMs: 15_000 })).stdout);
    return sid === undefined ? { reason: 'whoami did not print the account SID' } : { sid };
  } catch (e) {
    return { reason: messageOf(e) };
  }
}

async function makePrivate(dir: string, own: OwnSid, icacls: string, env: NodeJS.ProcessEnv, deps: ConfigDirDeps): Promise<void> {
  try {
    if ('reason' in own) throw new Error(`the account AIM runs as could not be read: ${own.reason}`);
    await deps.run(icacls, icaclsGrantArgs(dir, own.sid), { timeoutMs: 15_000 });
  } catch (e) {
    const sameAsDefault = path.win32.normalize(dir).toLowerCase() === path.win32.normalize(defaultConfigDirOf('win32', env)).toLowerCase();
    if (sameAsDefault) {
      // Left as it was found, so the next start tries again and does not take an open folder for a private one.
      await (deps.rmdir ?? rmdir)(dir).catch(() => undefined);
      throw 'reason' in own ? new ConfigDirNotPrivate(dir, own.reason, 'account') : new ConfigDirNotPrivate(dir, messageOf(e));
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
async function checkPrivate(dir: string, own: OwnSid, icacls: string, deps: ConfigDirDeps): Promise<void> {
  try {
    if ('reason' in own) throw new Error(own.reason);
    const trustees = trusteesOf(await savedList(dir, icacls, deps));
    if (trustees.length === 0) throw new Error('the saved list has no entries to read');
    const strangers = strangersOf(trustees, own.sid);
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

/** Whether the import folder is one AIM may be using: `AIM_ALLOWED_ROOTS` is unset, blank or `*` (any folder). */
function importRootInUse(env: NodeJS.ProcessEnv, platform: Platform): boolean {
  return !env.AIM_ALLOWED_ROOTS?.trim() || anyRootAllowed(env, platform);
}

async function ensureImportRoot(env: NodeJS.ProcessEnv, platform: Platform, mkdir: NonNullable<ConfigDirDeps['mkdir']>, log: (line: string) => void): Promise<void> {
  let importRoot = '';
  try {
    importRoot = defaultImportRoot(env, platform);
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
  /** Renames `from` to `to` (the takeover of a stale lock). Default `fs.promises.rename`. */
  rename?: (from: string, to: string) => Promise<unknown>;
  /** A token unique to this acquisition, written into the lock and looked for afterwards. Default a random UUID. */
  token?: () => string;
  /** A lock that was displaced and could not be put back is said here. Default `console.warn`. */
  log?: (line: string) => void;
  /**
   * An exact proof that the holder of a lock is alive, where the pid and the start time are not one (Windows: `namedPipeProof`). Default
   * none, and the rules below decide. A lock records that its holder answers (`proof`), and a start that has a proof asks the holder
   * instead of trusting a pid that any program may have taken since.
   */
  proof?: LockProof;
  /** Creates `file` exclusively with `text` (the put-back of a displaced lock where there are no hard links): false when it is there. Default `fs.writeFile` with `wx`. */
  create?: (file: string, text: string) => Promise<boolean>;
}

/**
 * What a holder does to be told alive for certain, and what a start does to ask. A holder `listen`s under its lock's token before it
 * publishes the lock and gives the answer up when it releases (or ends: the system closes it); a start `answers` for the token a lock
 * carries: false only when nothing listens there, which is a holder that is gone whatever its pid says.
 */
export interface LockProof {
  /**
   * Starts answering under `token`: the function that stops, or undefined when it could not (the lock then carries no `proof` and the pid rules
   * decide). A failure of the listener AFTER it started goes to `onError`: the lock still says `proof: pipe` and nobody answers any more, so the
   * next start would take the lock over a live AIM; it is said, not swallowed.
   */
  listen(token: string, onError?: (error: Error) => void): Promise<(() => Promise<void>) | undefined>;
  /** Whether a holder answers under `token`. Anything but a clear "nobody listens" counts as an answer: judging a live AIM's lock stale lets two run. */
  answers(token: string): Promise<boolean>;
}

/** The name a holder listens on for its lock's token: a named pipe on Windows, where the system removes it with the process; a socket file in the temp folder elsewhere (tests only). */
export const lockPipeName = (token: string, platform: Platform = currentPlatform()): string =>
  platform === 'win32' ? String.raw`\\.\pipe\aim-lock-` + token : path.join(os.tmpdir(), `aim-lock-${token}.sock`);

/** How long a start waits for a holder's pipe to answer before it counts as answering (a busy PC is not a dead holder). */
const PROOF_TIMEOUT_MS = 2000;

/** Starts a server on `name` that takes each connection and drops it; the function that stops it, or undefined when `name` cannot be listened on (taken, or no right to it). */
function listenOn(name: string, onError?: (error: Error) => void): Promise<(() => Promise<void>) | undefined> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.destroy());
    const stop = (): Promise<void> => new Promise((closed) => server.close(() => closed()));
    let listening = false;
    server.on('error', (error) => {
      if (listening) onError?.(error);
      else resolve(undefined);
    });
    server.listen(name, () => {
      listening = true;
      server.unref();
      resolve(stop);
    });
  });
}

/** Whether something listens on `name`: false only when nothing does (ENOENT); an access error, a busy pipe and silence are answers. */
function somethingListensOn(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(name);
    const timer = setTimeout(() => done(true), PROOF_TIMEOUT_MS);
    function done(answered: boolean): void {
      clearTimeout(timer);
      socket.destroy();
      resolve(answered);
    }
    socket.once('connect', () => done(true));
    socket.once('error', (e: NodeJS.ErrnoException) => done(e.code !== 'ENOENT'));
  });
}

/**
 * The proof on Windows: a named pipe, which the system removes with the process that made it, however it ended (a Fast Startup shutdown
 * included, where the pid and uptime say nothing). The pipe's server takes each connection and drops it.
 *
 * ITS LIMIT: the name holds the lock's random token, which cannot be guessed, but any local account can LIST the pipes of the machine and so
 * read it; Node cannot give a pipe an access list. After the AIM that held it ended, another local account could listen on that name, and the
 * next start would find "something answers" and refuse (exit 3) for as long as that account keeps it. No cheap sound proof closes this with what
 * Node offers: a secret kept in the private lock file and asked for in a challenge would make a WRONG answer count as "not AIM", but a squatter
 * can stay silent, and silence has to count as alive (a worker whose event loop is held for seconds must not lose its lock). The old pid rules
 * had no such lever, but they could not tell a dead AIM from a stranger on its pid either. Needs a second local account with bad intent;
 * `docs/operations.md` says so, with the remedy (delete `aim.lock`, end the account's process).
 */
export const namedPipeProof: LockProof = {
  listen: (token, onError) => listenOn(lockPipeName(token), onError),
  answers: (token) => somethingListensOn(lockPipeName(token)),
};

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

interface Holder {
  pid: number;
  started?: string;
  procStart?: string;
  bootId?: string;
  token?: string;
  /** 'pipe': the holder answers on `lockPipeName(token)` for as long as it holds the lock. */
  proof?: string;
}

/** What a lock file says; undefined when its text is not `{ pid, started, … }` with a positive integer pid. */
function holderOf(text: string): Holder | undefined {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const pid = raw.pid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
    const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    return { pid, started: str(raw.started), procStart: str(raw.procStart), bootId: str(raw.bootId), token: str(raw.token), proof: str(raw.proof) };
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
  proof: LockProof | undefined;
}

/** What a lock's token looks like when AIM made it: `randomUUID`'s text. */
const TOKEN_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** True when the lock says it started before this boot (beyond the slack): the process it names did not survive a reboot. */
function startedBeforeBoot(started: string | undefined, p: Probes): boolean {
  const at = started === undefined ? Number.NaN : Date.parse(started);
  return at < p.now().getTime() - p.uptimeS() * 1000 - BOOT_SLACK_MS;
}

/**
 * Whether the lock's holder is a running AIM other than us. Its pid must be alive and not ours. Then the exact evidence decides, in
 * this order: a holder that listens for its lock (`proof`) is asked, and nobody answering means it is gone, whatever its pid and the
 * clock say (Windows: a shutdown with Fast Startup keeps the uptime and a stranger may hold the pid); another boot id means the lock is
 * from before a reboot (stale); two known start times decide whether the pid is still that process; the same boot id means the lock is from this boot, so the wall clock is not asked (it may have been corrected since:
 * a live lock must never read as stale because the clock jumped). Only where there is no such evidence (Windows, macOS) the lock
 * counts as stale when its `started` is earlier than the boot by more than the slack.
 */
async function heldBy(holder: Holder, p: Probes): Promise<boolean> {
  if (holder.pid === p.pid || !p.isAlive(holder.pid)) return false;
  if (holder.proof === 'pipe' && holder.token !== undefined && p.proof !== undefined) {
    // The token goes into a pipe name: one that is not the shape AIM makes is not looked for (a lock file that was edited or damaged must not choose the name), and its holder counts as held.
    if (!TOKEN_SHAPE.test(holder.token)) return true;
    return await p.proof.answers(holder.token);
  }
  if (holder.bootId !== undefined && p.bootId !== undefined && holder.bootId !== p.bootId) return false;
  const now = p.startTimeOf(holder.pid);
  if (holder.procStart !== undefined && now !== undefined) return now === holder.procStart;
  if (holder.bootId !== undefined && holder.bootId === p.bootId) return true;
  return !startedBeforeBoot(holder.started, p);
}

/** What the file says about the lock after a start published it: ours, somebody else's, or nothing readable. */
type Standing = { kind: 'mine' } | { kind: 'other'; pid: number } | { kind: 'none' };

async function standing(file: string, token: string): Promise<Standing> {
  const text = await readLock(file);
  const holder = text === undefined ? undefined : holderOf(text);
  if (holder === undefined) return { kind: 'none' };
  return holder.token === token ? { kind: 'mine' } : { kind: 'other', pid: holder.pid };
}

/**
 * Takes the exclusive `aim.lock` of `dir` and returns the function that releases it. The file is
 * `{ pid, started, token, procStart?, bootId? }` as JSON, published whole: it is written under a name of its own and hard-linked to
 * `aim.lock`, which fails if the lock is there, so no start ever sees it half written. A lock is taken over when its process is not
 * running, is this very process, belongs to another boot, is a process that started at another time than the lock says (the pid was
 * reused, as a restarted container does), started before this boot where nothing exact can be read, or is unreadable and older than a
 * few seconds (a younger one may be being written: it is waited for). One held by a running process throws AlreadyRunning. A
 * takeover renames the stale file away first, which one starter does on most file systems (on Windows two renames of one file can both
 * succeed, each opened it before the other moved it, and the one that finds the file not under its name leaves the judging to the other),
 * and puts a lock back that it moved by mistake.
 *
 * The invariant: every acquisition writes a token of its own, and a start holds the lock only if, after its last write, `aim.lock`
 * is read back carrying THAT token. A start that finds another token is refused (AlreadyRunning); one that finds no lock tries again,
 * a bounded number of times. So the only way two starts can both have held is that a takeover moved a live holder's lock away on a
 * stale reading and the put-back lost to a third start publishing in the gap of two file-system calls; that is logged, never swallowed.
 * Where no start time can be read and nothing else is exact (Windows without `proof`, macOS), a live pid counts as the holder, so a pid
 * that a stranger reused reads as running there: delete `aim.lock` by hand. With a `proof` (Windows: a named pipe the holder listens on
 * under the lock's token) the holder is asked instead, and one that does not answer is gone however a shutdown left the pid and the
 * uptime. The release removes the file only while it is still ours, then stops answering. A start that holds the lock sweeps the
 * `aim.lock.*.tmp` and `aim.lock.stale.*` files an ended start left behind (older than a minute).
 */
export async function acquireInstanceLock(dir: string, deps: LockDeps = {}): Promise<() => Promise<void>> {
  const probes: Probes = {
    pid: deps.pid ?? process.pid,
    now: deps.now ?? (() => new Date()),
    isAlive: deps.isAlive ?? processIsAlive,
    startTimeOf: deps.startTimeOf ?? processStartTime,
    bootId: (deps.bootIdOf ?? processBootId)(),
    uptimeS: deps.uptimeS ?? (() => os.uptime()),
    proof: deps.proof,
  };
  const ops = {
    link: deps.link ?? link,
    rename: deps.rename ?? rename,
    sleep: deps.sleep ?? ((ms: number) => delay(ms)),
    log: deps.log ?? ((line: string) => console.warn(line)),
    create: deps.create ?? createExclusive,
  };
  const file = path.join(dir, LOCK_FILE);
  const procStart = probes.startTimeOf(probes.pid);
  const token = (deps.token ?? randomUUID)();
  // The proof is answering before the lock is published, so a start that reads the lock never finds a holder that is not yet there to ask.
  const stopProof = await probes.proof
    ?.listen(token, (error) => ops.log(`The pipe this AIM answers on for its lock failed (${error.message}): the next start may take the lock over this running AIM`))
    .catch(() => undefined);
  const mine = JSON.stringify({
    pid: probes.pid,
    started: probes.now().toISOString(),
    token,
    ...(procStart === undefined ? {} : { procStart }),
    ...(probes.bootId === undefined ? {} : { bootId: probes.bootId }),
    ...(stopProof === undefined ? {} : { proof: 'pipe' }),
  });
  const round: Round = { dir, file, mine, token, probes, ops };
  try {
    // Rounds: each takeover, release or wait by a racing start may need one more try, and a stuck file must not loop for ever.
    for (let i = 0; i < LOCK_ROUNDS; i++) {
      const outcome = await attempt(round); // NOSONAR S9382: each round depends on the last
      if (outcome === 'held') {
        await sweepLockDebris(dir, probes.now);
        return async () => {
          await release(file, mine);
          await stopProof?.().catch(() => undefined);
        };
      }
    }
    throw new Error(`Could not take the lock ${file}: it keeps changing under us`);
  } catch (e) {
    await stopProof?.().catch(() => undefined);
    throw e;
  }
}

/** A file a start left behind (its own temp name, or a lock moved aside) is not swept before it is this old: a start under way owns a younger one. */
const DEBRIS_AGE_MS = 60_000;

/** Removes the `aim.lock.*.tmp` and `aim.lock.stale.*` files that a start that was ended in the middle left, once this start holds the lock. Never throws. */
async function sweepLockDebris(dir: string, now: () => Date): Promise<void> {
  try {
    const debris = (await readdir(dir)).filter((name) => name.startsWith(`${LOCK_FILE}.`) && (name.endsWith('.tmp') || name.startsWith(`${LOCK_FILE}.stale.`)));
    const sweep = async (name: string): Promise<void> => {
      const old = now().getTime() - (await stat(path.join(dir, name))).mtimeMs > DEBRIS_AGE_MS;
      if (old) await rm(path.join(dir, name), { force: true });
    };
    await Promise.all(debris.map((name) => sweep(name).catch(() => undefined)));
  } catch {
    // Housekeeping only: a folder that cannot be listed is left as it is.
  }
}

interface Round {
  dir: string;
  file: string;
  mine: string;
  token: string;
  probes: Probes;
  ops: Required<Pick<LockDeps, 'link' | 'rename' | 'sleep' | 'log' | 'create'>>;
}

/** One try at the lock: 'held' when it is ours and read back as ours, 'again' after a wait, a takeover or a lock that was gone at the look. */
async function attempt(r: Round): Promise<'held' | 'again'> {
  if (await publishLock(r.dir, r.file, r.mine, r.ops.link)) {
    const now = await standing(r.file, r.token);
    if (now.kind === 'other') throw new AlreadyRunning(now.pid);
    return now.kind === 'mine' ? 'held' : 'again'; // 'none': gone or unreadable at the look, the whole acquisition again
  }
  const text = await readLock(r.file);
  if (text === undefined) return 'again'; // released between the create and the read
  const holder = holderOf(text);
  if (holder !== undefined && (await heldBy(holder, r.probes))) throw new AlreadyRunning(holder.pid);
  if (holder === undefined && (await isYoung(r.file, r.probes.now()))) {
    await r.ops.sleep(RETRY_MS);
    return 'again';
  }
  await takeOver(r.dir, r.file, text, r.ops);
  return 'again';
}

/**
 * Makes `file` appear with `text` already in it: written under a name of its own and hard-linked to `file`, which fails with EEXIST
 * when the lock is there (false). Any other failure of the link means a file system without hard links (exFAT, FAT, some shares; the
 * error code differs by system and could not be tried on every one), and the exclusive create is used instead; the lock may then be seen
 * empty for a moment, which the young-lock wait covers.
 */
async function publishLock(dir: string, file: string, text: string, linkFile: NonNullable<LockDeps['link']>): Promise<boolean> {
  const temp = path.join(dir, `${LOCK_FILE}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, text, { flag: 'wx' });
    try {
      await linkFile(temp, file);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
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

/** Whether `file` was changed a few seconds ago at most; false when it is not there, and for a time in the future (the clock was set back). */
async function isYoung(file: string, now: Date): Promise<boolean> {
  try {
    const age = now.getTime() - (await stat(file)).mtimeMs;
    return age >= 0 && age < YOUNG_LOCK_MS;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * Removes the lock `judged` stale by renaming it to a name of its own. If what was moved is not the text that was judged (another
 * start replaced it in between), it is put back: by a hard link, or by an exclusive create of the same text where there are none. When
 * another start already took the name, the displaced lock is lost, and the log says whose it was. When the put-back itself fails, the
 * moved file is NOT removed (it may be the only copy of a live holder's lock): it is left under its own name, the log says where, and
 * the start fails with the error rather than go on without that holder's lock. It is an aid for a person, not something read again: a start
 * that takes the lock freely a minute later sweeps it with the other leftovers (`sweepLockDebris`), and the log line says so.
 */
async function takeOver(dir: string, file: string, judged: string, ops: Required<Pick<LockDeps, 'link' | 'rename' | 'log' | 'create'>>): Promise<void> {
  const moved = path.join(dir, `${LOCK_FILE}.stale.${randomUUID()}`);
  try {
    await ops.rename(file, moved);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; // another starter took it first
    throw e;
  }
  let keep = false;
  try {
    // On Windows two renames of one file can both succeed (each opened it before the other moved it), the second moving it on to its
    // own name: then the file is not under ours, and the starter that has it does the judging.
    const got = await readLock(moved);
    if (got !== undefined && got !== judged) {
      try {
        if (!(await putBack(file, moved, got, ops))) {
          ops.log(`A lock that another start had just taken could not be put back, because a third start took its place: ${got}`);
        }
      } catch (e) {
        keep = true;
        ops.log(
          `A lock that another start had just taken could not be put back (${messageOf(e)}); it is left as ${moved} (a start that takes the lock a minute or more from now removes it with the other leftovers: copy it first if it is needed): ${got}`,
        );
        throw e;
      }
    }
  } finally {
    if (!keep) await rm(moved, { force: true });
  }
}

/** Puts the moved lock back under its name; false when the name is taken. */
async function putBack(file: string, moved: string, text: string, ops: Pick<Required<LockDeps>, 'link' | 'create'>): Promise<boolean> {
  try {
    await ops.link(moved, file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    return ops.create(file, text);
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
