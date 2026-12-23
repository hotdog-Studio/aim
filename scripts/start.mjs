#!/usr/bin/env node
// The container's supervisor (spec: tini runs it as `node start.mjs` in /app). Starts the worker
// and the Next server side by side and forwards SIGTERM/SIGINT to both.
//
// The first command is the worker, every later one is a web process. A web that dies on its own is
// started again with a back-off (1 s, doubling to 30 s; the delay starts over once a web has stayed
// up for a minute) and the worker is not touched, so a running import survives a web crash.
// The worker dying ends the container: the supervisor stops the web (SIGTERM, then SIGKILL
// after 38 s: past the 5 s a crashing worker's jobs get, the 5 s its notifications get after a forced fail and
// its close) and exits with the worker's code, or 1, so Docker's restart policy brings the pair
// back. After a forwarded signal it exits 0 when both stopped cleanly.
//
// On Windows there is no SIGTERM and a signal sent to a process ends it outright, so a stop (Ctrl+C, Ctrl+Break) asks
// the worker through its token-protected `POST /shutdown` instead and waits for it; the web server exits on the interrupt by itself
// (it shares the console) and is ended once the worker is down. `node start.mjs stop`, from another console, does the same for a
// running AIM found through `aim.lock` in the config folder and waits for it to be gone: 45 s, counted from the last time a job was seen running. The supervisor puts itself in the
// Windows helper's kill-on-close job first, so a killed supervisor leaves nothing running. The children run with this
// Node (`process.execPath`); the web server listens on 127.0.0.1 unless HOSTNAME says otherwise (the image sets 0.0.0.0).
// A parent that owns this process (the desktop app) sets `AIM_PARENT_LINK=stdin`: the supervisor then reads its standard input, and the line
// "stop", or the end of the input (the parent is gone), is a stop in order, counted as SIGTERM's (`underParentLink`). Without the variable nothing reads
// standard input (a container's is closed from the start). Off Windows every child also gets a pipe as its standard input and `AIM_PARENT_WATCH=1`: the
// worker and `web-entry.mjs` (which starts the web) end when that pipe ends, which is when this supervisor dies, however it dies. On Windows the job does
// that. A stop waits for the file in flight with no time limit: the worker tells this supervisor over a channel it opens to it (Node's `ipc`, the worker's alone) that it is
// finishing it, once a second, and the kill delay (`AIM_START_KILL_AFTER_MS`) and the bound under the link count from its LAST report; a worker that says nothing is ended as before. The
// parent's line "stop now" is Quit now: the worker ends the wait, the job is interrupted, and the bounds count from then. `AIM_LOG_FILE=<path>` sends this supervisor's lines and both children's output to that file (rotated at the start when it is over 5 MiB).
//
//   node start.mjs                                        # in the image
//   node start.mjs stop                                   # stops a running AIM, from another console
//   AIM_START_CMDS='[["node","a.mjs"],["node","b.mjs"]]' node scripts/start.mjs
//
// AIM_START_CMDS (the commands), AIM_START_DOOR_CMD (the door's command, below; honoured only with AIM_START_CMDS set), AIM_START_KILL_AFTER_MS (the SIGKILL delay), AIM_START_ASK_WAIT_MS (how long a stop on Windows asks a worker that is not up yet) and
// AIM_START_WEB_BACKOFF_MS / AIM_START_WEB_BACKOFF_MAX_MS / AIM_START_WEB_STABLE_MS (the web restart
// delay, its ceiling and the up-time that resets it) exist for the supervisor's own tests
// (scripts/start.test.mjs); the image sets none of them.
//
// The door. Under the parent link the supervisor reads two more lines from its standard input, exactly `lan on` and `lan off`. `lan on` starts
// `lan-door.mjs` (beside this file) as a child of its own: a small process that listens on the machine's private network addresses and passes every request to the
// web, which itself stays on 127.0.0.1. It is refused when the login is off (the web's own test, `loginOffOf`) or when the web's `HOSTNAME` is not exactly 127.0.0.1.
// `lan off` ends it, and a stop ends it first. The supervisor tells its parent what the door is doing as lines on its OWN standard output, each exactly `@aim ` and one JSON
// object (`statusLine`), and writes nothing else there under the link. A web that ends ends AIM under the parent link: the first act is the status line `@aim {"type":"web","state":"ended"}`, then everything is stopped in order and the exit code is `WEB_ENDED_EXIT`: in the gap of a restart another
// program could take 127.0.0.1 on the web's port, and the window's secret and the door's requests would go to it. Without the link the web is started again as before.
//
// The logic is `createSupervisor`, which takes its process, clock and timer functions as arguments:
// scripts/start-supervisor.test.mjs drives it with fake children and a fake monotonic clock. The
// wiring to the real ones runs only when this file is the entry point (`import.meta.main`), and it
// has to stay in this one file because the image copies start.mjs (and web-entry.mjs beside it) alone.
import { Buffer } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { constants, homedir as systemHome } from 'node:os';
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

/** The desktop shell's secret for its own window: the web reads it; no other process of AIM may hold it (`childEnv`). */
export const DESKTOP_SECRET_ENV = 'AIM_DESKTOP_SECRET';

/** The file the supervisor and its children write their output to, when it is set (`openLogFile`). */
export const LOG_FILE_ENV = 'AIM_LOG_FILE';

/** The variable that gives the door the web's port (scripts/lan-door.mjs has the same name; a script test pins the two). */
export const DOOR_PORT_ENV = 'AIM_DOOR_PORT';

/**
 * What the supervisor exits with when the web ended under the parent link (`createSupervisor`): everything is stopped in order first. No other path of this file
 * exits with it (0 is a stop, 1 a crash, 2 a wrong command line, 3 the worker's "already running", 128 and more a signal); the desktop app reads it as "the web ended".
 */
export const WEB_ENDED_EXIT = 70;

/**
 * A positive whole number of milliseconds from `env[name]`: a larger one is cut to MAX_TIMER_MS, and anything
 * else that is set (not missing, not empty) gives the fallback. Each of those two calls `warn(message)`.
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
 * for ever; a gate once counted the system's MoNotificationUx.exe as AIM's that way). A time that cannot be read decides nothing.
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
 * The scripts' tree killer: the contract of `endTree` in apps/worker/src/sys.ts, which these plain .mjs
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
 * (the worker's own handler then waits for the file in flight, with no time limit). A child that has already exited is left alone on win32: its pid is free and may be a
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
 * The `kill` of a supervised child: under the parent link on Windows `endByHandleFirst`, else `endChild`. The tree killer's own sentences ("could not list the processes", "left running, because the creation time ... could not
 * be read", taskkill's failure) go to `log`, the supervisor's log: the desktop shell starts the supervisor with its standard error ignored (`console.error`, the killer's default, would write nowhere), and a run with
 * AIM_LOG_FILE keeps them with the rest. `end` is the tree killer (a test seam).
 */
export function childKill({ ending, platform, link, waitExit, log, end = endTree }) {
  const endWithLog = (child, signal, onPlatform) => endChild(child, signal, onPlatform, end, { warn: log });
  return link && platform === 'win32'
    ? (signal) => endByHandleFirst(ending, signal, { platform, waitExit, end: endWithLog, log })
    : (signal) => endChild(ending, signal, platform, end, { warn: log });
}

