#!/usr/bin/env node
// The native smoke test (Task 191, design 5.7, D68): builds the runnable folder (scripts/build-app.mjs), starts AIM from it on this machine
// the way a user would (`node dist/aim/start.mjs`, a free port, a temp config folder, fake devices, the test hooks, TZ=UTC, the proxy
// drop-in in <config>/plugins), runs the image smoke's HTTP steps against it (scripts/smoke.mjs with SMOKE_NATIVE=1), stops it with
// `node start.mjs stop` and requires exit 0, the lock released and no process left of the supervisor's tree. Then it ends AIM the hard way,
// once per shape, and requires that nothing stays running within 10 s and that the next start recovers:
//
//   Windows   the supervisor (`taskkill /F`, no /T), the worker, and the supervisor's own helper: the helper's kill-on-close job ends the rest
//   Linux     the worker (the supervisor ends the web), and the supervisor (SIGKILL): measured, NOT required, because off Windows nothing
//             ends the worker and the web of a killed supervisor (the image's init does, in a container); the survivors are reported and ended
//
// It leaves nothing behind: every start is followed by the stop command or an end of its tree, and the temp folder is removed, also when a
// step fails (the `finally`). It takes two free ports (port 0) so it runs beside the dev stack and the e2e stack. It runs in `preflight` on
// Windows (after `test:ci`) and inside `preflight:linux`.
//
//   corepack pnpm preflight:native
//
// The orchestration is `runNative`, which takes everything that touches the system as `deps` (scripts/preflight-native.test.mjs drives it with
// a fake world); `main` wires the real ones and runs only when this file is the entry point.
import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { buildApp } from './build-app.mjs';
import { runner } from './run.mjs';
import { endTree } from './start.mjs';

const { fetch, AbortSignal } = globalThis;
const ROOT = path.join(import.meta.dirname, '..');

/** How long a hard end may leave anything running (design 5.4: the job ends the tools within seconds). */
export const KILL_LIMIT_MS = 10_000;
/** How long after the stop command the tree may take to be gone: the supervisor and the web can need a moment more than the lock. */
export const STOP_GONE_LIMIT_MS = 15_000;
const HEALTH_LIMIT_MS = 90_000;
const POLL_MS = 500;
const LOCK_LIMIT_MS = 30_000;

// ── Pure helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The environment of the AIM under test: `base` without every AIM_ variable (a dev stack's settings must not leak in), HOSTNAME (the
 * container's hostname is no address to listen on; the supervisor picks 127.0.0.1) and PORT, plus what the run sets.
 */
export function nativeEnv({ base, configDir, importDir, fakeDir, cardsDir, port, workerPort }) {
  const out = {};
  for (const [name, value] of Object.entries(base)) {
    const upper = name.toUpperCase();
    if (!upper.startsWith('AIM_') && upper !== 'HOSTNAME' && upper !== 'PORT') out[name] = value;
  }
  return {
    ...out,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    TZ: 'UTC',
    PORT: String(port),
    AIM_AUTH: 'on',
    AIM_CONFIG_DIR: configDir,
    AIM_ALLOWED_ROOTS: importDir,
    AIM_FAKE_DEVICES: fakeDir,
    AIM_TEST_CARDS: cardsDir,
    AIM_TEST_HOOKS: '1',
    AIM_WORKER_URL: `http://127.0.0.1:${workerPort}`,
  };
}

