#!/usr/bin/env node
// The container's supervisor (spec: tini runs it as `node start.mjs` in /app). Starts the worker
// and the Next server side by side and forwards SIGTERM/SIGINT to both.
//
// The first command is the worker, every later one is a web process. A web that dies on its own is
// started again with a back-off (1 s, doubling to 30 s; the delay starts over once a web has stayed
// up for a minute) and the worker is not touched, so a running import survives a web crash (D24,
// SC-11). The worker dying ends the container: the supervisor stops the web (SIGTERM, then SIGKILL
// after 38 s: past the worker's 30 s grace, the 5 s its notifications get after a forced fail and
// its close) and exits with the worker's code, or 1, so Docker's restart policy brings the pair
// back. After a forwarded signal it exits 0 when both stopped cleanly.
//
// On Windows (design 5.6) there is no SIGTERM and a signal sent to a process ends it outright, so a stop (Ctrl+C, Ctrl+Break) asks
// the worker through its token-protected `POST /shutdown` instead and waits for it; the web server exits on the interrupt by itself
// (it shares the console) and is ended once the worker is down. `node start.mjs stop`, from another console, does the same for a
// running AIM found through `aim.lock` in the config folder and waits up to 45 s for it to be gone. The supervisor puts itself in the
// Windows helper's kill-on-close job first (design 5.4), so a killed supervisor leaves nothing running. The children run with this
// Node (`process.execPath`); the web server listens on 127.0.0.1 unless HOSTNAME says otherwise (the image sets 0.0.0.0).
// A parent that owns this process (the desktop app, design 6.2) sets `AIM_PARENT_LINK=stdin`: the supervisor then reads its standard input, and the line
// "stop", or the end of the input (the parent is gone), is a stop in order, counted as SIGTERM's (`underParentLink`). Without the variable nothing reads
// standard input (a container's is closed from the start). Off Windows every child also gets a pipe as its standard input and `AIM_PARENT_WATCH=1`: the
// worker and `web-entry.mjs` (which starts the web) end when that pipe ends, which is when this supervisor dies, however it dies. On Windows the job does
// that. `AIM_LOG_FILE=<path>` sends this supervisor's lines and both children's output to that file (rotated at the start when it is over 5 MiB).
//
//   node start.mjs                                        # in the image
//   node start.mjs stop                                   # stops a running AIM, from another console
//   AIM_START_CMDS='[["node","a.mjs"],["node","b.mjs"]]' node scripts/start.mjs
//
// AIM_START_CMDS (the commands), AIM_START_KILL_AFTER_MS (the SIGKILL delay) and
// AIM_START_WEB_BACKOFF_MS / AIM_START_WEB_BACKOFF_MAX_MS / AIM_START_WEB_STABLE_MS (the web restart
// delay, its ceiling and the up-time that resets it) exist for the supervisor's own tests
// (scripts/start.test.mjs); the image sets none of them.
//
// The logic is `createSupervisor`, which takes its process, clock and timer functions as arguments:
// scripts/start-supervisor.test.mjs drives it with fake children and a fake monotonic clock. The
// wiring to the real ones runs only when this file is the entry point (`import.meta.main`), and it
// has to stay in this one file because the image copies start.mjs (and web-entry.mjs beside it) alone.
import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import { existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { dirname, join, posix, resolve as resolvePath, win32 } from 'node:path';
import { performance } from 'node:perf_hooks';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as sleepMs } from 'node:timers/promises';

// Node's own fetch and abort signal, named once as the other scripts do (eslint's no-undef knows no Node 24 globals here).
// `process` too, and NOT `import process from 'node:process'`: that import reads every property of `process`, `stdin` among them, which creates the stream, and nothing may touch
// standard input unless the parent link is on (a container's is closed from the start). `AbortSignal` and `fetch` are Node's own, named once as the other scripts do.
const { AbortSignal, fetch, process } = globalThis;

/** The longest delay setTimeout takes: a larger one fires after 1 ms, which would be a tight crash loop. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Set to 1 in a child's environment when its standard input is a pipe the supervisor holds: the child ends when it ends (`parentWatchOf`). */
export const PARENT_WATCH_ENV = 'AIM_PARENT_WATCH';

/** The desktop shell's secret for its own window (design 6.4): the web reads it; no other process of AIM may hold it (`childEnv`). */
export const DESKTOP_SECRET_ENV = 'AIM_DESKTOP_SECRET';

/** The file the supervisor and its children write their output to, when it is set (`openLogFile`). */
export const LOG_FILE_ENV = 'AIM_LOG_FILE';

/**
 * A positive whole number of milliseconds from `env[name]`: a larger one is cut to MAX_TIMER_MS, and anything
 * else that is set (not missing, not empty) gives the fallback. Each of those two calls `warn(message)` (SW-A-14).
 */
export function envMs(env, name, fallback, warn = () => undefined) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    warn(`start: ${name}=${raw} is not a positive whole number of milliseconds; using ${fallback}`);
    return fallback;
  }
  if (value > MAX_TIMER_MS) {
    warn(`start: ${name}=${raw} is more than a timer takes; using ${MAX_TIMER_MS}`);
    return MAX_TIMER_MS;
  }
  return value;
}

/** The environment of a program the supervisor starts for itself (the job helper, `taskkill`, PowerShell): this process's own, without the desktop window's secret, which only the web may hold (`childEnv`). */
export function ownToolEnv(env = process.env) {
  const out = { ...env };
  delete out[DESKTOP_SECRET_ENV];
  return out;
}

/** What `taskkill` exits with when the pid is not there (any more): the tree has ended by itself. */
const TASKKILL_NOT_FOUND = 128;

/** Runs `taskkill.exe` from its fixed path with execFile (never a shell, never a PATH lookup); an exit code is an answer, not an error. Exported for the tests, which run it on a stand-in program. */
export function runTaskkill(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 10_000, env: ownToolEnv() }, (error, _stdout, stderr) => {
      if (!error) resolve({ code: 0, stderr });
      else resolve({ code: typeof error.code === 'number' ? error.code : null, stderr: stderr || error.message });
    });
  });
}

/** `<SystemRoot>\System32\<tail>` for a Windows system program; `C:\Windows` when the variable is missing. */
export function systemTool(env, ...tail) {
  return win32.join(env.SystemRoot ? env.SystemRoot : String.raw`C:\Windows`, 'System32', ...tail);
}

/**
 * PowerShell that turns `$s`, the raw CIM creation date of a process (`yyyyMMddHHmmss.ffffff` + a signed offset in minutes, as WMI states it: `20261101015000.000000-240`), into
 * `$t`, its UTC ticks. The CIM cmdlets hand over a LOCAL `DateTime` with the offset dropped, so in the hour the clocks repeat in autumn a child started after the step back reads as
 * OLDER than its parent, and the creation-time rule (`olderThan`) would drop it from its own tree. The offset in the raw string tells the two apart. An empty date gives an empty `$t`
 * (a time that cannot be read decides nothing). Needs Windows PowerShell's `Get-WmiObject` (the 5.1 the listing runs under), the one cmdlet that returns the raw string.
 */
