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
//   `taskkill /F` of the tool and of the descendants the process list PROVES (one that began before its listed parent is a stranger; no `/T`, no image name), and
//   nothing at all when the program has already exited (its pid may be a stranger's), elsewhere the process GROUP (the program is started as the leader of one:
//   `detached`) and its descendants by parent pid, SIGKILL at once; off Windows the run then settles only once the program is gone (bounded), and SIGINT, SIGTERM and SIGHUP
//   end the tree too while it runs (the detached program no longer gets the terminal's Ctrl+C; fix round 4). What it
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
 * `systemDirectory()`) gives `taskkill`'s place; without it nothing is started and this throws. The product's tree killer ends the tool and the descendants its process
 * list proves, never by `taskkill /T`. Off Windows the group of `pid` is signalled (the program leads one, see `runProgram`) and so are the descendants found by parent pid.
 * `endTree` is the test seam.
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
 * Off Windows, how long a timed-out run waits after the tree end for the program it spawned to be gone (its `exit`, or its `close` when the output is kept,
 * which also waits for every process holding its output pipes) before it settles anyway (fix round 4).
 */
export const SETTLE_AFTER_END_MS = 5000;

/** What ends `tools:fetch` from outside off Windows: Ctrl+C in the terminal, a plain `kill`, the terminal closing. */
const ENDING_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Calls `endTree(pid)` and resolves when it has returned or failed, also when it throws at once (the run settles either way). */
async function endQuietly(endTree, pid) {
  try {
    await endTree(pid);
  } catch {
    // the tree killer reports its own failure; the caller settles all the same
  }
}

/**
 * Off Windows, until the function it returns is called: a signal in ENDING_SIGNALS ends the tree of `pid` and is then raised again, so the command ends the way it would
 * have without the listener. Needed because the program is started `detached` there (see `runProgram`): it is not in the terminal's foreground group any more, so
 * Ctrl+C no longer reaches it, and without this it would keep running after the command died (fix round 4, M-H). Returns the function that removes the listeners.
 */
function endOnSignals(pid, { endTree, signals, raise }) {
  const listeners = [];
  const drop = () => {
    for (const [signal, listener] of listeners.splice(0)) signals.off(signal, listener);
  };
  for (const signal of ENDING_SIGNALS) {
    const listener = () => {
      drop();
      void endQuietly(endTree, pid).then(() => raise(signal));
    };
    signals.on(signal, listener);
    listeners.push([signal, listener]);
  }
  return drop;
}

/**
 * Runs `file args` (no shell, no input, no window; `env` when given) and resolves with `{ status }` when it exits, `{ status: null, error }` when it cannot start,
 * and, after `timeoutMs`, `{ status: null, error: ETIMEDOUT, ended: true }` once `endTree(pid)` has returned (on Windows: `taskkill /F` of the proven pids has finished; with no `endTree` call when the program had already exited) and, off
 * Windows, once the program is gone too: there `endTree` only QUEUES a SIGKILL, so a caller that removes the program's folder next would race a process still
 * being torn down; the wait is bounded by SETTLE_AFTER_END_MS. `capture` also keeps its output as `stdout` and `stderr`. Off Windows the program is started
 * `detached`, the leader of a process group of its own, so that the tree killer can signal the whole group (the way the product starts a streamed tool); on
 * Windows there are no such groups. Being detached also takes it out of the terminal's Ctrl+C, so off Windows SIGINT, SIGTERM and SIGHUP end the tree while it
 * runs and are then raised again (`endOnSignals`); on Windows the program shares the console and gets Ctrl+C itself. `platform`, `spawn`, `timers`, `endTree`,
 * `signals` (the emitter of the signals, default `process`) and `raise` (raises a signal on this process again) are the test seams.
 */
export function runProgram(file, args, { timeoutMs, endTree, env, capture = false, platform = process.platform, spawn = spawnChild, timers = defaultTimers, signals = process, raise = (signal) => process.kill(process.pid, signal) }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let endReturned = false;
    let exited = false;
    let gone = false;
    let timer;
    let stdout = '';
    let stderr = '';
    let dropSignals = () => undefined;
    const done = (result) => {
      if (settled) return;
      settled = true;
      timers.clear(timer);
      dropSignals();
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
    child.on('exit', () => {
      gone = true;
    });
    child.on(capture ? 'close' : 'exit', (code) => {
      exited = true;
      if (!timedOut) done({ status: code });
      else if (endReturned) done(timeoutResult);
    });
    if (platform !== 'win32' && child.pid !== undefined) dropSignals = endOnSignals(child.pid, { endTree, signals, raise });
    timer = timers.set(() => {
      timedOut = true;
      // On Windows a program that has exited has given its pid back, and its tree is no longer found by it: nothing is ended by that pid (it may be a stranger's by now).
      const end = platform === 'win32' && gone ? Promise.resolve() : endQuietly(endTree, child.pid);
      void end.then(() => {
        endReturned = true;
        if (platform === 'win32' || exited) done(timeoutResult);
        else timer = timers.set(() => done(timeoutResult), SETTLE_AFTER_END_MS);
      });
    }, timeoutMs);
  });
}

/** `runProgram` without its output: for Windows' installer, whose result is its exit code and its own log. */
export const runInstaller = (file, args, options) => runProgram(file, args, { ...options, capture: false });
