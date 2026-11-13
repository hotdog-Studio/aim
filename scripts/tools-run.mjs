// Two things `corepack pnpm tools:fetch` needs of Windows (Task W3-fetch fix round 1), kept apart so they can be tested:
//
// - `systemDirectory`: where Windows' own programs (msiexec, taskkill) are, WITHOUT trusting an environment variable a caller could set
//   (`SystemRoot`, `windir`). It asks the process loader: Node's diagnostic report lists the modules loaded into the process with their full
//   paths, and ntdll.dll is always loaded from the system directory by Windows itself. The folder of that file, when it is a drive path called
//   System32, is the answer; anything else (no report, a relative or UNC path, another folder name) is "not established" and the caller refuses
//   to start the program. (The report is asked without the environment: `excludeEnv`.)
// - `runInstaller`: runs one program with a timeout whose end is the end of the WHOLE tree it started. `spawnSync`'s timeout kills only the
//   client it started; Windows Installer's client can have children. On the timeout the injected `endTree(pid)` is called once with the pid of
//   the process this function spawned (the real one is `taskkill /PID <pid> /T /F` by that pid, scripts/start.mjs; never by image name). What it
//   does NOT end: the Windows Installer SERVICE (msiserver) that msiexec may have asked to do part of the work is a system service started by
//   Windows, not a child of the client; it is never touched, and it may finish or time out by itself.
import { spawn as spawnChild } from 'node:child_process';
import { win32 } from 'node:path';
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
 * Runs `file args` (no shell, no input, no window) and resolves with `{ status }` when it exits, `{ status: null, error }` when it cannot start,
 * and, after `timeoutMs`, `{ status: null, error: ETIMEDOUT, ended: true }` once `endTree(pid)` has returned. `spawn`, `timers` and `endTree`
 * are the test seams.
 */
export function runInstaller(file, args, { timeoutMs, endTree, spawn = spawnChild, timers = defaultTimers }) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer;
    const done = (result) => {
      if (settled) return;
      settled = true;
      timers.clear(timer);
      resolve(result);
    };
    const failure = new Error(`the installer did not finish within ${Math.round(timeoutMs / 1000)} s`);
    const timeoutResult = { status: null, error: Object.assign(failure, { code: 'ETIMEDOUT' }), ended: true };
    let child;
    try {
      child = spawn(file, args, { stdio: 'ignore', windowsHide: true });
    } catch (error) {
      done({ status: null, error });
      return;
    }
    child.on('error', (error) => done({ status: null, error }));
    child.on('exit', (code) => done(timedOut ? timeoutResult : { status: code }));
    timer = timers.set(() => {
      timedOut = true;
      Promise.resolve(endTree(child.pid)).then(
        () => done(timeoutResult),
        () => done(timeoutResult),
      );
    }, timeoutMs);
  });
}