export const CIM_UTC_TICKS = "$t=''; if ($s) { $d=[DateTime]::ParseExact($s.Substring(0,21),'yyyyMMddHHmmss.ffffff',[Globalization.CultureInfo]::InvariantCulture); $t=$d.AddMinutes(-[int]$s.Substring(21)).Ticks }";

/** The PowerShell command that prints the Windows process listing: `pid,parent pid,creation time in UTC ticks,name` per line. */
export const WINDOWS_LISTING = `Get-WmiObject Win32_Process | ForEach-Object { $s=$_.CreationDate; ${CIM_UTC_TICKS}; '{0},{1},{2},{3}' -f $_.ProcessId, $_.ParentProcessId, $t, $_.Name }`;

/** The processes of the text `WINDOWS_LISTING` prints, as `{ pid, ppid, started, name }`; a line that is not one is left out. */
export function parseWindowsListing(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const [pid, ppid, started, ...name] = line.trim().split(',');
    if (/^\d+$/.test(pid ?? '') && /^\d+$/.test(ppid ?? '')) out.push({ pid: Number(pid), ppid: Number(ppid), started: started ?? '', name: name.join(',') });
  }
  return out;
}

/** Every process on this Windows machine, listed by PowerShell from its absolute path (tasklist has no parents). Rejects when PowerShell fails or takes more than 30 s. */
export function listWindowsProcesses(env) {
  const file = systemTool(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LISTING];
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, env: ownToolEnv() }, (error, stdout) => {
      if (error) reject(error instanceof Error ? error : new Error('PowerShell could not list the processes'));
      else resolve(parseWindowsListing(stdout));
    });
  });
}

/**
 * Whether `child` began before `parent` did, by their creation times (UTC ticks on Windows, `CIM_UTC_TICKS`, so the hour the clocks repeat in autumn cannot make a later child
 * read as older; clock ticks since boot on Linux; both whole numbers that grow). Such a process is not the parent's child: its real parent ended and a later process took the pid (Windows keeps the parent pid of a process
 * for ever; the gate on f259341 counted the system's MoNotificationUx.exe as AIM's that way). A time that cannot be read decides nothing.
 */
export function olderThan(child, parent) {
  const NUMBER = /^\d+$/;
  return NUMBER.test(child.started) && NUMBER.test(parent.started) && BigInt(child.started) < BigInt(parent.started);
}

/**
 * Whether `child` is PROVEN to be below `parent`: both creation times are readable and the child did not begin before the parent. A child (or a parent) whose time cannot be
 * read proves nothing, so it is not ended as a descendant: the rule of `provenDescendants` in apps/worker/src/sys.ts, which drops such a process from its list (a test holds
 * the two to one answer). `olderThan` alone would let it through, since a time that cannot be read decides nothing there.
 */
const provablyBelow = (child, parent) => /^\d+$/.test(child.started) && /^\d+$/.test(parent.started) && !olderThan(child, parent);

/**
 * The process `rootPid` and everything below it in `list` (children, their children, ...), root first; empty when the root is not listed. A process
 * that names one of them as its parent but began before it is left out (`olderThan`). With `proven` (what ENDING a tree asks for, `pidsToEnd`) a process whose time,
 * or its parent's, cannot be read is left out too (`provablyBelow`): it may be a stranger, and ending it is the harm. Without it such a process is kept, which is the
 * safe side for COUNTING what a stop left running (scripts/preflight-native.mjs: a survivor that cannot be proven is still reported). The root itself is listed whatever
 * its own time: the caller holds it (the supervisor's child, checked against its parent pid in `pidsToEnd`), so a root whose time cannot be read is ended alone, with
 * nothing below it (the worker's `endTree` ends such a tool by its handle and likewise finds no descendants).
 */
export function descendants(list, rootPid, { proven = false } = {}) {
  const root = list.find((p) => p.pid === rootPid);
  if (root === undefined) return [];
  const out = [root];
  const seen = new Set([rootPid]);
  // The loop reads `out` while it grows: a for...of over an array also visits what is pushed meanwhile.
  for (const current of out) {
    for (const p of list) {
      if (p.ppid === current.pid && !seen.has(p.pid) && (proven ? provablyBelow(p, current) : !olderThan(p, current))) {
        seen.add(p.pid);
        out.push(p);
      }
    }
  }
  return out;
}

/**
 * The pids to end for the tree of `pid`, deepest first (a parent that watches its child, as `node --watch` does, is ended after it): the process and
 * the processes PROVEN to be below it (`descendants`: a process that began before its listed parent is a stranger that names a reused pid). When
 * `parentPid` is given the process itself must be that parent's child and not older than it, or `pid` has been reused since and nothing is ended.
 * Empty when `pid` is not listed.
 */
export function pidsToEnd(list, pid, parentPid) {
  const tree = descendants(list, pid, { proven: true });
  if (tree.length === 0) return [];
  if (parentPid !== undefined) {
    const parent = list.find((p) => p.pid === parentPid);
    if (tree[0].ppid !== parentPid || (parent !== undefined && olderThan(tree[0], parent))) return [];
  }
  return tree.map((p) => p.pid).reverse();
}

/**
 * The processes below `pid` that `pidsToEnd` leaves running because they are not proven (the creation time of the process or of its parent cannot be read): what the
 * default rule of `descendants` finds below `pid` that `proven` does not. Said once per stop by `endTree`.
 */
export function unprovenBelow(list, pid) {
  const proven = new Set(descendants(list, pid, { proven: true }).map((p) => p.pid));
  return descendants(list, pid).filter((p) => !proven.has(p.pid));
}

/**
 * The scripts' tree killer (Task 187, design 5.4): the contract of `endTree` in apps/worker/src/sys.ts, which these plain .mjs
 * files cannot import. On win32 it lists the processes, takes the tree of `pid` by `pidsToEnd` and runs one
 * `<SystemRoot>\System32\taskkill.exe /F /PID a /PID b ...` for exactly those. It never passes `/T`: taskkill builds its tree from the parent pids
 * alone, which Windows never clears, so it would end a stranger that still names a reused pid. No grace: Windows has no SIGTERM for a console
 * program. A pid that is already gone is not an error; any other failure is logged once, never thrown. When the listing fails only `pid` itself is
 * ended (the caller started it). A process below `pid` that is left running because its creation time (or its parent's) cannot be read is said once, through `warn`
 * with the list failure's, by pid and name. Elsewhere it sends one signal to the pid: `signal`, else SIGTERM with `grace` and SIGKILL without. The supervisor
 * owns the wait between the two (its kill delay), unlike the worker's, which waits 2 s itself. `run`, `list`, `env`, `kill` and `warn` are test seams.
 */
