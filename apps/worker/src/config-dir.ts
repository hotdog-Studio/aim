// The config folder at start-up (design 5.2, 5.4): private on Windows, and one AIM per folder on every platform.
import { open, mkdir as fsMkdir, readFile, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultDirs } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { SourceRunner } from '@aim/core/plugins';
import { messageOf } from './errors.ts';

/** The lock file in the config folder; `node start.mjs stop` reads it and waits for it to go (Task 189). */
export const LOCK_FILE = 'aim.lock';

/** The exit code of a start that finds another AIM on the same config folder. */
export const ALREADY_RUNNING_EXIT = 3;

/** The two principals besides the account running AIM that the private folder keeps, by well-known SID (icacls takes `*SID`). */
const SYSTEM_SID = '*S-1-5-18';
const ADMINISTRATORS_SID = '*S-1-5-32-544';
/** What icacls prints for those two on an English Windows; another language prints localised names (design 5.2, Proposed rulings). */
const SYSTEM_NAME = 'NT AUTHORITY\\SYSTEM';
const ADMINISTRATORS_NAME = 'BUILTIN\\Administrators';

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

/**
 * The principals on `icacls <dir>` output, in order. Each entry line reads `<principal>:(<rights>)…`; the first also starts with
 * the folder's path, as given on the command line. The "Successfully processed" line and blank lines carry no entry.
 */
export function principalsOf(output: string, dir: string): string[] {
  const names: string[] = [];
  const prefixes = [dir, path.win32.normalize(dir)];
  for (const raw of output.split(/\r?\n/)) {
    const end = raw.indexOf(':(');
    if (end < 0) continue;
    let head = raw.slice(0, end);
    const prefix = prefixes.find((p) => head.toLowerCase().startsWith(p.toLowerCase()));
    if (prefix !== undefined) head = head.slice(prefix.length);
    names.push(head.trim());
  }
  return names.filter((n) => n !== '');
}

/** The principals other than the account, SYSTEM and Administrators, each once. */
export function strangersOf(principals: readonly string[], account: string): string[] {
  const own = account.toLowerCase();
  const bare = own.includes('\\') ? undefined : own;
  const allowed = new Set([own, SYSTEM_NAME.toLowerCase(), ADMINISTRATORS_NAME.toLowerCase()]);
  const stranger = (name: string): boolean => {
    const lower = name.toLowerCase();
    return !allowed.has(lower) && (bare === undefined || lower.slice(lower.lastIndexOf('\\') + 1) !== bare);
  };
  return [...new Set(principals.filter((name) => stranger(name)))];
}

/**
 * Creates the config folder. On Windows, a folder AIM just created gets its access list set to the account running AIM, SYSTEM
 * and Administrators with the parent's entries removed (`%ProgramData%` is readable by every account, and the folder holds the
 * worker token and the database); a refused `icacls` stops the start with a message when this is the default folder, and is
 * reported when the owner chose the folder. At every start the list is read back, and one `system.error` names any other
 * principal on it. An existing folder's list is never rewritten, since the owner may have set it on purpose. On Windows the default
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
  await checkPrivate(dir, account, icacls, deps);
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

async function checkPrivate(dir: string, account: string, icacls: string, deps: ConfigDirDeps): Promise<void> {
  let output: string;
  try {
    output = (await deps.run(icacls, [dir], { timeoutMs: 15_000 })).stdout;
  } catch (e) {
    deps.log(`Could not check who can read the AIM config folder ${dir}: ${messageOf(e)}`);
    return;
  }
  const strangers = strangersOf(principalsOf(output, dir), account);
  if (strangers.length === 0) return;
  const problem = `The AIM config folder can be read by other accounts: ${strangers.join(', ')}`;
  deps.log(problem);
  deps.report?.(problem);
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
  /** Default the system clock. */
  now?: () => Date;
  /** Whether a process with this id is running; default `process.kill(pid, 0)`, where EPERM (alive, not ours) counts as running. */
  isAlive?: (pid: number) => boolean;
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

/** The pid in a lock file's text; undefined when the text is not `{ pid, started }`. */
function holderOf(text: string): number | undefined {
  try {
    const pid = (JSON.parse(text) as { pid?: unknown }).pid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Takes the exclusive `aim.lock` of `dir` (`{ pid, started }` as JSON) and returns the function that releases it. A lock whose
 * process is not running, is this very process (a lock left by an earlier run that had the same pid, as a restarted container
 * does) or is not a valid `{ pid, started }` is taken over; one held by a running process throws AlreadyRunning. The release
 * removes the file only while it is still ours. A pid that a stranger reused reads as running: delete `aim.lock` by hand.
 */
export async function acquireInstanceLock(dir: string, deps: LockDeps = {}): Promise<() => Promise<void>> {
  const pid = deps.pid ?? process.pid;
  const isAlive = deps.isAlive ?? processIsAlive;
  const file = path.join(dir, LOCK_FILE);
  const mine = JSON.stringify({ pid, started: (deps.now?.() ?? new Date()).toISOString() });
  // A few rounds: each takeover or release by a racing start may need one more try, and a stuck file must not loop for ever.
  for (let round = 0; round < LOCK_ROUNDS; round++) {
    if (await createLock(file, mine)) return () => release(file, mine); // NOSONAR S9382: each round depends on the last
    const text = await readLock(file); // NOSONAR S9382: each round depends on the last
    if (text === undefined) continue; // released between the create and the read: try again
    const holder = holderOf(text);
    if (holder !== undefined && holder !== pid && isAlive(holder)) throw new AlreadyRunning(holder);
    // Taken over: removed only if it is still the text just judged stale, so a start that raced us keeps its fresh lock.
    if ((await readLock(file)) === text) await rm(file, { force: true }); // NOSONAR S9382: each round depends on the last
  }
  throw new Error(`Could not take the lock ${file}: it keeps changing under us`);
}

const LOCK_ROUNDS = 5;

/** Creates the lock file exclusively with `text`; false when it is already there. */
async function createLock(file: string, text: string): Promise<boolean> {
  try {
    const handle = await open(file, 'wx');
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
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