/** One free port on the loopback address, by binding port 0. Two calls in a row may give the same port: use `freePorts`. */
function bindFree(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/** `count` different free ports: all are held open until every one is known, then released. */
export async function freePorts(count) {
  const servers = Array.from({ length: count }, () => net.createServer());
  try {
    return await Promise.all(servers.map((server) => bindFree(server)));
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

/**
 * The lines of the Windows listing (`pid,ppid,creation ticks,name` per line) as processes. A line that is not one is skipped. `started` is
 * the creation time, which tells a process from a later one that took its pid.
 */
export function parseWindowsListing(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const [pid, ppid, started, ...name] = line.trim().split(',');
    if (/^\d+$/.test(pid ?? '') && /^\d+$/.test(ppid ?? '')) out.push({ pid: Number(pid), ppid: Number(ppid), started: started ?? '', name: name.join(',') });
  }
  return out;
}

/** One process from the text of `/proc/<pid>/stat` (`pid (name) state ppid ... starttime ...`); undefined when it is not one. */
export function parseProcStat(text) {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open === -1 || close < open) return undefined;
  const fields = text.slice(close + 2).split(' ');
  const pid = Number(text.slice(0, open).trim());
  const ppid = Number(fields[1]);
  if (!Number.isInteger(pid) || !Number.isInteger(ppid)) return undefined;
  // starttime is field 22 of the line, which is fields[19] once pid and name are cut off.
  return { pid, ppid, started: fields[19] ?? '', name: text.slice(open + 1, close) };
}

/** The PowerShell command that prints the Windows listing. */
const WINDOWS_LISTING = "Get-CimInstance Win32_Process | ForEach-Object { '{0},{1},{2},{3}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.Ticks, $_.Name }";

/** `<SystemRoot>\System32\<tail>` for a Windows system program; `C:\Windows` when the variable is missing. */
export function systemTool(env, ...tail) {
  return path.win32.join(env.SystemRoot ? env.SystemRoot : 'C:\\Windows', 'System32', ...tail);
}

/**
 * Every process on the machine as `{ pid, ppid, started, name }`. Windows asks PowerShell (from its absolute path) for the CIM process list,
 * which has parents (tasklist has none); elsewhere it reads /proc, which needs no `ps` (the Linux gate's image has none). `io` holds the
 * seams: `run(file, args)` resolves with stdout, `readdir(dir)` and `readFile(file)` as fs/promises.
 */
export async function listProcesses(platform, env, io) {
  if (platform === 'win32') {
    const powershell = systemTool(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return parseWindowsListing(await io.run(powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LISTING]));
  }
  const names = (await io.readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const stats = await Promise.all(names.map((name) => io.readFile(`/proc/${name}/stat`).catch(() => undefined)));
  return stats.flatMap((text) => (text === undefined ? [] : [parseProcStat(text)].filter((p) => p !== undefined)));
}

/** The process `rootPid` and everything below it in `list` (children, their children, ...), root first; empty when the root is not listed. */
export function descendants(list, rootPid) {
  const root = list.find((p) => p.pid === rootPid);
  if (root === undefined) return [];
  const out = [root];
  const seen = new Set([rootPid]);
  for (let next = 0; next < out.length; next += 1) {
    for (const p of list) {
      if (p.ppid === out[next].pid && !seen.has(p.pid)) {
        seen.add(p.pid);
        out.push(p);
      }
    }
  }
  return out;
}

/** The processes of `before` that `now` still lists with the same pid and creation time. */
export function survivors(before, now) {
  return before.filter((b) => now.some((p) => p.pid === b.pid && p.started === b.started));
}

/** The pid in the text of `aim.lock`, or undefined when it is not a lock. */
export function lockPidOf(text) {
  try {
    const pid = JSON.parse(text)?.pid;
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** The hard ends to try, in order: the shapes of the header. */
export function killShapes(platform) {
  return platform === 'win32' ? ['supervisor', 'worker', 'helper'] : ['worker', 'supervisor'];
}

/** True when AIM must leave nothing running after this hard end on this platform (a killed supervisor off Windows is only measured). */
export function mustLeaveNothing(platform, shape) {
  return platform === 'win32' || shape !== 'supervisor';
}

/** The process a shape kills: the supervisor itself, the worker (the lock holder), or the supervisor's own helper (its child named aim-helper). */
export function killTarget(shape, { tree, supervisorPid, lockPid }) {
  if (shape === 'supervisor') return supervisorPid;
  if (shape === 'worker') return lockPid;
  return tree.find((p) => p.ppid === supervisorPid && /^aim-helper(\.exe)?$/i.test(p.name))?.pid;
}

/** Names processes for a message: `node(1234)`. */
export const describeAll = (list) => list.map((p) => `${p.name}(${p.pid})`).join(', ');

// ── The run ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The whole run; resolves with the exit code. `deps`:
 *   platform, log(line), now() ms, sleep(ms), build(), prepare() (makes the temp folders and the drop-in), cleanupFolders(),
 *   start() -> { pid, result }  (result is undefined until the process has ended, then { code, signal }),
 *   healthy() -> boolean (one probe of GET /api/health), smoke() -> exit code, stop() -> { code, output },
 *   list() -> processes, readLockPid() -> pid | undefined, pidAlive(pid), kill(pid) (a hard end of that one process), endTree(pid), showAimLog(),
 *   and optionally interrupted() -> true once the run was told to stop (the next wait ends the run, which cleans up).
 */
export async function runNative(deps) {
  const d = deps;
  const startedAt = d.now();
  /** Everything ever seen under a started supervisor: the cleanup's list of what must not outlive the run. */
  const known = new Map();
  /** The supervisors started and not yet seen to end. */
  const open = new Set();
  let previousLock;

  const check = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  /** Calls `attempt` every POLL_MS until it answers true or `limitMs` is up; resolves with the last answer. */
  async function poll(attempt, limitMs) {
    const end = d.now() + limitMs;
    for (;;) {
      if (d.interrupted?.()) throw new Error('interrupted (Ctrl+C or SIGTERM)');
      if (await attempt()) return true; // NOSONAR S9382: a poll, each round depends on the last
      if (d.now() >= end) return false;
      await d.sleep(POLL_MS); // NOSONAR S9382: a poll
    }
  }
  async function snapshot(proc) {
    const tree = descendants(await d.list(), proc.pid);
    for (const p of tree) known.set(p.pid, p);
    return tree;
  }
  async function goneWithin(tree, limitMs) {
    let left = tree;
    await poll(async () => {
      left = survivors(tree, await d.list());
      return left.length === 0;
    }, limitMs);
    return left;
  }
  async function endedWithin(proc, limitMs) {
    await poll(() => Promise.resolve(proc.result !== undefined), limitMs);
    return proc.result;
  }

  /** Starts AIM and waits until it is healthy; the lock must name a new, live worker (a recovery when the last one was ended hard). */
  async function startAim(label) {
    d.log(`preflight:native: start (${label})`);
    const proc = d.start();
    open.add(proc);
    const healthy = await poll(() => (proc.result === undefined ? d.healthy() : Promise.resolve(true)), HEALTH_LIMIT_MS);
    check(healthy && proc.result === undefined, proc.result === undefined ? `AIM was not healthy within ${HEALTH_LIMIT_MS / 1000} s` : `AIM ended while starting (${JSON.stringify(proc.result)})`);
    // The web answers its health route as soon as the database is migrated, which a second start finds done: the worker may not hold the lock yet.
    let lock;
    await poll(async () => {
      lock = await d.readLockPid();
      return lock !== undefined && lock !== previousLock && d.pidAlive(lock);
    }, LOCK_LIMIT_MS);
    check(lock !== undefined && d.pidAlive(lock), 'the lock names no live worker after the start');
    check(lock !== previousLock, `the start did not take over the lock (still pid ${lock})`);
    const tree = await snapshot(proc);
    check(tree.length >= 3, `the supervisor's tree holds ${tree.length} process(es) (${describeAll(tree)}); expected the supervisor, the worker and the web`);
    d.log(`preflight:native: healthy: ${describeAll(tree)}`);
    return { proc, tree, lock };
  }

  /** The stop command, then: exit 0, the tree gone, the lock released, and on Windows the supervisor's own exit 0. */
  async function stopAndVerify({ proc, tree, lock }) {
    const stopped = await d.stop();
    check(stopped.code === 0 && stopped.output.includes('AIM stopped'), `node start.mjs stop exited ${stopped.code}: ${stopped.output.trim()}`);
    const left = await goneWithin(tree, STOP_GONE_LIMIT_MS);
    check(left.length === 0, `after the stop command ${describeAll(left)} still run(s)`);
    const result = await endedWithin(proc, STOP_GONE_LIMIT_MS);
    open.delete(proc);
    check(result !== undefined, 'the supervisor did not end after the stop command');
    // Off Windows the supervisor's own exit code after a stop is non-zero by today's rule for a worker that exits without a forwarded signal.
    if (d.platform === 'win32') check(result.code === 0, `the supervisor ended with ${JSON.stringify(result)} after the stop command, not 0`);
    const held = await d.readLockPid();
    check(held === undefined || !d.pidAlive(held), `the lock is still held by pid ${held}`);
    previousLock = lock;
    d.log(`preflight:native: stop ok: exit 0, "AIM stopped", nothing left, lock released`);
  }

  /** One hard end: nothing may be running within KILL_LIMIT_MS (or, for the measured shape, the survivors are reported and ended). */
  async function hardEnd(shape) {
    const started = await startAim(`before the kill of the ${shape}`);
    const { proc, tree, lock } = started;
    const pid = killTarget(shape, { tree, supervisorPid: proc.pid, lockPid: lock });
    check(pid !== undefined, `no ${shape} process to end in ${describeAll(tree)}`);
    const killedAt = d.now();
    await d.kill(pid);
    const left = await goneWithin(tree, KILL_LIMIT_MS);
    const took = ((d.now() - killedAt) / 1000).toFixed(1);
    if (mustLeaveNothing(d.platform, shape)) {
      check(left.length === 0, `after the end of the ${shape} (pid ${pid}) ${describeAll(left)} still run(s) after ${took} s`);
      d.log(`preflight:native: the ${shape} ended hard: nothing left after ${took} s`);
    } else {
      d.log(`preflight:native: FINDING: the ${shape} ended hard on ${d.platform}: ${left.length} process(es) still run after ${took} s (${describeAll(left)}); nothing ends them off Windows but the container's init`);
      for (const p of left) await d.endTree(p.pid); // NOSONAR S9382: a handful of processes, ended one by one
    }
    await endedWithin(proc, KILL_LIMIT_MS);
    open.delete(proc);
    previousLock = lock;
  }

  let failure;
  try {
    d.log('preflight:native: building the folder');
    await d.build();
    d.prepare();

    const first = await startAim('the first start');
    const smoked = await d.smoke();
    check(smoked === 0, `the smoke test exited ${smoked}`);
    first.tree = await snapshot(first.proc);
    await stopAndVerify(first);

    for (const shape of killShapes(d.platform)) await hardEnd(shape); // NOSONAR S9382: each end needs the last one's recovery

    await stopAndVerify(await startAim('the recovery after the last hard end'));
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
    d.log(`preflight:native: FAILED: ${failure}`);
    d.showAimLog();
  } finally {
    // Whatever happened: the stop command for a supervisor still up, then every process ever seen below one, then the folders.
    for (const proc of open) {
      if (proc.result === undefined) await d.stop().catch(() => undefined); // NOSONAR S9382: at most one running AIM
    }
    const leftovers = await cleanup();
    if (leftovers > 0) failure ??= `${leftovers} process(es) of AIM were still running at the end of the run and were ended`;
    d.cleanupFolders();
  }

  async function cleanup() {
    const alive = survivors([...known.values()], await d.list().catch(() => []));
    for (const p of alive) await d.endTree(p.pid); // NOSONAR S9382: each end is a taskkill or a signal; the order does not matter, the count does
    return alive.length;
  }

  const minutes = ((d.now() - startedAt) / 60_000).toFixed(1);
  d.log(failure === undefined ? `preflight:native PASSED in ${minutes} min` : `preflight:native FAILED in ${minutes} min`);
  return failure === undefined ? 0 : 1;
}

// ── The real world ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Runs a program from its absolute path with an argument array; resolves with its stdout. */
function execText(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

/** True when `pid` exists (signal 0). */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** One probe of the web's health route: true for a 200. */
async function probe(url) {
  try {
    return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(3000) })).status === 200;
  } catch {
    return false;
  }
}

/** Wires `runNative` to this machine: a temp workspace, real processes, the real build. */
export async function main() {
  const platform = process.platform;
  const [port, workerPort] = await freePorts(2);
  const url = `http://127.0.0.1:${port}`;
  const appDir = path.join(ROOT, 'dist', 'aim');
  const { run, exitCode } = runner(ROOT, process.env);
  let work;
  let logFd;
  let interrupted = false;
  // A Ctrl+C or a SIGTERM ends the run at its next wait, through the same clean-up as a failed step. (The smoke and the build share the console and end themselves.)
  for (const signal of platform === 'win32' ? ['SIGINT', 'SIGBREAK', 'SIGTERM'] : ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      interrupted = true;
    });
  }
  const logFile = () => path.join(work, 'aim.log');
  const env = () =>
    nativeEnv({
      base: process.env,
      configDir: path.join(work, 'config'),
      importDir: path.join(work, 'import'),
      fakeDir: path.join(work, 'fake'),
      cardsDir: path.join(ROOT, 'test', 'fixtures', 'cards'),
      port,
      workerPort,
    });
  const deps = {
    platform,
    interrupted: () => interrupted,
    log: (line) => console.log(line),
    now: () => Date.now(),
    sleep: (ms) => sleepMs(ms),
    async build() {
      const cards = await exitCode(process.execPath, [path.join(ROOT, 'scripts', 'make-fixture-cards.mjs')]);
      if (cards !== 0) throw new Error(`make-fixture-cards exited ${cards}`);
      await buildApp({ root: ROOT, out: appDir, platform });
    },
    prepare() {
      work = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'aim-native-'));
      for (const name of ['config', 'import', 'fake']) mkdirSync(path.join(work, name), { recursive: true });
      mkdirSync(path.join(work, 'config', 'plugins'));
      copyFileSync(path.join(ROOT, 'apps', 'worker', 'test', 'fixtures', 'plugins', 'proxy-transform.mjs'), path.join(work, 'config', 'plugins', 'proxy-transform.mjs'));
      logFd = openSync(logFile(), 'a');
    },
    start() {
      const child = spawn(process.execPath, [path.join(appDir, 'start.mjs')], { cwd: appDir, env: env(), stdio: ['ignore', logFd, logFd], windowsHide: true });
      const proc = { pid: child.pid, result: undefined };
      child.on('exit', (code, signal) => {
        proc.result = { code, signal };
      });
      child.on('error', (err) => {
        proc.result = { code: null, signal: null, error: err.message };
      });
      return proc;
    },
    healthy: () => probe(url),
    smoke: () =>
      exitCode(process.execPath, [path.join(ROOT, 'scripts', 'smoke.mjs')], {
        env: { SMOKE_URL: url, SMOKE_EXPORT_ROOT: path.join(work, 'import'), SMOKE_IMPORT_DIR: path.join(work, 'import'), SMOKE_NATIVE: '1' },
      }),
    async stop() {
      const { code, output } = await run(process.execPath, [path.join(appDir, 'start.mjs'), 'stop'], { env: env(), capture: true });
      return { code, output };
    },
    list: () => listProcesses(platform, process.env, { run: execText, readdir, readFile: (file) => readFile(file, 'utf8') }),
    async readLockPid() {
      try {
        return lockPidOf(await readFile(path.join(work, 'config', 'aim.lock'), 'utf8'));
      } catch {
        return undefined;
      }
    },
    pidAlive,
    async kill(pid) {
      if (platform === 'win32') await execText(systemTool(process.env, 'taskkill.exe'), ['/PID', String(pid), '/F']);
      else process.kill(pid, 'SIGKILL');
    },
    endTree: (pid) => endTree(pid, { platform, grace: false }),
    showAimLog() {
      try {
        const lines = readFileSync(logFile(), 'utf8').split('\n');
        console.log(`--- the last ${Math.min(lines.length, 80)} lines of AIM's log ---\n${lines.slice(-80).join('\n')}\n---`);
      } catch {
        console.log('(AIM wrote no log)');
      }
    },
    cleanupFolders() {
      if (logFd !== undefined) closeSync(logFd);
      if (work !== undefined) rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
  return runNative(deps);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