export async function endTree(pid, { platform, grace, signal, parentPid, run = runTaskkill, list = listWindowsProcesses, env = process.env, kill = process.kill, warn = console.error }) {
  if (platform !== 'win32') {
    try {
      kill(pid, signal ?? (grace ? 'SIGTERM' : 'SIGKILL'));
    } catch {
      // Already gone.
    }
    return;
  }
  let pids = [pid];
  let left = [];
  try {
    const listed = await list(env);
    pids = pidsToEnd(listed, pid, parentPid);
    if (pids.length > 0) left = unprovenBelow(listed, pid);
  } catch (err) {
    warn(`start: could not list the processes (${err.message}); ending only pid ${pid}`);
  }
  if (left.length > 0) {
    const named = left.map((p) => `${p.pid} (${p.name})`).join(', ');
    warn(`start: left running, because the creation time of the process or of its parent could not be read and nothing proves it is below pid ${pid}: ${named}`);
  }
  if (pids.length === 0) return;
  const args = ['/F', ...pids.flatMap((one) => ['/PID', String(one)])];
  const file = systemTool(env, 'taskkill.exe');
  let failure;
  try {
    const { code, stderr } = await run(file, args);
    if (code !== 0 && code !== TASKKILL_NOT_FOUND) failure = `exited with code ${code}: ${stderr.trim()}`;
  } catch (err) {
    failure = err.message;
  }
  if (failure !== undefined) warn(`${file} ${args.join(' ')} ${failure}`);
}

/** True once the child has ended (a number or a signal is recorded): its pid is free and may belong to another process by now. */
const hasExited = (child) => typeof child.exitCode === 'number' || typeof child.signalCode === 'string';

/**
 * Ends a supervised child the way its platform ends a process: on win32 its tree at once, by pids proven to be below it (`node --watch` and the
 * Next server run their work in children that a plain kill would leave behind); elsewhere the signal goes to the child itself, as it always did
 * (the worker's own handler then runs its 30 s grace). A child that has already exited is left alone on win32: its pid is free and may be a
 * stranger's. A child without a pid never started: the signal is a no-op on it. Returns the promise of the tree killer on win32 (a caller that
 * must not outlive the `taskkill` awaits it), else undefined.
 */
export function endChild(child, signal, platform, end = endTree, extra = {}) {
  if (platform === 'win32' && child.pid !== undefined) {
    if (hasExited(child)) return Promise.resolve();
    return end(child.pid, { platform, grace: false, parentPid: process.pid, ...extra });
  }
  child.kill(signal);
  return undefined;
}

/** How long `endByHandleFirst` waits for a child ended by its handle before it ends the child's tree. */
export const HANDLE_KILL_BOUND_MS = 3000;

/** Resolves true once `child` has exited (at once when it has), false when `ms` run out first; the listener is removed either way. */
export function exitedWithin(child, ms, setTimer = setTimeout, clearTimer = clearTimeout) {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimer(timer);
      resolve(true);
    };
    const timer = setTimer(() => {
      child.off('exit', onExit);
      resolve(false);
    }, ms);
    child.once('exit', onExit);
  });
}

/**
 * How the supervisor under a parent on Windows ends a child (`underParentLink`): the web once the worker is down, and either child when the kill delay
 * runs out. Through the child's OWN handle first (`child.kill`, which on win32 is
 * TerminateProcess and creates no process), and only when it is still there after `boundMs` through `end` (`endChild`: the process listing by
 * PowerShell, then taskkill). The order matters because the stop can happen while Windows shuts the machine down, and no source promises that a
 * new process can still be created then (CreateProcess may be refused, WMI may be stopping); the tree kill would need two. Natively the web gets the
 * console's interrupt and exits by itself; under a parent nothing interrupts it (the parent may have no console). A grandchild the handle
 * kill leaves behind ends with the job; a worker's tools end with its own helper's kill-on-close job, which the worker joined and which closes
 * when the worker's death closes the helper's stdin. A child that has exited is left alone: its pid may be a stranger's.
 */
export async function endByHandleFirst(child, signal, { platform, waitExit, end = endChild, boundMs = HANDLE_KILL_BOUND_MS, log = () => undefined }) {
  if (hasExited(child)) return;
  try {
    child.kill(signal);
  } catch {
    // Gone between the check and the kill.
  }
  if (await waitExit(boundMs)) return;
  log(`start: stop: pid ${child.pid} was still running ${boundMs} ms after it was ended by its handle; ending its tree`);
  await end(child, signal, platform);
}

/**
 * The stdio of a supervised child. Standard input: with `watch` (off Windows, `parentWatch`) a pipe the supervisor never writes to, so the child sees it end
 * when the supervisor dies; else under the parent link nothing (`ignore`: the supervisor's own stdin is the parent's pipe, which only the supervisor may
 * read: a child that inherited it could read the `stop` line); else inherited, as always. Output and error: the log file `logFd` when there is one, else inherited.
 */
export function childStdio({ link = false, watch = false, logFd } = {}) {
  let input = 'inherit';
  if (watch) input = 'pipe';
  else if (link) input = 'ignore';
  const output = logFd ?? 'inherit';
  return [input, output, output];
}

/**
 * The options of a supervised child's `spawn`. `windowsHide` is always on: it gives a child that has no stdio of its own to inherit no console window (libuv's
 * CREATE_NO_WINDOW), which is what a supervisor with no console of its own (a detached one, started by the desktop app) needs, or each child would show a console window at
 * every start; a console run (stdio inherited) is not changed by it.
 */
export function childSpawnOptions({ cwd, link = false, watch = false, logFd, env }) {
  return { cwd, stdio: childStdio({ link, watch, logFd }), env, windowsHide: true };
}

/**
 * How long after the kill delay a supervisor under a parent may still be alive once a stop has begun: the margin of its own bound (`stopBoundMs` of `createSupervisor`).
 * The bound is `killAfterMs` (38 s by default) plus this: 43 s. It stands before the 90 s that `AIM.exe --quit` waits for the running app (apps/desktop/src/quit-request.ts
 * `QUIT_WAIT_MS`), so a supervisor that cannot end its children is gone before the installer gives up; the shell itself waits for the supervisor's exit without a bound
 * (apps/desktop/src/server.ts `stop`) and relies on this one.
 */
export const STOP_BOUND_MARGIN_MS = 5000;

/** The platform's parent-death watch (design 6.2): the children get a pipe and `AIM_PARENT_WATCH=1` everywhere but Windows, where the job ends them. */
export const parentWatchOf = (platform) => platform !== 'win32';