/**
 * The stdio of a supervised child. Standard input: with `watch` (off Windows, `parentWatch`) a pipe the supervisor never writes to, so the child sees it end
 * when the supervisor dies; else under the parent link nothing (`ignore`: the supervisor's own stdin is the parent's pipe, which only the supervisor may
 * read: a child that inherited it could read the `stop` line); else inherited, as always. Output and error: the log file `logFd` when there is one, else inherited; under the
 * parent link without a log file both go to the supervisor's standard ERROR (descriptor 2): its standard output carries the status lines (`statusLine`) and nothing else.
 * The door (`door`) always has a pipe for its standard input, Windows too (it ends itself when that pipe ends), and its standard output is a pipe the supervisor reads: its report.
 * With `ipc` (the worker's, and only the worker's) a fourth entry opens Node's own channel between the two processes: the worker tells the supervisor, while a stop waits for the file
 * in flight, that it is alive and what it is finishing. It carries nothing else, and nothing the worker starts inherits it (Node removes its variable from the worker's environment).
 */
export function childStdio({ link = false, watch = false, logFd, door = false, ipc = false } = {}) {
  let input = 'inherit';
  if (watch || door) input = 'pipe';
  else if (link) input = 'ignore';
  let output = logFd ?? 'inherit';
  if (logFd === undefined && link) output = 2;
  return [input, door ? 'pipe' : output, output, ...(ipc ? ['ipc'] : [])];
}

/**
 * The options of a supervised child's `spawn` (`role`: the door's, and only the door's, standard output is a pipe, see `childStdio`; all three roles the supervisor starts, the worker, the web and the door, come through here). `windowsHide` is always on: it gives a child that has no stdio of its own to inherit no console window (libuv's
 * CREATE_NO_WINDOW), which is what a supervisor with no console of its own (a detached one, started by the desktop app) needs, or each child would show a console window at
 * every start; a console run (stdio inherited) is not changed by it.
 */
export function childSpawnOptions({ cwd, link = false, watch = false, logFd, role, env }) {
  return { cwd, stdio: childStdio({ link, watch, logFd, door: role === 'door', ipc: role === 'worker' }), env, windowsHide: true };
}

/**
 * How long after the kill delay a supervisor under a parent may still be alive once a stop has begun: the margin of its own bound (`stopBoundMs` of `createSupervisor`).
 * The bound is `killAfterMs` (38 s by default) plus this: 43 s. It stands before the 90 s that `AIM.exe --quit` waits for the running app (apps/desktop/src/quit-request.ts
 * `QUIT_WAIT_MS`), so a supervisor that cannot end its children is gone before the installer gives up; the shell waits for the supervisor's exit this long and a margin of 7 s (50 s)
 * and then ends it by its handle (apps/desktop/src/server.ts `stop`: `SUPERVISOR_STOP_BOUND_MS` is pinned to this number by `server.test.ts`). The bound counts from the FIRST stop (`beginStop`), and the kill delay from when the worker and the web are signalled, which
 * is up to `DOOR_END_BOUND_MS` (3 s) later when a door has to be waited for: between the kill delay running out and the bound there are at least this margin less `DOOR_END_BOUND_MS`, 2 s.
 */
export const STOP_BOUND_MARGIN_MS = 5000;

/** The platform's parent-death watch: the children get a pipe and `AIM_PARENT_WATCH=1` everywhere but Windows, where the job ends them. */
export const parentWatchOf = (platform) => platform !== 'win32';

/**
 * The config folder when nothing else says: `AIM_CONFIG_DIR`, else Linux `/config`, Windows `<ProgramData>\AIM` (`C:\ProgramData`
 * when the variable is missing); macOS has none and throws. In the desktop app (`AIM_DESKTOP=1`, and nothing else) the per-user folder:
 * on Windows `<LOCALAPPDATA>\AIM\config` (`<USERPROFILE>\AppData\Local` when that is missing; with no profile to build from it throws as macOS does); on Linux
 * `<data>/config`, the data folder being `<XDG_DATA_HOME>/AIM` when that is an absolute path, else `<home>/.local/share/AIM`, the home being `HOME` when that
 * is an absolute path, else `homedir()` (the system's home for this user; default `os.homedir()`). This file is
 * copied alone into the image and the build folder and cannot import packages/core/src/platform.ts, so it holds its own copy;
 * scripts/start-stop.test.mjs pins the two to the same answers.
 */
export function defaultConfigDir(platform, env, homedir = systemHome) {
  if (env.AIM_CONFIG_DIR !== undefined) return env.AIM_CONFIG_DIR;
  if (platform === 'darwin') throw new Error('Set AIM_CONFIG_DIR: AIM has no default folders on this system');
  if (env.AIM_DESKTOP === '1') return platform === 'win32' ? windowsDesktopConfigDir(env) : linuxDesktopConfigDir(env, homedir);
  if (platform !== 'win32') return '/config';
  return win32.join(env.ProgramData || String.raw`C:\ProgramData`, 'AIM');
}

/** The per-user config folder of the Windows desktop app (the twin of `windowsDesktopConfigDir` in packages/core/src/platform.ts); a missing profile throws. */
function windowsDesktopConfigDir(env) {
  const local = env.LOCALAPPDATA || (env.USERPROFILE ? win32.join(env.USERPROFILE, 'AppData', 'Local') : undefined);
  if (local === undefined) throw new Error('Set AIM_CONFIG_DIR: AIM has no default folders on this system');
  return win32.join(local, 'AIM', 'config');
}

/** The per-user config folder of the Linux desktop app (the twin of the Linux branch of `defaultConfigDirOf` in packages/core/src/platform.ts). */
function linuxDesktopConfigDir(env, homedir) {
  const xdg = env.XDG_DATA_HOME;
  if (xdg && posix.isAbsolute(xdg)) return posix.join(xdg, 'AIM', 'config');
  const home = env.HOME && posix.isAbsolute(env.HOME) ? env.HOME : homedir();
  return posix.join(home, '.local', 'share', 'AIM', 'config');
}

/** Where the worker is reached: `AIM_WORKER_URL`, the setting the web uses too, without trailing slashes; else the loopback default. */
export function workerUrlOf(env) {
  const url = env.AIM_WORKER_URL === undefined || env.AIM_WORKER_URL === '' ? 'http://127.0.0.1:8001' : env.AIM_WORKER_URL;
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

/** The names of the environment the door is given besides its two own variables, compared without regard to case (Windows reads them so): what a Node program needs to start. */
export const DOOR_ENV_NAMES = Object.freeze(['PATH', 'SystemRoot', 'windir', 'TEMP', 'TMP']);

/**
 * The door's environment, built from an allow-list: `DOOR_ENV_NAMES` from the supervisor's own, the web's port (`AIM_DOOR_PORT`, when given) and `AIM_PARENT_WATCH=1` on every
 * platform (the door, unlike the worker, can safely read its standard input: it ends itself when that pipe ends). It faces the network and has no use for the rest, which holds
 * passwords (`AIM_PASSWORD`, `RCLONE_CONFIG_PASS`), the desktop secret and the paths of the config.
 */
function doorEnv(env, doorPort) {
  const allowed = new Set(DOOR_ENV_NAMES.map((name) => name.toLowerCase()));
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (allowed.has(name.toLowerCase())) out[name] = value;
  }
  if (doorPort !== undefined) out[DOOR_PORT_ENV] = String(doorPort);
  out[PARENT_WATCH_ENV] = '1';
  return out;
}

/** The form of a release's version (MAJOR.MINOR.PATCH), as scripts/ci-desktop.mjs requires it; written out here because this file is copied alone into a built folder and imports nothing of the repository. */
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

/**
 * What the `VERSION` file beside this supervisor says (`build:app` writes it: the version the folder was built as): `{ version }` when its first line is a release version,
 * `{}` when there is no such file (the container image, a checkout in development), and `{ problem }`, one line for the log, when the file is there and cannot be read or does
 * not hold a version. `read` is the test seam.
 */
