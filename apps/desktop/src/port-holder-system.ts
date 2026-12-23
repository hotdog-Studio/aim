// The real programs behind `port-holder.ts`: the one place the shell starts a system program for the port's holder. Nothing here loads Electron.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { lockIsHeld, lockPipeName, lockTokenOf, somethingListensOn } from './lock-reader.ts';
import type { LockEvidence } from './lock-reader.ts';
import type { DesktopPlatform } from './paths.ts';
import { portHoldersFor, systemTool } from './port-holder.ts';
import type { PortHolders, RunTool } from './port-holder.ts';
import type { EndSignal } from './port-holder-linux.ts';
import { bootIdOf, parseStat, realProcFs } from './proc-linux.ts';
import type { ProcFs } from './proc-linux.ts';
import { effectiveConfigDir } from './server.ts';

/** The most a system program may print (a netstat table of a busy machine is a few hundred KB). */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * Starts `file` (an absolute path, which the caller built) with `args` as an argument array: no shell, no console window, ended when it runs past `boundMs`.
 * Resolves with its standard output; rejects when it cannot be started, exits with an error or is cut.
 */
export const runTool: RunTool = (file, args, boundMs) =>
  new Promise<string>((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: boundMs, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(stdout);
    });
  });

/** How long `whoami.exe` may take; it answers at once, so this only bounds a wedged one. */
const WHOAMI_BOUND_MS = 15_000;

/**
 * The SID of the account the shell's own token belongs to, from `whoami /user` (`"domain\name","S-1-5-21-…"`; the SID is the same in every language and has no letter a console
 * code page could spoil, which a name does). The environment's `USERDOMAIN` and `USERNAME` describe the session (an ssh session says WORKGROUP) and are not read. Undefined when
 * `whoami.exe` cannot be run or prints no SID: nothing is then "the user's own".
 */
export async function tokenSid(env: NodeJS.ProcessEnv, run: RunTool): Promise<string | undefined> {
  try {
    // Only the LAST field counts, so a name that holds an SID-shaped part is never the account. The worker (config-dir.ts) and the smoke (scripts/app-checks.mjs) hold the same
    // pattern; scripts/whoami-sid.test.mjs keeps the three alike.
    return /"(S-1-\d+(?:-\d+)+)"\s*$/m.exec(await run(systemTool(env, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], WHOAMI_BOUND_MS))?.[1];
  } catch {
    return undefined;
  }
}

/** The text of the file `file`, `undefined` when it is not there; any other failure rejects (a lock that cannot be read is not a lock that is not there). */
export async function textOrUndefined(read: (file: string) => Promise<string>, file: string): Promise<string | undefined> {
  try {
    return await read(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Whether process `pid` lives: a signal 0 reaches it (or is refused for lack of rights, which is a process too). `kill` is `process.kill`. */
export function processAlive(pid: number, kill: (pid: number, signal: 0) => unknown): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The start time of `pid` as the worker writes it into its lock (`procStart`: field 22 of /proc/<pid>/stat as text); undefined when /proc cannot be read or is no stat line. */
async function startTimeOf(proc: ProcFs, pid: number): Promise<string | undefined> {
  try {
    const stat = parseStat(await proc.readText(`/proc/${pid}/stat`));
    return stat === undefined ? undefined : String(stat.startTicks);
  } catch {
    return undefined;
  }
}

/** What the shell can read of the system for a lock: the pid, the pipe or socket of the lock's token on either system, and on Linux the boot id and the start time of /proc too. */
function lockEvidenceFor(platform: DesktopPlatform, proc: ProcFs): LockEvidence {
  const common: LockEvidence = {
    isAlive: (pid) => processAlive(pid, (target, signal) => process.kill(target, signal)),
    pipeAnswers: (token) => somethingListensOn(lockPipeName(token, platform)),
  };
  return platform === 'linux' ? { ...common, bootId: () => bootIdOf(proc), startTimeOf: (pid) => startTimeOf(proc, pid) } : common;
}

/**
 * Whether a live AIM holds the config folder `configDir`'s lock, by the worker's own evidence (`lock-reader.ts`: the pid, the lock's named pipe or socket, on Linux the boot id and the two
 * start times, then the lock's start against the boot): the shell's wait for a previous run, the installer's `--quit` and the port module's judgement of a leftover all ask it.
 * A lock that cannot be read counts as held. `proc` is the real /proc unless a test gives another.
 */
export function configLockHeld(configDir: string, platform: DesktopPlatform, proc: ProcFs = realProcFs): Promise<boolean> {
  return lockIsHeld({
    read: () => textOrUndefined((file) => readFile(file, 'utf8'), path.join(configDir, 'aim.lock')),
    ...lockEvidenceFor(platform, proc),
  });
}

/** The token of the config folder's lock now (`lockTokenOf`); undefined when there is no lock, or it cannot be read or names none. Never rejects. */
export async function configLockToken(configDir: string): Promise<string | undefined> {
  try {
    const text = await textOrUndefined((file) => readFile(file, 'utf8'), path.join(configDir, 'aim.lock'));
    return text === undefined ? undefined : lockTokenOf(text);
  } catch {
    return undefined;
  }
}

/**
 * The three readers of the config folder's lock the shell wires, for the folder the worker really uses (`effectiveConfigDir`: the shell's own `AIM_CONFIG_DIR` over the plan's):
 * whether a live AIM holds it (the wait for a previous run, `--quit` and the port module) and its token (the wait for a start's worker).
 */
export function lockReadersFor(
  env: NodeJS.ProcessEnv,
  defaultDir: string,
  platform: DesktopPlatform,
): { lockHeld: () => Promise<boolean>; lockToken: () => Promise<string | undefined> } {
  const dir = effectiveConfigDir(env, defaultDir);
  return { lockHeld: () => configLockHeld(dir, platform), lockToken: () => configLockToken(dir) };
}

/** Sends `signal` to process `pid`: the one place the Linux port reader signals anything. Throws with the error's `code` when it cannot (ESRCH: no such process, EPERM: not allowed). */
export function signalProcess(pid: number, signal: EndSignal): void {
  process.kill(pid, signal);
}

/** Waits `ms` milliseconds. */
export const sleepMs = (ms: number): Promise<void> => pause(ms);

export interface SystemPortHoldersOptions {
  platform: DesktopPlatform;
  /** The shell's environment (Windows reads `SystemRoot` from it). */
  env: NodeJS.ProcessEnv;
  /** This install's server Node. */
  serverNode: string;
  /** The config folder the server uses (`effectiveConfigDir`): the one the lock and a leftover's `AIM_CONFIG_DIR` are compared with. */
  configDir: string;
  /** The shell's own user id (`process.getuid()`); undefined where the system has none. */
  uid: number | undefined;
  lockHeld: () => Promise<boolean>;
}

/**
 * The reader of who holds the port, over the real system of `platform`: Windows over `netstat.exe` and PowerShell, Linux over /proc. Undefined when Linux cannot say which user the shell is
 * (nothing could then be judged own, so there is nothing to ask).
 */
export function systemPortHolders(options: SystemPortHoldersOptions): PortHolders | undefined {
  const { platform, env, serverNode, configDir, uid, lockHeld } = options;
  if (platform === 'win32') return portHoldersFor('win32', { env, run: runTool, serverNode, userSid: () => tokenSid(env, runTool), lockHeld });
  if (uid === undefined) return undefined;
  return portHoldersFor('linux', { proc: realProcFs, serverNode, configDir, uid, lockHeld, signal: signalProcess, sleep: sleepMs });
}