/**
 * The config folder when nothing else says: `AIM_CONFIG_DIR`, else Linux `/config`, Windows `<ProgramData>\AIM` (`C:\ProgramData`
 * when the variable is missing); macOS has none and throws. In desktop mode (`AIM_DESKTOP=1`, and nothing else) the per-user folder:
 * Windows `<LOCALAPPDATA>\AIM\config` (`<USERPROFILE>\AppData\Local` when that is missing), Linux `<XDG_DATA_HOME>/aim/config` when
 * that is an absolute path, else `<HOME>/.local/share/aim/config`; with no home to build from it throws as macOS does. This file is
 * copied alone into the image and the build folder and cannot import packages/core/src/platform.ts, so it holds its own copy;
 * scripts/start-stop.test.mjs pins the two to the same answers.
 */
export function defaultConfigDir(platform, env) {
  if (env.AIM_CONFIG_DIR !== undefined) return env.AIM_CONFIG_DIR;
  if (platform === 'darwin') throw new Error('Set AIM_CONFIG_DIR: AIM has no default folders on this system');
  if (env.AIM_DESKTOP === '1') return desktopConfigDir(platform, env);
  if (platform !== 'win32') return '/config';
  return win32.join(env.ProgramData || String.raw`C:\ProgramData`, 'AIM');
}

/** The per-user config folder of a desktop install (the twin of `desktopConfigDir` in packages/core/src/platform.ts); a missing home throws. */
function desktopConfigDir(platform, env) {
  const noHome = () => new Error('Set AIM_CONFIG_DIR: AIM has no default folders on this system');
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || (env.USERPROFILE ? win32.join(env.USERPROFILE, 'AppData', 'Local') : undefined);
    if (local === undefined) throw noHome();
    return win32.join(local, 'AIM', 'config');
  }
  const xdg = env.XDG_DATA_HOME;
  const fromHome = env.HOME ? posix.join(env.HOME, '.local', 'share') : undefined;
  const data = xdg && posix.isAbsolute(xdg) ? xdg : fromHome;
  if (data === undefined) throw noHome();
  return posix.join(data, 'aim', 'config');
}

/** Where the worker is reached: `AIM_WORKER_URL`, the setting the web uses too, without trailing slashes; else the loopback default. */
export function workerUrlOf(env) {
  const url = env.AIM_WORKER_URL === undefined || env.AIM_WORKER_URL === '' ? 'http://127.0.0.1:8001' : env.AIM_WORKER_URL;
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

/**
 * The environment of a child. The web server listens on `HOSTNAME` and `PORT`: when none is set (an empty one is left as it is) it gets
 * 127.0.0.1 and 8000, so a native run is reachable from this machine only (D73) and at the image's own address (Next's default would be
 * 3000). The image sets 0.0.0.0 and 8000 itself and keeps them. `helperPath`, when the supervisor found the helper
 * beside itself, goes to both children as `AIM_HELPER_PATH`, so the worker does not guess it from its own folder. `AIM_DESKTOP_SECRET` (the desktop window's sign-in, design 6.4) stays in the web's
 * environment only: the worker starts user scripts, plugins and every tool with its environment, and any of them could otherwise act as the signed-in window. `watch` sets
 * `AIM_PARENT_WATCH=1` (the child ends when its standard input does); without it the variable is removed, so a child whose stdin is not the
 * supervisor's pipe (Windows: the console or nothing) never takes its end as a stop.
 */
export function childEnv({ role, env, helperPath, watch = false }) {
  const out = { ...env };
  if (role === 'web' && out.HOSTNAME === undefined) out.HOSTNAME = '127.0.0.1';
  if (role === 'web' && out.PORT === undefined) out.PORT = '8000';
  if (helperPath !== undefined) out.AIM_HELPER_PATH = helperPath;
  if (role !== 'web') delete out[DESKTOP_SECRET_ENV];
  if (watch) out[PARENT_WATCH_ENV] = '1';
  else delete out[PARENT_WATCH_ENV];
  return out;
}

/**
 * The helper exe the supervisor puts itself in a job with (win32 only): `AIM_HELPER_PATH` when set, else `<dir>/helper/aim-helper.exe`
 * where `dir` is the folder of start.mjs; undefined when it is not there, or the variable is not an absolute path (the worker refuses
 * that too). `fromEnv` says the variable named it, so the children already have it.
 */
export function supervisorHelperPath({ platform, env, dir, exists = existsSync }) {
  if (platform !== 'win32') return undefined;
  const fromEnv = env.AIM_HELPER_PATH !== undefined && env.AIM_HELPER_PATH !== '';
  const file = fromEnv ? env.AIM_HELPER_PATH : win32.join(dir, 'helper', 'aim-helper.exe');
  if (fromEnv && !win32.isAbsolute(file)) return undefined;
  return exists(file) ? { file, fromEnv } : undefined;
}

/**
 * How the helper is started: all three streams piped, none inherited. With windowsHide and no inherited stream libuv starts the process
 * with CREATE_NO_WINDOW, which gives it a console of its own; one stream inherited would leave it on the supervisor's console, where a
 * Ctrl+C or Ctrl+Break reaches it too (the helper holds the job, so its death would end the supervisor and everything under it at once).
 */
export const HELPER_SPAWN_OPTIONS = { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };

/**
 * Starts a helper process with its pipes (the real exe, or a stand-in with `args` in a test); its stderr goes on to `writeErr`, the supervisor's own stderr by default.
 * A write that fails (the output pipe is closed: EPIPE) never leaves this function: it is swallowed, and `onWriteError(error)` is told once, so the supervisor, whose
 * death would release the Windows job and end the worker in the middle of its stop, outlives a closed output.
 */
export function spawnHelper(file, args = [], writeErr = (chunk) => process.stderr.write(chunk), onWriteError = () => undefined) {
  const child = spawn(file, args, { ...HELPER_SPAWN_OPTIONS, env: ownToolEnv() });
  let told = false;
  child.stderr.on('data', (chunk) => {
    try {
      writeErr(chunk);
    } catch (error) {
      if (!told) onWriteError(error);
      told = true;
    }
  });
  // A read error of the helper's own pipe ends nothing either: the helper's exit is what the link reports.
  child.stderr.on('error', () => undefined);
  return child;
}

/** The log file is rotated at the start when it is over this many bytes (5 MiB), and this many old ones are kept (`<name>.1` is the newest). */
export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const LOG_KEEP = 3;

/**
 * Rotates `file` when it is larger than `maxBytes`: `<file>.<keep>` is dropped, each `.n` becomes `.n+1`, and the file becomes `.1`, so at most `keep` old
 * ones remain. True when it rotated; false for a file that is missing or small enough. A failure to rename throws (the caller carries on and appends).
 */
export function rotateLogFile(file, { maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP } = {}) {
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return false;
  }
  if (size <= maxBytes) return false;
  rmSync(`${file}.${keep}`, { force: true });
  for (let n = keep - 1; n >= 1; n -= 1) {
    if (existsSync(`${file}.${n}`)) renameSync(`${file}.${n}`, `${file}.${n + 1}`);
  }
  renameSync(file, `${file}.1`);
  return true;
}