export function folderVersionOf({ dir, read = (file) => readFileSync(file, 'utf8') }) {
  let text;
  try {
    text = read(join(dir, 'VERSION'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    return { problem: `start: the VERSION file beside start.mjs could not be read (${error.code ?? 'no code'}); APP_VERSION stays as the environment has it` };
  }
  const first = text.split('\n', 1)[0].trim();
  if (RELEASE_VERSION.test(first)) return { version: first };
  return { problem: 'start: the VERSION file beside start.mjs does not hold a version (MAJOR.MINOR.PATCH on its first line); APP_VERSION stays as the environment has it' };
}

/** `APP_VERSION` of a child's environment `out` (changed in place) becomes the folder's `version`, over every spelling the inherited one had; with no version `out` is left as it is. */
function setFolderVersion(out, version) {
  if (version === undefined) return;
  // Windows reads variable names without regard to case: an inherited `app_version` must not stand beside the folder's.
  for (const name of Object.keys(out)) if (name.toUpperCase() === 'APP_VERSION') delete out[name];
  out.APP_VERSION = version;
}

/** The version of the folder this supervisor runs from (`folderVersionOf`), or undefined; the one line it has to say about the file goes to `log`. */
function readFolderVersion(dir, log) {
  const folder = folderVersionOf({ dir });
  if (folder.problem !== undefined) log(folder.problem);
  return folder.version;
}

/**
 * The environment of a child. The web server listens on `HOSTNAME` and `PORT`: when none is set (an empty one is left as it is) it gets
 * 127.0.0.1 and 8000, so a native run is reachable from this machine only and at the image's own address (Next's default would be
 * 3000). The image sets 0.0.0.0 and 8000 itself and keeps them. `helperPath`, when the supervisor found the helper
 * beside itself, goes to both children as `AIM_HELPER_PATH`, so the worker does not guess it from its own folder. `AIM_DESKTOP_SECRET` (the desktop window's sign-in) stays in the web's
 * environment only: the worker starts user scripts, plugins and every tool with its environment, and any of them could otherwise act as the signed-in window. `watch` sets
 * `AIM_PARENT_WATCH=1` (the child ends when its standard input does); without it the variable is removed, so a child whose stdin is not the
 * supervisor's pipe (Windows: the console or nothing) never takes its end as a stop. `appVersion`, the version of the folder this supervisor runs from (`folderVersionOf`), is
 * set as `APP_VERSION` for the worker and the web whatever the supervisor's own environment holds; without it the environment's value, if any, passes.
 */
export function childEnv({ role, env, helperPath, watch = false, doorPort, appVersion }) {
  if (role === 'door') return doorEnv(env, doorPort);
  const out = { ...env };
  setFolderVersion(out, appVersion);
  if (role === 'web' && out.HOSTNAME === undefined) out.HOSTNAME = '127.0.0.1';
  if (role === 'web' && out.PORT === undefined) out.PORT = '8000';
  if (helperPath !== undefined) out.AIM_HELPER_PATH = helperPath;
  if (role !== 'web') delete out[DESKTOP_SECRET_ENV];
  // The door's one input is the web's port; nobody else gets it, and what the supervisor's own environment holds under that name is never passed on.
  delete out[DOOR_PORT_ENV];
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
 * Set to `stdin` by a parent that owns this supervisor (the desktop app): a stop reaches it as the line `stop` on its standard input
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

/**
 * How long the file in flight gets when the parent is gone (its pipe ended or failed): there is no window and nobody to press Quit now, so after this the supervisor does what `stop now` does.
 * The stop is then over within the supervisor's bound from the end of the pipe (38 s kill delay + 5 s margin = 43 s), inside the 60 s the app's next start waits for the previous run
 * (apps/desktop/src/previous-run.ts, `PREVIOUS_RUN_WAIT_MS`). 30 s of waiting for the file and at most 13 s to end the rest: 30 < 38 < 43 < 60.
 */
export const PARENT_GONE_QUIT_MS = 30_000;

/** The longest line the parent may send, in bytes, the newline not counted: a longer one is dropped without being buffered (`createLineSplitter`). */
export const PARENT_LINE_MAX_BYTES = 256;

/**
 * Cuts a stream of text into lines of at most `maxBytes` bytes, holding at most that much of a line that has not ended. `feed(text)` returns `{ lines, dropped }`: the whole
 * lines that came to an end in `text` (without their newline), and how many lines were too long and were thrown away. A line that is too long is dropped as soon as it is
 * known to be (its end is skipped when it comes), so a parent that never sends a newline cannot make the buffer grow.
 */
export function createLineSplitter(maxBytes) {
  let buffer = '';
  let dropping = false;
  /** Holds the start of a line that has not ended, or drops it when it is already too long; true when it was dropped now. */
  const hold = (rest) => {
    if (dropping) return false;
    if (Buffer.byteLength(buffer) + Buffer.byteLength(rest) > maxBytes) {
      buffer = '';
      dropping = true;
      return true;
    }
    buffer += rest;
    return false;
  };
  return {
    feed(text) {
      const lines = [];
      let dropped = 0;
      let rest = text;
      for (;;) {
        const end = rest.indexOf('\n');
        if (end === -1) {
          if (hold(rest)) dropped += 1;
          return { lines, dropped };
        }
        const piece = rest.slice(0, end);
        rest = rest.slice(end + 1);
        if (dropping) {
          dropping = false;
          continue;
        }
        const line = buffer + piece;
        buffer = '';
        if (Buffer.byteLength(line) > maxBytes) dropped += 1;
        else lines.push(line);
      }
    },
  };
}

/**
 * Reads the parent's lines from `input`: `onStop(reason)` once, when the line `stop` arrives, or when `input` ends or fails (the parent that holds its other end is gone);
 * `onLine(text)` for every other line, trimmed and not empty, until the stop (a line during a stop is ignored); `onDropped()` for a line longer than `maxBytes`, which is
 * dropped whole and never acts, whatever it said. The line `stop now` is Quit now: `onQuitNow()` each time it comes, before or after the line `stop`, and it is a stop (`onStop`) if none
 * came before.
 *
 * When `input` ends or fails nobody is left to press Quit now (the app was killed or crashed): `onGone()` is called once, after the stop (a `stop` line that came before is a stop already), and
 * `onGoneBound()` once `goneMs` later (`setTimer`: the timer never keeps the process alive), the moment the stop goes from waiting for the file to quitting now. Both are for a caller that gives
 * them; without `goneMs` the end of the input is a stop and nothing more.
 */
export function watchParentLines(input, { onStop, onLine = () => undefined, onQuitNow = () => undefined, onDropped = () => undefined, maxBytes = PARENT_LINE_MAX_BYTES, goneMs, onGone = () => undefined, onGoneBound = () => undefined, setTimer = setTimeout }) {
  const splitter = createLineSplitter(maxBytes);
  let done = false;
  let gone = false;
  const parentGone = (reason) => {
    fire(reason);
    if (gone) return;
    gone = true;
    onGone();
    if (goneMs === undefined) return;
    setTimer(onGoneBound, goneMs)?.unref?.();
  };
  const fire = (reason) => {
    if (done) return;
    done = true;
    onStop(reason);
  };
  const tellDropped = () => {
    onDropped();
    return !done;
  };
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    const { lines, dropped } = splitter.feed(chunk);
    // Each dropped line is told to the parent's handler, which may be a stop: the loop goes on only while `more` says no stop has come (`more` is set where the loop can see it).
    let more = !done;
    for (let n = 0; n < dropped && more; n += 1) more = tellDropped();
    for (const line of lines) {
      const text = line.trim();
      if (text === 'stop') fire('the line "stop" on stdin');
      else if (text === 'stop now') {
        fire('the line "stop now" on stdin');
        onQuitNow();
      } else if (!done && text !== '') onLine(text);
    }
  });
  input.on('end', () => parentGone('stdin closed: the parent is gone'));
  input.on('error', (error) => parentGone(`stdin failed (${error.message}): the parent is gone`));
}

/** The rule by which the web decides that its login is off (apps/web/src/server/env.ts, `authDisabled`; a script test holds the two texts together). */
export const loginOffOf = (env) => env.AIM_AUTH === 'off' || env.AIM_USERNAME === '';

/** The address the web listens on, as `childEnv` gives it: 127.0.0.1 unless `HOSTNAME` says otherwise (an empty one is kept, and Next then listens on every address). */
export const webHostnameOf = (env) => (env.HOSTNAME === undefined ? '127.0.0.1' : env.HOSTNAME);

/** The port the web listens on, as `childEnv` and Next give it: 8000 when `PORT` is not set, else what Next reads (`parseInt(PORT, 10) || 3000`). */
export const webPortOf = (env) => (env.PORT === undefined ? 8000 : Number.parseInt(env.PORT, 10) || 3000);

/** Why `lan on` is refused, or undefined when it is not: `login-off`, `not-loopback` (the web is not on exactly 127.0.0.1) or `bad-port` (the web's port is no port). */
export function doorRefusalOf(env) {
  if (loginOffOf(env)) return 'login-off';
  if (webHostnameOf(env) !== '127.0.0.1') return 'not-loopback';
  const port = webPortOf(env);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? undefined : 'bad-port';
}

/** The command that starts the door: this Node, and the script beside start.mjs, nothing else in its arguments. */
export const doorCommand = (bin, execPath = process.execPath) => [execPath, join(bin, 'lan-door.mjs')];

/**
 * The door's command at `lan on`: `doorCommand`, unless the supervisor's own tests replaced it with `AIM_START_DOOR_CMD` (a JSON array of strings). That variable is honoured
 * only together with `AIM_START_CMDS`, which every test of the supervisor sets and no installation does, so a stray variable cannot swap the real door alone. A value that is
 * not a non-empty array of non-empty strings gives undefined (the door is "unavailable"); nothing here throws.
 */
export function doorCommandOf(env, bin, execPath = process.execPath) {
  const given = env.AIM_START_DOOR_CMD;
  if (!env.AIM_START_CMDS || given === undefined || given === '') return doorCommand(bin, execPath);
  let value;
  try {
    value = JSON.parse(given);
  } catch {
    return undefined;
  }
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item !== '') ? value : undefined;
}

