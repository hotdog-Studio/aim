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
//   node start.mjs                                        # in the image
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
// has to stay in this one file because the image copies start.mjs alone.
import { spawn } from 'node:child_process';
import console from 'node:console';
import { constants } from 'node:os';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';

/** The longest delay setTimeout takes: a larger one fires after 1 ms, which would be a tight crash loop. */
const MAX_TIMER_MS = 2 ** 31 - 1;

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

/**
 * The supervisor. `spawnChild(argv)` returns an emitter with `kill(signal)` and 'error'/'exit' events;
 * `now()` is a monotonic clock in ms; `setTimer`/`clearTimer` are setTimeout and clearTimeout; `log` writes
 * a line to stderr; `exit(code)` ends the process. Returns `{ start, forward }`.
 */
export function createSupervisor({ spawnChild, now, setTimer, clearTimer, log, exit, killAfterMs, backoffMs, backoffMaxMs, stableMs }) {
  const running = new Set();
  /** The restarts waiting out their delay. */
  const restarts = new Set();
  const exitCodes = [];
  // 128 + the number of each signal forwarded: the Next server exits with it after its own cleanup
  // (143 for SIGTERM), so after that signal it is a clean stop like 0.
  const forwardedCodes = new Set();
  let killTimer;

  const stoppedCleanly = (code) => code === 0 || forwardedCodes.has(code);

  function clearRestarts() {
    for (const timer of restarts) clearTimer(timer);
    restarts.clear();
  }

  /** Sends `signal` to every child still running; the first call arms the SIGKILL escalation. */
  function stopAll(signal) {
    clearRestarts();
    for (const child of running) child.kill(signal);
    killTimer ??= setTimer(() => {
      for (const child of running) child.kill('SIGKILL');
    }, killAfterMs);
  }

  /** 0 when a forwarded signal stopped every child cleanly; else the first failing exit code, or 1. */
  function finish() {
    clearTimer(killTimer);
    clearRestarts();
    if (forwardedCodes.size > 0 && exitCodes.every((code) => stoppedCleanly(code))) exit(0);
    else exit(exitCodes.find((code) => code !== null && !stoppedCleanly(code)) ?? 1);
  }

  /**
   * Starts `argv`. `onDeath(code, how, ranMs)` is called once when it ends on its own while nothing is
   * stopping the pair; an end during a stop is only recorded, and the last one finishes the supervisor.
   */
  function launch(argv, onDeath) {
    const startedAt = now();
    const child = spawnChild(argv);
    running.add(child);
    let ended = false;
    const onEnd = (code, how) => {
      if (ended) return;
      ended = true;
      running.delete(child);
      if (killTimer === undefined) {
        onDeath(code, how, now() - startedAt);
        return;
      }
      exitCodes.push(code);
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
    });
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
    });
  }

  return {
    start(workerCmd, webCmds) {
      startWorker(workerCmd);
      for (const argv of webCmds) startWeb(argv);
    },
    /** A SIGTERM or SIGINT came in; `code` is 128 + its number. */
    forward(signal, code) {
      forwardedCodes.add(code);
      stopAll(signal);
    },
  };
}

if (import.meta.main) {
  // Relative to this file's directory: /app in the image.
  const DEFAULT_CMDS = [
    ['node', 'worker/dist/main.mjs'],
    ['node', 'web/apps/web/server.js'],
  ];
  const cmds = process.env.AIM_START_CMDS ? JSON.parse(process.env.AIM_START_CMDS) : DEFAULT_CMDS;
  const [workerCmd, ...webCmds] = cmds;

  // The web only logs this on its first request (R47); the container log should show it at start.
  if (process.env.AIM_AUTH === 'off' || process.env.AIM_USERNAME === '') {
    console.warn('Login is disabled (AIM_AUTH=off or an empty AIM_USERNAME): every request runs as an anonymous user');
  }

  const ms = (name, fallback) => envMs(process.env, name, fallback, (line) => console.warn(line));
  const backoffMs = ms('AIM_START_WEB_BACKOFF_MS', 1000);
  const supervisor = createSupervisor({
    spawnChild: ([command, ...args]) => spawn(command, args, { cwd: import.meta.dirname, stdio: 'inherit' }),
    now: () => performance.now(),
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    log: (line) => console.error(line),
    exit: (code) => process.exit(code),
    killAfterMs: ms('AIM_START_KILL_AFTER_MS', 38_000),
    backoffMs,
    backoffMaxMs: Math.max(backoffMs, ms('AIM_START_WEB_BACKOFF_MAX_MS', 30_000)),
    stableMs: ms('AIM_START_WEB_STABLE_MS', 60_000),
  });
  supervisor.start(workerCmd, webCmds);

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => supervisor.forward(signal, 128 + constants.signals[signal]));
  }
}
