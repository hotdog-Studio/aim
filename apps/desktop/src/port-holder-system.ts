// The real programs behind `port-holder.ts`: the one place the shell starts a system program for the port's holder. Nothing here loads Electron.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readdir, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { lockIsHeld, lockPipeName, lockTokenOf, somethingListensOn } from './lock-reader.ts';
import { systemTool } from './port-holder.ts';
import type { RunTool } from './port-holder.ts';
import type { ProcFs } from './port-holder-linux.ts';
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

/**
 * The account the shell runs as on Linux: its user id as text, which a holder's owner (the user id in /proc/<pid>/status) is compared with; undefined where the system has no user ids
 * (`getuid` is `process.getuid`) or will not say.
 */
export function currentUid(getuid: (() => number) | undefined): string | undefined {
  const uid = getuid?.();
  return uid === undefined || uid < 0 ? undefined : String(uid);
}

/** The real /proc, the clock and the signal behind `port-holder-linux.ts`: the one place it reads the file system or signals a process. */
export const procFs: ProcFs = {
  readText: (file) => readFile(file, 'utf8'),
  readLink: (file) => readlink(file),
  list: (dir) => readdir(dir),
  realPath: (file) => realpath(file),
  signal: (pid, signal) => {
    process.kill(pid, signal);
  },
  sleep: (ms) => sleepFor(ms),
};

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

/** Field 22 of /proc/<pid>/stat, the start time on Linux (`startTimeFromStat` of the worker's config-dir.ts); undefined where there is no /proc. */
export function processStartTime(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return undefined;
    const value = stat.slice(close + 1).trim().split(/\s+/)[19];
    return value !== undefined && /^\d+$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The kernel's boot id (Linux); undefined where there is none. */
export function processBootId(): string | undefined {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a live AIM holds the config folder `configDir`'s lock, by the worker's own evidence (`lock-reader.ts`: the lock's named pipe first, then the start times, then the pid):
 * the shell's wait for a previous run, the installer's `--quit` and the port module's judgement of a leftover all ask it. A lock that cannot be read counts as held.
 */
export function configLockHeld(configDir: string): Promise<boolean> {
  return lockIsHeld({
    read: () => textOrUndefined((file) => readFile(file, 'utf8'), path.join(configDir, 'aim.lock')),
    isAlive: (pid) => processAlive(pid, (target, signal) => process.kill(target, signal)),
    pipeAnswers: (token) => somethingListensOn(lockPipeName(token)),
    startTimeOf: processStartTime,
    bootId: processBootId,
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
 * whether a live AIM holds it (D1's wait, `--quit` and the port module) and its token (the wait for a start's worker).
 */
export function lockReadersFor(env: NodeJS.ProcessEnv, defaultDir: string): { lockHeld: () => Promise<boolean>; lockToken: () => Promise<string | undefined> } {
  const dir = effectiveConfigDir(env, defaultDir);
  return { lockHeld: () => configLockHeld(dir), lockToken: () => configLockToken(dir) };
}