/** The most often a `finishing` status line is written: twice a second, so a worker that reports faster is not passed on faster. */
export const FINISHING_MIN_GAP_MS = 500;

/**
 * What the worker's channel message says, when it is a report that the worker is finishing the file in flight: `{ type: 'finishing', file, bytesDone, bytesTotal, files }` with the
 * counts whole numbers (`bytesTotal` null when unknown), rebuilt member by member; anything else is undefined and not a sign of life. A report of no file in flight (`files` 0) is not
 * one either: only a worker that is finishing a file is alive in the sense the kill bounds wait for, so one hung in a step with no file is ended on time. The file name is cut at 255 characters.
 */
export function finishingOf(message) {
  if (message === null || typeof message !== 'object' || message.type !== 'finishing') return undefined;
  const { file, bytesDone, bytesTotal, files } = message;
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  const totalKnown = bytesTotal === null || count(bytesTotal);
  if (typeof file === 'string' && count(bytesDone) && totalKnown && count(files) && files > 0) return { file: file.slice(0, 255), bytesDone, bytesTotal, files };
  return undefined;
}

/** What a status line starts with (`statusLine`). */
export const STATUS_PREFIX = '@aim ';

/** One status line for the parent: exactly `@aim ` and one JSON object and a newline. */
export const statusLine = (object) => `${STATUS_PREFIX}${JSON.stringify(object)}\n`;

/** A member of the door's report (a held or a failed address) as the supervisor passes it on, or undefined when it is not one. */
function doorMember(item, failed) {
  if (item === null || typeof item !== 'object') return undefined;
  const { address, family, interface: name, code } = item;
  if (typeof address !== 'string' || (family !== 4 && family !== 6) || typeof name !== 'string' || (failed && typeof code !== 'string')) return undefined;
  return failed ? { address, family, interface: name, code } : { address, family, interface: name };
}

/**
 * The door's report line (`{"held":[...],"failed":[...],"port":8000}`) as the supervisor passes it on, or undefined when it is not one: the members are rebuilt from
 * their known fields, so nothing the door might add reaches the parent.
 */
export function parseDoorReport(line) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || !Array.isArray(value.held) || !Array.isArray(value.failed) || !Number.isInteger(value.port)) return undefined;
  const held = value.held.map((item) => doorMember(item, false));
  const failed = value.failed.map((item) => doorMember(item, true));
  if (held.includes(undefined) || failed.includes(undefined)) return undefined;
  return { port: value.port, held, failed };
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
 * The supervisor's job: starts the helper, asks it to put `pid` (the supervisor itself) in its kill-on-close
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
 * `node start.mjs stop` both use it. With `now` the body is `{"now":true}`: Quit now, which ends the worker's wait for the file in flight. `readFile` and `fetchFn` are test seams.
 */