/**
 * Opens the log file for appending, readable by its owner only (`0o600` where the system has modes, when the file is made: a log on disk outlives a console line): its folder
 * is made, and a file over the cap is rotated first (a rotation that fails is not an error: the old file is appended to, and the failure comes back as `warning`). Returns
 * `{ fd, warning }`; throws when the folder or the file cannot be made. `open` is a test seam.
 *
 * The rotation renames the file that is there: a second supervisor started on the same log file while a first one runs rotates a log the first one's children still write to,
 * and their output then continues in `<name>.1`. Nothing breaks (no line is lost); the desktop app's own single-instance lock keeps it from happening there.
 */
export function openLogFile(file, { open = openSync, ...rotation } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  let warning;
  try {
    rotateLogFile(file, rotation);
  } catch (error) {
    warning = `start: could not rotate ${file} (${error.message}); appending to it`;
  }
  return { fd: open(file, 'a', 0o600), warning };
}

/**
 * Where the supervisor's own lines go: the log file `fd` when there is one, else `stderr`. Never throws: a file that cannot be written, or a stream that is closed, loses
 * the line (a stream's failure arrives as its 'error' event, `guardOutputStreams`). `noteFailure(name, error)` says that stream `name` failed, once per call, where logging
 * still works: the file, else the other stream.
 */
export function createOutput({ fd, stdout = process.stdout, stderr = process.stderr } = {}) {
  const write = (text) => {
    try {
      if (fd === undefined) stderr.write(text);
      else writeSync(fd, text);
    } catch {
      // Nowhere left to say it.
    }
  };
  const noteFailure = (name, error) => {
    const text = `start: ${name} failed (${error.code ?? error.message}); what is written to it is dropped from now on\n`;
    if (fd !== undefined) write(text);
    else {
      try {
        (name === 'stderr' ? stdout : stderr).write(text);
      } catch {
        // Both are gone.
      }
    }
  };
  return { write, line: (line) => write(`${line}\n`), noteFailure };
}

/**
 * An 'error' on the supervisor's own output (a closed pipe: EPIPE, ERR_STREAM_DESTROYED, a reset) would be an uncaught exception that ends the process. It must not: on Windows
 * a supervisor that died there would release the helper's job and end the worker in the middle of its stop. Every error of each stream is swallowed, and `onFirstError(name, error)`
 * is told of the first of each.
 */
export function guardOutputStreams(streams, onFirstError) {
  const told = new Set();
  for (const [name, stream] of Object.entries(streams)) {
    stream.on('error', (error) => {
      if (told.has(name)) return;
      told.add(name);
      onFirstError(name, error);
    });
  }
}

/**
 * Registers the stop signals at once and holds a first stop that comes before the supervisor exists (the helper handshake can take
 * seconds, and a signal in that time would otherwise take Node's default and end the process at once). `attach(forward)` hands the
 * held stop back, or undefined, and from then on every signal goes straight to `forward(signal, code)`.
 */
export function bufferStopSignals(signals, on, codeOf) {
  let target;
  let early;
  for (const signal of signals) {
    on(signal, () => {
      if (target === undefined) early ??= { signal, code: codeOf(signal) };
      else target(signal, codeOf(signal));
    });
  }
  return {
    attach(forward) {
      target = forward;
      return early;
    },
  };
}

/**
 * Set to `stdin` by a parent that owns this supervisor (the desktop app, design 6.2): a stop reaches it as the line `stop` on its standard input
 * (a process cannot be signalled the same way on every platform, and a console event cannot reach a hidden child at all), and the end of that input
 * (the parent is gone, however it went) is a stop too. Without it nothing reads standard input: a container's is closed from the start.
 */
export const PARENT_LINK_ENV = 'AIM_PARENT_LINK';

/** Whether a parent owns this supervisor: `AIM_PARENT_LINK` is exactly `stdin`, on every platform. */
export const underParentLink = (env) => env[PARENT_LINK_ENV] === 'stdin';

/** What a stop from the parent is called among the stop signals (`bufferStopSignals`, the supervisor's log). */
export const PARENT_STOP = 'the parent\'s stop';

/** The exit code a stop by `signal` counts as (128 + its number); the parent's stop counts as SIGTERM's. */
export const stopCodeOf = (signal) => 128 + (constants.signals[signal] ?? constants.signals.SIGTERM);

/** Calls `onStop(reason)` once: when the line `stop` arrives on `input`, or when `input` ends or fails (the parent that holds its other end is gone). */
export function watchStopLines(input, onStop) {
  let buffer = '';
  let done = false;
  const fire = (reason) => {
    if (done) return;
    done = true;
    onStop(reason);
  };
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      if (buffer.slice(0, end).trim() === 'stop') fire('the line "stop" on stdin');
      buffer = buffer.slice(end + 1);
    }
  });
  input.on('end', () => fire('stdin closed: the parent is gone'));
  input.on('error', (error) => fire(`stdin failed (${error.message}): the parent is gone`));
}

/** The helper's line protocol: one JSON request per line out, one JSON reply with the same `id` back. Event lines and noise are skipped. */
function helperLink(child, setTimer, clearTimer) {
  let nextId = 1;
  let buffer = '';
  let failure;
  const pending = new Map();
  const failAll = (error) => {
    failure ??= error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  const onLine = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const waiting = pending.get(message?.id);
    if (waiting === undefined || message.event !== undefined) return;
    pending.delete(message.id);
    if (message.ok === true) waiting.resolve(message);
    else waiting.reject(new Error(`${message.code}: ${message.message}`));
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      onLine(buffer.slice(0, end).trim());
      buffer = buffer.slice(end + 1);
    }
  });
  child.stdin.on('error', (error) => failAll(error));
  child.on('error', (error) => failAll(error));
  child.on('exit', (code, signal) => failAll(new Error(`the helper exited (${code ?? signal})`)));
  // Settles once the helper is gone, whichever way.
  const gone = new Promise((resolve) => {
    child.on('exit', resolve);
    child.on('error', resolve);
  });
  return {
    request(cmd, args, ms) {
      if (failure !== undefined) return Promise.reject(failure);
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        const timer = setTimer(() => {
          pending.delete(id);
          reject(new Error(`no answer to ${cmd} in ${ms} ms`));
        }, ms);
        pending.set(id, {
          resolve: (value) => {
            clearTimer(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimer(timer);
            reject(error);
          },
        });
        child.stdin.write(`${JSON.stringify({ id, cmd, ...args })}\n`);
      });
    },
    close: () => child.stdin.end(),
    /** Closes the helper's stdin and waits up to `ms` for it to be gone. */
    async closeAndWait(ms) {
      child.stdin.end();
      let timer;
      const late = new Promise((resolve) => {
        timer = setTimer(resolve, ms);
      });
      await Promise.race([gone, late]);
      clearTimer(timer);
    },
  };
}

