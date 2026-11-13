// Two things `corepack pnpm tools:fetch` needs of Windows (Task W3-fetch fix round 1), kept apart so they can be tested:
//
// - `systemDirectory`: where Windows' own programs (msiexec, taskkill) are, WITHOUT trusting an environment variable a caller could set
//   (`SystemRoot`, `windir`). It asks the process loader: Node's diagnostic report lists the modules loaded into the process with their full
//   paths, and ntdll.dll is always loaded from the system directory by Windows itself. The folder of that file, when it is a drive path called
//   System32, is the answer; anything else (no report, a relative or UNC path, another folder name) is "not established" and the caller refuses
//   to start the program. (The report is asked without the environment: `excludeEnv`.)
// - `runProgram` (`runInstaller` is the same without output): runs one program with a timeout whose end is the end of the WHOLE tree it started. `spawnSync`'s timeout kills only the
//   client it started; Windows Installer's client can have children, and so can pip. On the timeout the injected `endTree(pid)` is called once with the pid of
//   the process this function spawned: the real one is the PRODUCT's tree killer (apps/worker/src/sys.ts `endTree`, `endProcessTree` below): on Windows
//   `taskkill /PID <pid> /T /F` by that pid (never by image name), elsewhere the process GROUP (the program is started as the leader of one: `detached`) and its
//   descendants by parent pid, SIGKILL at once. What it
//   does NOT end: the Windows Installer SERVICE (msiserver) that msiexec may have asked to do part of the work is a system service started by
//   Windows, not a child of the client; it is never touched, and it may finish or time out by itself.
import { spawn as spawnChild } from 'node:child_process';
import { win32 } from 'node:path';
import { URL } from 'node:url';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';

const defaultTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (timer) => clearTimeout(timer) };

/** The System32 folder from a diagnostic report's loaded modules (see the header), or undefined. */
export function systemDirectoryFrom(report) {
  const modules = Array.isArray(report?.sharedObjects) ? report.sharedObjects : [];
  for (const file of modules) {
    if (typeof file !== 'string' || !/^[A-Za-z]:\\/.test(file) || win32.basename(file).toLowerCase() !== 'ntdll.dll') continue;
    const folder = win32.dirname(file);
    if (win32.basename(folder).toLowerCase() === 'system32') return folder;
  }
  return undefined;
}

/** The System32 folder of this Windows machine as the loader reports it, or undefined (not Windows, or not established). */
export function systemDirectory() {
  if (process.platform !== 'win32') return undefined;
  const before = process.report.excludeEnv;
  process.report.excludeEnv = true;
  try {
    return systemDirectoryFrom(process.report.getReport());
  } finally {
    process.report.excludeEnv = before;
  }
}

/**
 * Ends the process `pid` and everything it started with the PRODUCT's tree killer (apps/worker/src/sys.ts `endTree`: one mechanism, not a second one in the
 * scripts), without grace (SIGKILL at once off Windows; `taskkill /F` on Windows has none either). On Windows the system directory (from the process loader,
 * `systemDirectory()`) gives `taskkill`'s place; without it nothing is started and this throws. Off Windows the group of `pid` is signalled (the program leads one,
 * see `runProgram`) and so are the descendants found by parent pid. `endTree` is the test seam.
 */
export async function endProcessTree(pid, { platform = process.platform, systemDirectory: directory, endTree }) {
  const end = endTree ?? (await import(new URL('../apps/worker/src/sys.ts', import.meta.url).href)).endTree;
  if (platform !== 'win32') return end(pid, { platform, grace: false });
  if (directory === undefined) throw new Error('could not establish the Windows directory from the process loader: the process tree cannot be ended with taskkill');
  return end(pid, { platform, grace: false, env: { SystemRoot: win32.dirname(directory) } });
}

/** At most this much of each of stdout and stderr is kept (a tail is all a message needs). */
const KEPT_BYTES = 1024 * 1024;

/** Appends `chunk` to `kept` and trims it to its last KEPT_BYTES. */
const keep = (kept, chunk) => (kept + chunk).slice(-KEPT_BYTES);

/**
 * Runs `file args` (no shell, no input, no window; `env` when given) and resolves with `{ status }` when it exits, `{ status: null, error }` when it cannot start,
 * and, after `timeoutMs`, `{ status: null, error: ETIMEDOUT, ended: true }` once `endTree(pid)` has returned. `capture` also keeps its output as `stdout` and
 * `stderr`. Off Windows the program is started `detached`, the leader of a process group of its own, so that the tree killer can signal the whole group (the way the
 * product starts a streamed tool); on Windows there are no such groups. `platform`, `spawn`, `timers` and `endTree` are the test seams.
 */
export function runProgram(file, args, { timeoutMs, endTree, env, capture = false, platform = process.platform, spawn = spawnChild, timers = defaultTimers }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer;
    let stdout = '';
    let stderr = '';
    const done = (result) => {
      if (settled) return;
      settled = true;
      timers.clear(timer);
      resolve(capture ? { stdout, stderr, ...result } : result);
    };
    const failure = new Error(`the program did not finish within ${Math.round(timeoutMs / 1000)} s`);
    const timeoutResult = { status: null, error: Object.assign(failure, { code: 'ETIMEDOUT' }), ended: true };
    let child;
    try {
      child = spawn(file, args, { stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore', windowsHide: true, detached: platform !== 'win32', ...(env === undefined ? {} : { env }) });
    } catch (error) {
      done({ status: null, error });
      return;
    }
    child.stdout?.setEncoding?.('utf8').on('data', (chunk) => (stdout = keep(stdout, chunk)));
    child.stderr?.setEncoding?.('utf8').on('data', (chunk) => (stderr = keep(stderr, chunk)));
    child.on('error', (error) => done({ status: null, error }));
    child.on(capture ? 'close' : 'exit', (code) => done(timedOut ? timeoutResult : { status: code }));
    timer = timers.set(() => {
      timedOut = true;
      Promise.resolve(endTree(child.pid)).then(
        () => done(timeoutResult),
        () => done(timeoutResult),
      );
    }, timeoutMs);
  });
}

/** `runProgram` without its output: for Windows' installer, whose result is its exit code and its own log. */
export const runInstaller = (file, args, options) => runProgram(file, args, { ...options, capture: false });