export async function requestWorkerStop({ platform, env, now = false, readFile: read = readFile, fetchFn = fetch }) {
  const tokenFile = pathOf(platform).join(defaultConfigDir(platform, env), 'worker.token');
  const token = (await read(tokenFile, 'utf8')).trim();
  const res = await fetchFn(`${workerUrlOf(env)}/shutdown`, {
    method: 'POST',
    headers: now ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } : { Authorization: `Bearer ${token}` },
    ...(now ? { body: '{"now":true}' } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status !== 202) throw new WorkerRefused(res.status);
}

/**
 * How long `node start.mjs stop` waits for the lock to go while nothing is seen to be finishing: the worker's own end of a stop with no file in flight (30 s, then the jobs failed, 5 s for notifications and the close) and the supervisor's kill delay (38 s), with room to spare.
 * It counts from the last time a file was seen being finished, so an AIM that is finishing a file is waited for however long it takes.
 */
const STOP_WAIT_MS = 45_000;
const STOP_POLL_MS = 200;
/** `stop` asks the worker whether a job is running after this long, then every `STOP_PROBE_EVERY_MS`: a stop that is quick never asks. */
const STOP_PROBE_AFTER_MS = 2000;
const STOP_PROBE_EVERY_MS = 5000;
/** What `stop` says, once, when it sees AIM finishing the file in flight. */
const STOP_FINISHING_LINE = 'AIM is finishing the file it is copying, which can take a while. Ctrl+C stops waiting here; AIM goes on stopping.';
/** What `stop` says, once, when a job is running but no file is known to be in flight: the worker ends such a stop itself, after 30 s. */
const STOP_STOPPING_LINE = 'AIM is still stopping a running import. Ctrl+C stops waiting here; AIM goes on stopping.';

/** True for a listed job that is copying or sending a file it names. */
function copyingFile(job) {
  return (job?.phase === 'copying' || job?.phase === 'uploading') && typeof job.current_file === 'string' && job.current_file !== '';
}

/**
 * One look at the worker's jobs while `stop` waits: says once what AIM is doing (`said` holds what was said), and tells whether a file is being finished, which is waited for however long it takes.
 */
async function noteJobs(seams, out, said) {
  const { running, file } = await jobsOf(seams);
  if (file && !said.finishing) out(STOP_FINISHING_LINE);
  // No file is known: the worker fails such a job itself after 30 s, inside the 45, so the wait is not extended.
  else if (running && !file && !said.stopping) out(STOP_STOPPING_LINE);
  said.finishing ||= file;
  said.stopping ||= running && !file;
  return file;
}

/**
 * What the worker says of its jobs: its `GET /state` lists them (`jobs`). `running`: one is listed; `file`: one of them is copying or sending a file it names (a job in another phase
 * names the last file it touched, which is no file being finished). Both false for anything else: no answer within 3 s, an error, a body that is not a state; a worker that cannot
 * say is not one that is finishing a file, so the wait for it is the 45 s it always was.
 */
async function jobsOf({ platform, env, readFile: read, fetchFn }) {
  try {
    const tokenFile = pathOf(platform).join(defaultConfigDir(platform, env), 'worker.token');
    const token = (await read(tokenFile, 'utf8')).trim();
    const res = await fetchFn(`${workerUrlOf(env)}/state`, { method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    if (res.status !== 200) return { running: false, file: false };
    const state = await res.json();
    const jobs = Array.isArray(state?.jobs) ? state.jobs : [];
    return { running: jobs.length > 0, file: jobs.some((job) => copyingFile(job)) };
  } catch {
    return { running: false, file: false };
  }
}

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
 * `node start.mjs stop`: finds the running AIM through `aim.lock` in the config folder, asks the worker to stop through
 * its route and waits for the lock to go (or its process to be gone): 45 s, counted from the last time it saw a file being finished, so while AIM is finishing the file in flight it waits
 * on, and says so once. Prints "AIM stopped" and returns 0; returns 1 with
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
  const asked = now();
  let deadline = asked + STOP_WAIT_MS;
  let nextProbe = asked + STOP_PROBE_AFTER_MS;
  const said = { finishing: false, stopping: false };
  while (now() < deadline) {
    await sleep(STOP_POLL_MS); // NOSONAR S9382: a poll, each round depends on the last
    const held = lockPidOf((await textOrUndefined(read, lockFile)) ?? '');
    if (held === undefined || !isAlive(held)) {
      out('AIM stopped');
      return 0;
    }
    if (now() >= nextProbe) {
      nextProbe = now() + STOP_PROBE_EVERY_MS;
      // A file being finished is waited for however long it takes.
      if (await noteJobs({ platform, env, readFile: read, fetchFn }, out, said)) deadline = now() + STOP_WAIT_MS; // NOSONAR S9382: one look every few seconds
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
 * Windows: how long a stop keeps asking a worker that is not up yet (its token is not written, or it does not listen) before it ends the worker by its handle. A worker that starts
 * in order writes its token a second or two after it begins; this is the margin for a slow machine, and it is far under the 38 s kill delay that an early close used to wait out.
 */
export const ASK_WAIT_MS = 10_000;
/** The pause between two asks of a worker that is not up yet. */
export const ASK_POLL_MS = 200;

/**
 * True for the failure of `requestWorkerStop` that means the worker is not up yet: its token file is not there (the worker writes it late in its start-up) or nothing listens on its
 * port (a token left by an earlier run, a worker that has not bound yet). Any other failure (a refusal, a timeout) is not retried.
 */
export const workerNotUp = (error) => error?.code === 'ENOENT' || refused(error);

/** How long a stop waits for the door to end before it goes on to the worker; a door that has not ended by then is ended by force (it has nothing to finish). */
export const DOOR_END_BOUND_MS = 3000;

/** The longest line of the door's report the supervisor reads (a report holds at most 16 addresses); a longer line is dropped. */
const DOOR_REPORT_MAX_BYTES = 64 * 1024;

/**
 * The supervisor. `spawnChild(argv, role)` returns an emitter with `kill(signal)` and 'error'/'exit' events;
 * `now()` is a monotonic clock in ms; `setTimer`/`clearTimer` are setTimeout and clearTimeout; `log` writes
 * a line to stderr; `exit(code)` ends the process. Returns `{ start, forward, lan }`. `spawnChild(argv, role)` is told which child
 * it starts ('worker', 'web' or 'door').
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
 *
 * Under a parent (`link`) three things are different. A web that ends ends AIM: the FIRST thing is the status line `{ type: 'web', state: 'ended' }` (the window
 * must stop trusting the web's port at once: it may be taken in the gap), then everything is stopped in order and `exit` gets `WEB_ENDED_EXIT`. `lan(true)` starts the door
 * (`doorArgvOf()`, read at that moment: a child with the role 'door' whose standard output is its report) unless `doorRefusal()` says why not, and `lan(false)` ends it; a door
 * that dies is started again with the web's back-off while `lan(true)` holds. `status(object)` is told every event of the door: `{ type: 'door', state: 'on' | 'off' | 'down' |
 * 'refused', ... }`. The door is ended by force on every path (it has nothing to finish, and one that lingers forwards to whoever holds the port); a stop ends it first and goes
 * on to the worker when it has gone or after `DOOR_END_BOUND_MS`. Under the link the FIRST stop (whatever began it) arms the supervisor's own bound `stopBoundMs` (`hardExit(1)`, with the door counted as a child); without the link there is none.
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
  askWaitMs = ASK_WAIT_MS,
  askPollMs = ASK_POLL_MS,
  askWorkerToQuitNow = () => Promise.resolve(),
  link = false,
  doorArgvOf = () => undefined,
  doorRefusal = () => undefined,
  status = () => undefined,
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
  /** The kill delay has run out and the children were ended by force: nothing the worker says changes that. */
  let forced = false;
  /** Quit now was asked: the bounds count from then and the worker's reports no longer move them. */
  let quitting = false;
  /** The parent's pipe ended: from then no sign of life of the worker and no Quit now moves the bounds, they count from this moment (see `parentGone`). */
  let parentIsGone = false;
  /** When the last `finishing` status line was written, for the pace of at most two a second. */
  let finishingSentAt;
  /** Quit now asks a worker that is not up yet again until this time, and the timer of the next ask. */
  let quitAskUntil = 0;
  let quitAskTimer;
  /**
   * The supervisor's own bound once a stop has begun. It belongs to the parent link: `link` decides whether there is one, and `stopBoundMs` (how long, from the first stop)
   * is read only under it, so the two cannot disagree (`supervise` passes the number only under the link as well).
   */
  const boundMs = link ? stopBoundMs : undefined;
  let boundTimer;
  /** A stop is under way (`stopAll` or `stopWindows` has begun it): nothing is restarted any more. */
  let stopping = false;
  /** A stop has been asked for (`beginStop`) and may still wait for the door: lines of the parent and restarts are over. */
  let stopRequested = false;
  /** How the worker ended (a number, or null for a signal); win32 reads its stop result from it. */
  let workerCode;
  /** When the stop began (`now()`), for `stopLog`. */
  let stopBegan;
  /** The web ended under the parent link: the stop that follows exits with `WEB_ENDED_EXIT`. */
  let webEnded = false;
  /** The parent knows a stop is coming (it asked for it, or it has been told): no more than one such line. */
  let stopAnnounced = false;

  /** `lan on` holds: the door is wanted. */
  let doorWanted = false;
  /** The command the door was started with at `lan on`; a restart uses the same. */
  let doorArgv;
  /** The door that is running (not one that has been asked to end). */
  let door;
  /** The doors asked to end and not gone yet; `said` is whether the status line `off` was written for that ending already. */
  const endingDoors = new Map();
  /** The delay before the next start of a door that died. */
  let doorDelay = backoffMs;
  /** The timer of the door's restart, while one waits. */
  let doorRestart;
  /** `lan on` came while an earlier door was still ending: the new one starts when that one is gone. */
  let doorDeferred = false;
  /** The worker while it runs (win32's stop asks it, or ends it by its handle, see `askOnce`). */
  let workerChild;
  /** win32: the timer of the next ask of a worker that is not up yet, and the one of the bound on asking. */
  let askTimer;
  let askBoundTimer;
  /** win32: an ask is under way; the stop request is settled (taken, refused for another reason, or the worker ended unasked); the bound ran out while an ask was under way. */
  let askInFlight = false;
  let askSettled = false;
  let askExpired = false;
  /** What a stop does once the door is gone, while it waits for it. */
  let pendingStop;
  let pendingTimer;
  let badReportSaid = false;

  const stoppedCleanly = (code) => code === 0 || forwardedCodes.has(code);
  /** 70 means only that the web ended (`WEB_ENDED_EXIT`): a child's own exit code 70 is passed on as 1. */
  const ownCode = (code) => (link && code === WEB_ENDED_EXIT ? 1 : code);
  const sinceStop = () => Math.round(now() - stopBegan);
  const doorsAlive = () => door !== undefined || endingDoors.size > 0;
  const childrenAlive = () => running.size + endingDoors.size + (door === undefined ? 0 : 1);

  /**
   * Under the parent link, a stop that the parent's own `stop` line (or the end of its pipe) did not begin starts with the status line `{ type: 'stopping' }`, once, before anything
   * is done to a child: on Linux a stop ends the web at once while the worker takes its grace, and from then the web's port is free for another program, so the parent must stop
   * trusting it. A stop the parent asked for says nothing (it knows, or is gone).
   */
  function announceStop(byParent) {
    if (stopAnnounced) return;
    stopAnnounced = true;
    if (link && !byParent) status({ type: 'stopping' });
  }
  /** A stop has begun or is waiting for the door. */
  const stopped = () => stopping || stopRequested;

  function clearRestarts() {
    for (const timer of restarts) clearTimer(timer);
    restarts.clear();
  }

  const killRanOut = () => {
    forced = true;
    stopLog(`start: stop: the kill delay (${killAfterMs} ms) ran out: ending ${running.size} child(ren) by force`);
    for (const child of running) child.kill('SIGKILL');
    for (const child of endingDoors.keys()) child.kill('SIGKILL');
  };

  /** The first stop arms the SIGKILL escalation. */
  function armKill() {
    killTimer ??= setTimer(killRanOut, killAfterMs);
  }

  /**
   * The worker's last sign of life, or Quit now, is the moment the bounds count from: the kill delay and the supervisor's own bound, whichever are armed, start again. A stop that
   * has begun has them armed, so a worker that keeps saying it is finishing the file in flight is never ended, and one that goes quiet is ended after the same time as before.
   */
  function restartBounds() {
    if (parentIsGone) return;
    rearmBounds();
  }

  /** The kill delay and the bound, whichever are armed, start again from now. */
  function rearmBounds() {
    if (forced) return;
    if (killTimer !== undefined) {
      clearTimer(killTimer);
      killTimer = setTimer(killRanOut, killAfterMs);
    }
    if (boundTimer !== undefined) {
      clearTimer(boundTimer);
      boundTimer = setTimer(boundRanOut, boundMs);
    }
  }

  /**
   * The absolute bound, armed by the FIRST stop whatever began it (a signal, the parent's `stop` line or the end of its pipe, the worker ending, the web ending under the link) and
   * counted from then, so the wait for the door is part of it: whatever the stop does (a forced end that fails, a child whose exit never arrives, the door among them), the supervisor
   * itself is gone within it, with exit 1 (the status lines already sent told the shell why). `hardExit` leaves the helper's job armed, so what is left is ended with the supervisor;
   * `exit` would let the job go first.
   */
  const boundRanOut = () => {
    stopLog(`start: stop: the supervisor's own bound (${boundMs} ms) ran out with ${childrenAlive()} child(ren) still running: ending now, exit 1`);
    hardExit(1);
  };

  function armBound() {
    if (boundMs === undefined) return;
    boundTimer ??= setTimer(boundRanOut, boundMs);
  }

  /** Sends `signal` to every child still running (the parent's stop is SIGTERM to them); the first call arms the SIGKILL escalation. */
  function stopAll(signal) {
    stopping = true;
    stopBegan ??= now();
    clearRestarts();
    for (const child of running) child.kill(signal === PARENT_STOP ? 'SIGTERM' : signal);
    armKill();
  }

  /**
   * win32: the worker is asked to stop through its route. A worker that is not up yet (`workerNotUp`) is asked again every `askPollMs` until it answers, so an early close stops it in
   * order as soon as its token is there (or, with a token left by an earlier run, as soon as it listens); if it has not answered within `askWaitMs` it is ended by its handle at
   * once, not after the kill delay. What that hard end can meet: before it answers the worker has taken `aim.lock` (the next start finds a dead holder and takes over; the lock's
   * pipe is gone with the process), joined the helper's job (what it started is ended with it), opened the database and applied the migrations (each in a transaction, and the
   * file is a write-ahead log: a hard end leaves the last committed state) and run its recovery (which only ever re-does the same clean-up at the next start). It may also have
   * queued a job in the moments before it listens: a card that is plugged starts its import as soon as the sources are polled, which is just before `listen`. Such a job is cut
   * like any other hard end, recovered as interrupted at the next start, and its `.part` copies are swept then; nothing is lost that the next start does not put right. Any
   * other failure of the request is logged and the kill delay stays the only force, as it was.
   */
  function stopWindows(signal) {
    if (stopping) return;
    stopping = true;
    stopBegan ??= now();
    clearRestarts();
    armKill();
    stopLog(`start: stop: ${signal} received; asking the worker to stop (POST /shutdown)`);
    askBoundTimer = setTimer(askExpires, askWaitMs);
    askOnce();
  }

  function askOnce() {
    askTimer = undefined;
    if (workerChild === undefined || askSettled) return;
    askInFlight = true;
    askWorkerToStop().then(askTaken, askFailed);
  }

  function askTaken() {
    askInFlight = false;
    askSettled = true;
    clearTimer(askBoundTimer);
    stopLog(`start: stop: the worker took the stop request (${sinceStop()} ms)`);
  }

  function askFailed(err) {
    askInFlight = false;
    if (workerChild === undefined || askSettled) return;
    if (!workerNotUp(err)) {
      askSettled = true;
      clearTimer(askBoundTimer);
      log(`start: could not ask the worker to stop (${err.message}); waiting for it`);
      return;
    }
    if (askExpired) endUnasked();
    else askTimer = setTimer(askOnce, askPollMs);
  }

  /** The bound on asking ran out: the worker is ended now, unless an ask is still under way (it is let finish; `askFailed` then ends it). */
  function askExpires() {
    askBoundTimer = undefined;
    if (askSettled || workerChild === undefined) return;
    askExpired = true;
    if (!askInFlight) endUnasked();
  }

  /** No answer within the bound: the worker is ended by its handle (the web follows when the worker's end is seen). */
  function endUnasked() {
    askSettled = true;
    clearTimer(askTimer);
    log(`start: stop: no worker answered the stop request within ${askWaitMs} ms (no token yet, or not listening); ending it by its handle`);
    workerChild.kill('SIGKILL');
  }

  /** 0 when a forwarded signal stopped every child cleanly; else the first failing exit code, or 1. On win32 only the worker's code counts. A web that ended under the link is `WEB_ENDED_EXIT`. */
  function finish() {
    clearTimer(killTimer);
    clearTimer(boundTimer);
    clearTimer(pendingTimer);
    clearTimer(askTimer);
    clearTimer(askBoundTimer);
    clearTimer(quitAskTimer);
    clearRestarts();
    if (webEnded) {
      if (stopBegan !== undefined) stopLog(`start: stop: every child has ended (${sinceStop()} ms); exit ${WEB_ENDED_EXIT}`);
      exit(WEB_ENDED_EXIT);
      return;
    }
    if (windows) {
      const code = ownCode(workerCode === 0 ? 0 : (workerCode ?? 1));
      if (stopBegan !== undefined) stopLog(`start: stop: every child has ended (${sinceStop()} ms); letting the helper's job go, exit ${code}`);
      exit(code);
      return;
    }
    if (forwardedCodes.size > 0 && exitCodes.every((code) => stoppedCleanly(code))) exit(0);
    else exit(ownCode(exitCodes.find((code) => code !== null && !stoppedCleanly(code)) ?? 1));
  }

  // ---- a stop that waits for the file in flight ----

  /**
   * A message of the worker on the channel it was started with. A `finishing` report is the worker's sign of life: the bounds count from it (unless Quit now was asked), and under the
   * parent link it is passed on as the status line `finishing`, after the line `stopping` and at most twice a second. Anything else is ignored.
   */
  function workerMessage(message) {
    const report = finishingOf(message);
    if (report === undefined) return;
    if (!quitting) restartBounds();
    if (!link) return;
    announceStop(false);
    if (finishingSentAt !== undefined && now() - finishingSentAt < FINISHING_MIN_GAP_MS) return;
    finishingSentAt = now();
    status({ type: 'finishing', ...report });
  }

  /** The parent's stop: every child is stopped in order (the door first), as for a signal. */
  function forwardStop(signal, code) {
    announceStop(signal === PARENT_STOP);
    forwardedCodes.add(code);
    if (pendingStop !== undefined) return;
    beginStop(() => (windows ? stopWindows(signal) : stopAll(signal)));
  }

  /**
   * The parent is gone (its pipe ended or failed: the app was killed or crashed, so there is no window, no progress and no Quit now). The bounds start again from this moment and are
   * frozen: a worker that goes on saying it is finishing its file does not move them, nor does the Quit now that follows the 30 s the file in flight gets (`PARENT_GONE_QUIT_MS`), so the
   * whole stop is over within the supervisor's bound (43 s) from here, and the kill delay (38 s) is after the Quit now.
   */
  function parentGone() {
    if (parentIsGone) return;
    rearmBounds();
    parentIsGone = true;
  }

  /**
   * Quit now (the parent's line `stop now`): the worker ends the wait for the file in flight and marks the job interrupted, and the bounds count from this moment whatever the worker
   * says after it. It is a stop if none began before. Said once, however many lines come. The worker is asked through its route, as long as the orderly stop asks (`askWaitMs`, every
   * `askPollMs`) while it is not up yet (a Quit now that comes in the first moments finds no token or nothing listening); one that cannot be asked keeps the bounds, which count from this moment.
   */
  function quitNow() {
    if (quitting) return;
    quitting = true;
    if (!stopped()) forwardStop(PARENT_STOP, stopCodeOf(PARENT_STOP));
    restartBounds();
    if (workerChild === undefined) return;
    stopLog('start: stop: Quit now: asking the worker to end the file in flight');
    quitAskUntil = now() + askWaitMs;
    askQuitNow();
  }

  function askQuitNow() {
    quitAskTimer = undefined;
    if (workerChild === undefined) return;
    askWorkerToQuitNow().then(
      () => stopLog('start: stop: the worker took Quit now'),
      (err) => {
        if (workerChild === undefined) return;
        if (workerNotUp(err) && now() + askPollMs <= quitAskUntil) quitAskTimer = setTimer(askQuitNow, askPollMs);
        else log(`start: could not tell the worker to quit now (${err.message}); its bounds still hold`);
      },
    );
  }

  // ---- the door ----

  /**
   * Ends `child` (the door) by force: through its handle on Windows, with SIGKILL elsewhere. It has nothing to finish, and a door that lingers (a Linux door finishing a read of the
   * interfaces before it closes its sockets) can forward to a program that has taken the web's port. `said` is whether the status line `off` has been written for this ending.
   */
  function endDoor(child, said) {
    endingDoors.set(child, { said });
    Promise.resolve(child.kill('SIGKILL')).catch(() => undefined);
  }

  /** What a stop does after the door: nothing is left to wait for, or the stop goes on. */
  function proceedWithStop() {
    const next = pendingStop;
    pendingStop = undefined;
    clearTimer(pendingTimer);
    if (next === undefined) return;
    if (running.size === 0 && !doorsAlive()) finish();
    else next();
  }

  /**
   * A stop begins: the door is ended FIRST and `next()` (what the stop does to the worker and the web) runs when it has gone, or after `DOOR_END_BOUND_MS`. Without a door `next()`
   * runs at once, as it always did. A stop that is already waiting for the door is not started twice.
   */
  function beginStop(next) {
    stopRequested = true;
    armBound();
    clearRestarts();
    doorWanted = false;
    doorDeferred = false;
    if (door !== undefined) {
      const child = door;
      door = undefined;
      stopBegan ??= now();
      stopLog('start: stop: ending the door first');
      endDoor(child, false);
    }
    if (!doorsAlive()) {
      next();
      return;
    }
    if (pendingStop !== undefined) return;
    pendingStop = next;
    pendingTimer = setTimer(proceedWithStop, DOOR_END_BOUND_MS);
  }

  /** A door has gone (it ended, or was ended). */
  function doorGone(child, how, ranMs) {
    const ending = endingDoors.get(child);
    const asked = ending !== undefined;
    endingDoors.delete(child);
    if (door === child) door = undefined;
    if (stopped()) {
      stopLog(`start: stop: the door ${how} (${sinceStop()} ms)`);
      if (ending?.said !== true) status({ type: 'door', state: 'off' });
      if (pendingStop !== undefined && !doorsAlive()) proceedWithStop();
      else if (running.size === 0 && !doorsAlive() && pendingStop === undefined) finish();
      return;
    }
    if (asked) {
      if (doorDeferred && endingDoors.size === 0) {
        doorDeferred = false;
        launchDoor(doorArgv);
      }
      return;
    }
    if (!doorWanted) return;
    status({ type: 'door', state: 'down' });
    const wait = ranMs >= stableMs ? backoffMs : doorDelay;
    doorDelay = Math.min(wait * 2, backoffMaxMs);
    log(`start: the door ${how}; starting it again in ${wait} ms`);
    const timer = setTimer(() => {
      restarts.delete(timer);
      doorRestart = undefined;
      if (doorWanted && !stopped() && door === undefined && endingDoors.size === 0) launchDoor(doorArgv);
    }, wait);
    restarts.add(timer);
    doorRestart = timer;
  }

  /** A line the door wrote: its report, passed on; anything else is said once and ignored. */
  function doorLine(child, line) {
    if (child !== door) return;
    const report = parseDoorReport(line);
    if (report === undefined) {
      if (!badReportSaid) log('start: the door wrote a line that is not a report; ignored (said once)');
      badReportSaid = true;
      return;
    }
    status({ type: 'door', state: 'on', port: report.port, held: report.held, failed: report.failed });
  }

  function launchDoor(argv) {
    const startedAt = now();
    const child = spawnChild(argv, 'door');
    door = child;
    const splitter = createLineSplitter(DOOR_REPORT_MAX_BYTES);
    if (child.stdout) {
      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', (chunk) => {
        for (const line of splitter.feed(String(chunk)).lines) doorLine(child, line);
      });
      child.stdout.on('error', () => undefined);
    }
    let ended = false;
    const onEnd = (how) => {
      if (ended) return;
      ended = true;
      doorGone(child, how, now() - startedAt);
    };
    child.on('error', (err) => onEnd(`could not start (${err.message})`));
    child.on('exit', (code, signal) => onEnd(code === null ? `was killed by ${signal}` : `exited with ${code}`));
  }

  /** `lan on` (true) or `lan off` (false), from the parent. Ignored during a stop. */
  function lan(wanted) {
    if (stopped()) return;
    if (wanted) {
      if (doorWanted) return;
      const argv = doorArgvOf();
      const reason = doorRefusal() ?? (argv === undefined ? 'unavailable' : undefined);
      if (reason !== undefined) {
        status({ type: 'door', state: 'refused', reason });
        return;
      }
      doorWanted = true;
      doorDelay = backoffMs;
      doorArgv = argv;
      if (endingDoors.size > 0) doorDeferred = true;
      else launchDoor(argv);
      return;
    }
    doorWanted = false;
    doorDeferred = false;
    if (doorRestart !== undefined) {
      clearTimer(doorRestart);
      restarts.delete(doorRestart);
      doorRestart = undefined;
    }
    if (door !== undefined) {
      const child = door;
      door = undefined;
      endDoor(child, true);
    }
    status({ type: 'door', state: 'off' });
  }

  /**
   * Starts `argv`. `onDeath(code, how, ranMs)` is called once when it ends on its own while nothing is
   * stopping the pair; an end during a stop is only recorded, and the last one finishes the supervisor.
   */
  function launch(argv, onDeath, role) {
    const startedAt = now();
    const child = spawnChild(argv, role);
    running.add(child);
    if (role === 'worker') {
      workerChild = child;
      child.on('message', workerMessage);
    }
    let ended = false;
    const onEnd = (code, how) => {
      if (ended) return;
      ended = true;
      running.delete(child);
      if (role === 'worker') {
        workerCode = code;
        workerChild = undefined;
      }
      if (!stopped()) {
        onDeath(code, how, now() - startedAt);
        return;
      }
      exitCodes.push(code);
      stopLog(`start: stop: the ${role} ${how} (${sinceStop()} ms)`);
      // win32: the worker is down, so the web is ended now (a web that exited on the interrupt is already gone).
      if (windows && role === 'worker') for (const other of running) other.kill('SIGTERM');
      if (running.size === 0 && !doorsAlive()) finish();
    };
    child.on('error', (err) => onEnd(1, `could not start (${err.message})`));
    child.on('exit', (code, signal) => onEnd(code, code === null ? `was killed by ${signal}` : `exited with ${code}`));
  }

  /** The worker ended on its own: the container ends with it. */
  function startWorker(argv) {
    launch(argv, (code, how) => {
      exitCodes.push(code);
      if (running.size === 0 && !doorsAlive()) {
        finish();
        return;
      }
      announceStop(false);
      log(`start: ${argv.join(' ')} ${how}; stopping the rest`);
      beginStop(() => stopAll('SIGTERM'));
    }, 'worker');
  }

  /**
   * A web that ends on its own comes back after `delayMs`; the next delay doubles up to the ceiling. Under the parent link it does not come back: it ends AIM (`WEB_ENDED_EXIT`),
   * because in the gap another program could take 127.0.0.1 on its port, and the window would send its secret there and the door the network's requests.
   */
  function startWeb(argv, delayMs = backoffMs) {
    launch(argv, (_code, how, ranMs) => {
      if (link) {
        // The first act: the parent must stop trusting the web's port at once, not when the stop has run its course (the worker's grace is 30 s): the port may be taken in the gap.
        status({ type: 'web', state: 'ended' });
        stopAnnounced = true;
        webEnded = true;
        log(`start: ${argv.join(' ')} ${how}; under the parent link a web that ends ends AIM: stopping everything`);
        beginStop(() => (windows ? stopWindows('SIGTERM') : stopAll('SIGTERM')));
        return;
      }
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
    forward: forwardStop,
    quitNow,
    parentGone,
    lan,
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
  // Under the parent link the supervisor's standard output is the channel of its status lines and nothing else may be written to it: `stdout: null` makes `noteFailure` leave it alone.
  const output = createOutput({ fd: logFd, ...(underParentLink(env) ? { stdout: null } : {}) });
  guardOutputStreams({ stdout: process.stdout, stderr: process.stderr }, (name, error) => output.noteFailure(name, error));
  if (note !== undefined) output.line(note);
  return { output, logFd };
}

/** `node start.mjs`: starts the worker and the web and supervises them. */
async function supervise() {
  const platform = process.platform;
  const { output, logFd } = openOutput(process.env);
  const log = output.line;
  // The version this folder was built as, read once: both children are given it at every start, so a restart never reads a file that has changed since.
  const folderVersion = readFolderVersion(import.meta.dirname, log);
  // Relative to this file's directory: /app in the image.
  const cmds = process.env.AIM_START_CMDS ? JSON.parse(process.env.AIM_START_CMDS) : defaultCommands(import.meta.dirname);
  const [workerCmd, ...webCmds] = cmds;

  // The web only logs this on its first request; the container log should show it at start.
  if (loginOffOf(process.env)) {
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
  /** The supervisor, once it exists: a `lan` line that comes before that (the helper handshake) has nothing to act on. */
  let supervisorRef;
  /** The parent's pipe ended before the supervisor existed: it is told once it does. */
  let parentWentAway = false;
  const unknownLines = new Set();
  /** A line of the parent that is not `stop`: `lan on` and `lan off`, else said once per distinct text (at most five) and ignored. */
  const onParentLine = (text) => {
    if (text === 'lan on' || text === 'lan off') {
      if (supervisorRef === undefined) log(`start: "${text}" ignored: AIM has not started yet`);
      else supervisorRef.lan(text === 'lan on');
      return;
    }
    if (unknownLines.size >= 5 || unknownLines.has(text)) return;
    unknownLines.add(text);
    log(`start: ignored a line of the parent that is not a command: ${JSON.stringify(text.slice(0, 64))}`);
  };
  const listen = (signal, fn) => {
    if (signal !== PARENT_STOP) process.on(signal, fn);
    else {
      const onStop = (reason) => {
        log(`start: stop: ${reason}`);
        fn();
      };
      const onQuitNow = () => {
        log('start: stop: the line "stop now" on stdin: Quit now');
        supervisorRef?.quitNow();
      };
      const onGone = () => {
        log(`start: stop: the parent is gone: the file in flight gets ${PARENT_GONE_QUIT_MS / 1000} s, then Quit now; the bounds count from now`);
        parentWentAway = true;
        supervisorRef?.parentGone();
      };
      const onGoneBound = () => {
        log(`start: stop: the parent has been gone for ${PARENT_GONE_QUIT_MS / 1000} s: Quit now`);
        supervisorRef?.quitNow();
      };
      watchParentLines(process.stdin, { onStop, onLine: onParentLine, onQuitNow, goneMs: PARENT_GONE_QUIT_MS, onGone, onGoneBound, onDropped: () => log(`start: dropped a line of the parent longer than ${PARENT_LINE_MAX_BYTES} bytes`) });
    }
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
  // Where the status lines go: the supervisor's own standard output, whatever its logging is redirected to; a reader that has gone away is ignored. The door's command is
  // worked out at `lan on` (`doorCommandOf`; AIM_START_DOOR_CMD is for this supervisor's own tests and counts only beside AIM_START_CMDS), and only under the link.
  const status = (object) => {
    try {
      process.stdout.write(statusLine(object));
    } catch {
      // The reader of the status lines is gone: nothing to tell.
    }
  };
  const supervisor = createSupervisor({
    spawnChild: ([command, ...args], role) => {
      const env = childEnv({ role, env: process.env, helperPath: helperEnvPath, watch, doorPort: webPortOf(process.env), appVersion: folderVersion });
      const child = spawn(command, args, childSpawnOptions({ cwd: import.meta.dirname, link, watch, logFd, role, env }));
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
      child.kill = childKill({ ending, platform, link, waitExit: (bound) => exitedWithin(child, bound), log });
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
    askWaitMs: ms('AIM_START_ASK_WAIT_MS', ASK_WAIT_MS),
    backoffMs,
    backoffMaxMs: Math.max(backoffMs, ms('AIM_START_WEB_BACKOFF_MAX_MS', 30_000)),
    stableMs: ms('AIM_START_WEB_STABLE_MS', 60_000),
    platform,
    askWorkerToStop: () => requestWorkerStop({ platform, env: process.env }),
    askWorkerToQuitNow: () => requestWorkerStop({ platform, env: process.env, now: true }),
    stopLog: link ? log : undefined,
    link,
    ...(link ? { doorArgvOf: () => doorCommandOf(process.env, import.meta.dirname), doorRefusal: () => doorRefusalOf(process.env), status } : {}),
  });
  supervisorRef = supervisor;
  if (parentWentAway) supervisor.parentGone();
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