/**
 * The supervisor's job (design 5.4 "Hard ends"): starts the helper, asks it to put `pid` (the supervisor itself) in its kill-on-close
 * job, and returns `{ release() }` once that is done, so the children spawned after it are inside the job and a killed supervisor
 * takes them, and their tools, with it. The helper stays open for the supervisor's lifetime; `release()` is the orderly end: after
 * the children have stopped it sends `job.release` (which only clears the kill flag, so the supervisor survives the helper's exit) and
 * closes the helper. A helper that is missing from the build is the caller's business; one that fails here is one log line and
 * undefined: the supervisor goes on without the job. `spawnHelper`, `setTimer` and `clearTimer` are test seams.
 */
export async function startJobHelper({ file, pid, log, spawnHelper: spawnIt = spawnHelper, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let link;
  try {
    link = helperLink(spawnIt(file), setTimer, clearTimer);
    const hello = await link.request('hello', {}, 10_000);
    await link.request('job.adopt', { pid }, 10_000);
    const canRelease = Array.isArray(hello.commands) && hello.commands.includes('job.release');
    return {
      async release() {
        if (canRelease) {
          try {
            await link.request('job.release', {}, 5000);
          } catch (e) {
            log(`start: the Windows helper did not release the job (${e.message}): the supervisor will end with it`);
          }
        }
        // The helper is gone before the supervisor is: if the job were still armed, the kernel would end the supervisor right here.
        await link.closeAndWait(5000);
      },
    };
  } catch (e) {
    log(`start: The Windows helper could not be started (${e.message}): tools may be left running after a crash`);
    link?.close();
    return undefined;
  }
}

/** The path functions of a platform's own paths, so a config folder of the other platform is joined correctly in a test. */
const pathOf = (platform) => (platform === 'win32' ? win32 : posix);

/** The worker answered the stop request with something other than 202. */
class WorkerRefused extends Error {
  constructor(status) {
    super(`the worker answered ${status}`);
    this.status = status;
  }
}

/**
 * Asks the running worker to stop: reads the token from the config folder and posts `/shutdown` (token-protected, answers 202). Rejects
 * when the token cannot be read, the worker cannot be reached, or it answers anything but 202. The supervisor's Ctrl+C and
 * `node start.mjs stop` both use it. `readFile` and `fetchFn` are test seams.
 */
export async function requestWorkerStop({ platform, env, readFile: read = readFile, fetchFn = fetch }) {
  const tokenFile = pathOf(platform).join(defaultConfigDir(platform, env), 'worker.token');
  const token = (await read(tokenFile, 'utf8')).trim();
  const res = await fetchFn(`${workerUrlOf(env)}/shutdown`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status !== 202) throw new WorkerRefused(res.status);
}

/** How long `node start.mjs stop` waits for the lock to go: the worker's 30 s grace and its close, with room to spare. */
const STOP_WAIT_MS = 45_000;
const STOP_POLL_MS = 200;

/** The running worker's pid from the text of `aim.lock`; undefined when it is not a lock. */
export function lockPidOf(text) {
  try {
    const pid = JSON.parse(text)?.pid;
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** True for the error `fetch` throws when nothing listens at the address. */
const refused = (error) => error?.cause?.code === 'ECONNREFUSED' || error?.code === 'ECONNREFUSED';

/** The text of a file, or undefined when it is not there. */
async function textOrUndefined(read, file) {
  try {
    return await read(file, 'utf8');
  } catch (e) {
    if (e?.code === 'ENOENT') return undefined;
    throw e;
  }
}

/**
 * `node start.mjs stop` (design 5.6): finds the running AIM through `aim.lock` in the config folder, asks the worker to stop through
 * its route and waits up to 45 s for the lock to go (or its process to be gone). Prints "AIM stopped" and returns 0; returns 1 with
 * "AIM is not running" (no lock, a lock whose process is dead, a refused connection) or "AIM did not stop within 45 s". Everything
 * that touches the system is a seam: `readFile`, `fetchFn`, `isAlive(pid)`, `sleep(ms)`, `now()`, `out(line)` and `err(line)`.
 */
export async function stopCommand({ platform, env, readFile: read = readFile, fetchFn = fetch, isAlive, sleep = sleepMs, now = () => performance.now(), out, err }) {
  let lockFile;
  try {
    lockFile = pathOf(platform).join(defaultConfigDir(platform, env), 'aim.lock');
  } catch (e) {
    err(e.message);
    return 1;
  }
  const pid = lockPidOf((await textOrUndefined(read, lockFile)) ?? '');
  if (pid === undefined || !isAlive(pid)) {
    err('AIM is not running');
    return 1;
  }
  try {
    await requestWorkerStop({ platform, env, readFile: read, fetchFn });
  } catch (e) {
    err(stopFailure(e));
    return 1;
  }
  const deadline = now() + STOP_WAIT_MS;
  while (now() < deadline) {
    await sleep(STOP_POLL_MS); // NOSONAR S9382: a poll, each round depends on the last
    const held = lockPidOf((await textOrUndefined(read, lockFile)) ?? '');
    if (held === undefined || !isAlive(held)) {
      out('AIM stopped');
      return 0;
    }
  }
  err('AIM did not stop within 45 s');
  return 1;
}

/** The line for a stop request that failed. */
function stopFailure(error) {
  if (refused(error)) return 'AIM is not running';
  if (error instanceof WorkerRefused) return `The worker answered ${error.status} to the stop request`;
  if (error?.code === 'ENOENT') return `Could not read the worker token: ${error.message}`;
  return `Could not ask AIM to stop: ${error.message}`;
}

/**
 * The supervisor. `spawnChild(argv, role)` returns an emitter with `kill(signal)` and 'error'/'exit' events;
 * `now()` is a monotonic clock in ms; `setTimer`/`clearTimer` are setTimeout and clearTimeout; `log` writes
 * a line to stderr; `exit(code)` ends the process. Returns `{ start, forward }`. `spawnChild(argv, role)` is told which child
 * it starts ('worker' or 'web').
 *
 * `platform` ('linux' when not given) decides how a stop goes. Off win32 a forwarded signal goes to every child, as it always did.
 * On win32 a console program has no SIGTERM and a signal sent to a process ends it outright, so the worker is never signalled: a
 * stop (Ctrl+C, Ctrl+Break) calls `askWorkerToStop()` once, which posts the worker's `POST /shutdown`; the web server is left to
 * exit on the interrupt itself (the three share the console) and is ended once the worker has gone; the web's exit code does not
 * count against a stop. The worker ending with 0 by itself there is a stop too (the stop command asked it); any other code is a
 * crash. Only when the kill delay runs out is anything ended by force.
 *
 * `stopLog(line)` is told each step of a stop with the milliseconds since it began (the request to the worker and its answer, each child's end,
 * the kill delay running out, the exit code): the parent app and the start checks read them when a stop goes wrong. Only a supervisor under a parent
 * passes it (`underParentLink`); elsewhere it says nothing, as before.
 */
export function createSupervisor({
  spawnChild,
  now,
  setTimer,
  clearTimer,
  log,
  exit,
  killAfterMs,
  backoffMs,
  backoffMaxMs,
  stableMs,
  platform = 'linux',
  askWorkerToStop = () => Promise.resolve(),
  stopLog = () => undefined,
  hardExit = exit,
  stopBoundMs,
}) {
  const windows = platform === 'win32';
  const running = new Set();
  /** The restarts waiting out their delay. */
  const restarts = new Set();
  const exitCodes = [];
  // 128 + the number of each signal forwarded: the Next server exits with it after its own cleanup
  // (143 for SIGTERM), so after that signal it is a clean stop like 0.
  const forwardedCodes = new Set();
  let killTimer;
  /** The supervisor's own bound once a stop has begun (`stopBoundMs`, under a parent link only). */
  let boundTimer;
  /** A stop is under way (a forwarded signal, or the worker ending): nothing is restarted any more. */
  let stopping = false;
  /** How the worker ended (a number, or null for a signal); win32 reads its stop result from it. */
  let workerCode;
  /** When the stop began (`now()`), for `stopLog`. */
  let stopBegan;

  const stoppedCleanly = (code) => code === 0 || forwardedCodes.has(code);
  const sinceStop = () => Math.round(now() - stopBegan);

  function clearRestarts() {
    for (const timer of restarts) clearTimer(timer);
    restarts.clear();
  }

  /** The first stop arms the SIGKILL escalation. */
  function armKill() {
    killTimer ??= setTimer(() => {
      stopLog(`start: stop: the kill delay (${killAfterMs} ms) ran out: ending ${running.size} child(ren) by force`);
      for (const child of running) child.kill('SIGKILL');
    }, killAfterMs);
    // The absolute bound: whatever the stop does (a forced end that fails, a child whose exit never arrives), the supervisor itself is gone within it. `hardExit` leaves the
    // helper's job armed, so what is left is ended with the supervisor; `exit` would let the job go first.
    if (stopBoundMs !== undefined) {
      boundTimer ??= setTimer(() => {
        stopLog(`start: stop: the supervisor's own bound (${stopBoundMs} ms) ran out with ${running.size} child(ren) still running: ending now, exit 1`);
        hardExit(1);
      }, stopBoundMs);
    }
  }

  /** Sends `signal` to every child still running (the parent's stop is SIGTERM to them); the first call arms the SIGKILL escalation. */
  function stopAll(signal) {
    stopping = true;
    stopBegan ??= now();
    clearRestarts();
    for (const child of running) child.kill(signal === PARENT_STOP ? 'SIGTERM' : signal);
    armKill();
  }

  /** win32: the worker is asked to stop through its route, once; the kill delay is the only force. */
  function stopWindows(signal) {
    if (stopping) return;
    stopping = true;
    stopBegan = now();
    clearRestarts();
    armKill();
    stopLog(`start: stop: ${signal} received; asking the worker to stop (POST /shutdown)`);
    askWorkerToStop().then(
      () => stopLog(`start: stop: the worker took the stop request (${sinceStop()} ms)`),
      (err) => log(`start: could not ask the worker to stop (${err.message}); waiting for it`),
    );
  }

  /** 0 when a forwarded signal stopped every child cleanly; else the first failing exit code, or 1. On win32 only the worker's code counts. */
  function finish() {
    clearTimer(killTimer);
    clearTimer(boundTimer);
    clearRestarts();
    if (windows) {
      const code = workerCode === 0 ? 0 : (workerCode ?? 1);
      if (stopBegan !== undefined) stopLog(`start: stop: every child has ended (${sinceStop()} ms); letting the helper's job go, exit ${code}`);
      exit(code);
      return;
    }
    if (forwardedCodes.size > 0 && exitCodes.every((code) => stoppedCleanly(code))) exit(0);
    else exit(exitCodes.find((code) => code !== null && !stoppedCleanly(code)) ?? 1);
  }

  /**
   * Starts `argv`. `onDeath(code, how, ranMs)` is called once when it ends on its own while nothing is
   * stopping the pair; an end during a stop is only recorded, and the last one finishes the supervisor.
   */
  function launch(argv, onDeath, role) {
    const startedAt = now();
    const child = spawnChild(argv, role);
    running.add(child);
    let ended = false;
    const onEnd = (code, how) => {
      if (ended) return;
      ended = true;
      running.delete(child);
      if (role === 'worker') workerCode = code;
      if (!stopping) {
        onDeath(code, how, now() - startedAt);
        return;
      }
      exitCodes.push(code);
      stopLog(`start: stop: the ${role} ${how} (${sinceStop()} ms)`);
      // win32: the worker is down, so the web is ended now (a web that exited on the interrupt is already gone).
      if (windows && role === 'worker') for (const other of running) other.kill('SIGTERM');
      if (running.size === 0) finish();
    };
    child.on('error', (err) => onEnd(1, `could not start (${err.message})`));
    child.on('exit', (code, signal) => onEnd(code, code === null ? `was killed by ${signal}` : `exited with ${code}`));
  }

  /** The worker ended on its own: the container ends with it. */
  function startWorker(argv) {
    launch(argv, (code, how) => {
      exitCodes.push(code);
      if (running.size === 0) {
        finish();
        return;
      }
      log(`start: ${argv.join(' ')} ${how}; stopping the rest`);
      stopAll('SIGTERM');
    }, 'worker');
  }

  /** A web that ends on its own comes back after `delayMs`; the next delay doubles up to the ceiling. */
  function startWeb(argv, delayMs = backoffMs) {
    launch(argv, (_code, how, ranMs) => {
      const wait = ranMs >= stableMs ? backoffMs : delayMs;
      log(`start: ${argv.join(' ')} ${how}; restarting in ${wait} ms`);
      const timer = setTimer(() => {
        restarts.delete(timer);
        startWeb(argv, Math.min(wait * 2, backoffMaxMs));
      }, wait);
      restarts.add(timer);
    }, 'web');
  }

  return {
    start(workerCmd, webCmds) {
      startWorker(workerCmd);
      for (const argv of webCmds) startWeb(argv);
    },
    /** A SIGTERM or SIGINT came in; `code` is 128 + its number. */
    forward(signal, code) {
      forwardedCodes.add(code);
      if (windows) stopWindows(signal);
      else stopAll(signal);
    },
  };
}

/**
 * The processes the supervisor starts; `bin` names the folder of start.mjs. The web is started as `web-entry.mjs`, beside this file, on every platform: it ends
 * when the parent-death pipe does and otherwise only loads Next's `web/apps/web/server.js`.
 */
export function defaultCommands(bin, execPath = process.execPath) {
  return [
    [execPath, join(bin, 'worker', 'dist', 'main.mjs')],
    [execPath, join(bin, 'web-entry.mjs')],
  ];
}

/**
 * The supervisor's output: the log file when `AIM_LOG_FILE` names one (opened for appending, rotated first when it is large; a file that cannot be opened is one line on
 * stderr and the output stays inherited), and the guard that keeps a closed output pipe from ending the process. Returns `{ output, logFd }`.
 */
function openOutput(env) {
  let logFd;
  let note;
  const file = env[LOG_FILE_ENV];
  if (file !== undefined && file !== '') {
    try {
      const opened = openLogFile(resolvePath(file));
      logFd = opened.fd;
      note = opened.warning;
    } catch (error) {
      note = `start: could not open the log file ${file} (${error.message}); logging to the console instead`;
    }
  }
  const output = createOutput({ fd: logFd });
  guardOutputStreams({ stdout: process.stdout, stderr: process.stderr }, (name, error) => output.noteFailure(name, error));
  if (note !== undefined) output.line(note);
  return { output, logFd };
}

/** `node start.mjs`: starts the worker and the web and supervises them. */
async function supervise() {
  const platform = process.platform;
  const { output, logFd } = openOutput(process.env);
  const log = output.line;
  // Relative to this file's directory: /app in the image.
  const cmds = process.env.AIM_START_CMDS ? JSON.parse(process.env.AIM_START_CMDS) : defaultCommands(import.meta.dirname);
  const [workerCmd, ...webCmds] = cmds;

  // The web only logs this on its first request (R47); the container log should show it at start.
  if (process.env.AIM_AUTH === 'off' || process.env.AIM_USERNAME === '') {
    log('Login is disabled (AIM_AUTH=off or an empty AIM_USERNAME): every request runs as an anonymous user');
  }

  // On Windows the supervisor joins the helper's kill-on-close job before it starts anything, so a killed supervisor takes the worker,
  // the web server and their tools with it. A build without the helper still starts, with one line. Elsewhere the children watch the pipe
  // they get as standard input (`parentWatchOf`) and end with it.
  // The stop signals are taken first: a Ctrl+C while the helper is still being started must not end the process by Node's default.
  // Under a parent (`underParentLink`) a stop also comes as a line on stdin, and the supervisor says each step of it.
  const link = underParentLink(process.env);
  const watch = parentWatchOf(platform);
  const stopSignals = platform === 'win32' ? ['SIGTERM', 'SIGINT', 'SIGBREAK', 'SIGHUP'] : ['SIGTERM', 'SIGINT'];
  const listen = (signal, fn) => {
    if (signal !== PARENT_STOP) process.on(signal, fn);
    else
      watchStopLines(process.stdin, (reason) => {
        log(`start: stop: ${reason}`);
        fn();
      });
  };
  const stops = bufferStopSignals(link ? [...stopSignals, PARENT_STOP] : stopSignals, listen, stopCodeOf);
  const helper = supervisorHelperPath({ platform, env: process.env, dir: import.meta.dirname });
  if (platform === 'win32' && helper === undefined) {
    log('start: the Windows helper is missing (AIM_HELPER_PATH, or helper/aim-helper.exe beside start.mjs): tools may be left running after a crash');
  }
  const forwardHelperOutput = (file) => spawnHelper(file, [], output.write, (error) => log(`start: the helper's error output could not be forwarded (${error.code ?? error.message}); it is dropped from now on`));
  const job = helper === undefined ? undefined : await startJobHelper({ file: helper.file, pid: process.pid, log, spawnHelper: forwardHelperOutput });
  const helperEnvPath = job !== undefined && !helper.fromEnv ? helper.file : undefined;

  const ms = (name, fallback) => envMs(process.env, name, fallback, log);
  const backoffMs = ms('AIM_START_WEB_BACKOFF_MS', 1000);
  const supervisor = createSupervisor({
    spawnChild: ([command, ...args], role) => {
      const env = childEnv({ role, env: process.env, helperPath: helperEnvPath, watch });
      const child = spawn(command, args, childSpawnOptions({ cwd: import.meta.dirname, link, watch, logFd, env }));
      // The pipe the supervisor holds as the child's standard input is never written to: it only ends when the supervisor does.
      child.stdin?.on('error', () => undefined);
      // The supervisor's stop and kill go through the platform's tree killer; the rest of the child is what spawn returned.
      const signalChild = child.kill.bind(child);
      // The tree killer is also told whether the child has ended: the pid of one that has is free for another process (win32 leaves it alone).
      const ending = {
        pid: child.pid,
        get exitCode() {
          return child.exitCode;
        },
        get signalCode() {
          return child.signalCode;
        },
        kill: signalChild,
      };
      // Under a parent on Windows a child is ended through its handle first (`endByHandleFirst`: no new process while the machine shuts down). Elsewhere the signal goes to the child itself.
      child.kill = link && platform === 'win32'
        ? (signal) => endByHandleFirst(ending, signal, { platform, waitExit: (bound) => exitedWithin(child, bound), log })
        : (signal) => endChild(ending, signal, platform);
      return child;
    },
    now: () => performance.now(),
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    log,
    // The job is let go only now, with both children stopped, so the helper's exit cannot end this process.
    exit: (code) =>
      (job?.release() ?? Promise.resolve()).finally(() => {
        // Said only when the job was let go, or under a parent that reads the log: the line shows that the supervisor ended by itself (a killed one cannot say it).
        if (job !== undefined || link) log(`start: stopped, exit ${code}`);
        process.exit(code);
      }),
    killAfterMs: ms('AIM_START_KILL_AFTER_MS', 38_000),
    hardExit: (code) => process.exit(code),
    stopBoundMs: link ? ms('AIM_START_KILL_AFTER_MS', 38_000) + STOP_BOUND_MARGIN_MS : undefined,
    backoffMs,
    backoffMaxMs: Math.max(backoffMs, ms('AIM_START_WEB_BACKOFF_MAX_MS', 30_000)),
    stableMs: ms('AIM_START_WEB_STABLE_MS', 60_000),
    platform,
    askWorkerToStop: () => requestWorkerStop({ platform, env: process.env }),
    stopLog: link ? log : undefined,
  });
  // A stop that came during the handshake: nothing has been started, so there is nothing to stop. The job is let go and AIM ends.
  const early = stops.attach((signal, code) => supervisor.forward(signal, code));
  if (early !== undefined) {
    log(`start: ${early.signal} received before anything was started; stopping`);
    await job?.release();
    process.exit(0);
  }
  supervisor.start(workerCmd, webCmds);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    await supervise();
  } else if (args.length === 1 && args[0] === 'stop') {
    const processIsAlive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return e.code === 'EPERM';
      }
    };
    const code = await stopCommand({
      platform: process.platform,
      env: process.env,
      isAlive: processIsAlive,
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    });
    process.exit(code);
  } else {
    console.error('Usage: node start.mjs [stop]');
    process.exit(2);
  }
}
