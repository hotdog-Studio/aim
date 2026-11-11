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
import { spawn } from 'node:child_process';
import console from 'node:console';
import { constants } from 'node:os';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';

/** A positive whole number of milliseconds from the environment, else the default. */
function envMs(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

const KILL_AFTER_MS = Number(process.env.AIM_START_KILL_AFTER_MS) || 38_000;
const WEB_BACKOFF_MS = envMs('AIM_START_WEB_BACKOFF_MS', 1000);
const WEB_BACKOFF_MAX_MS = Math.max(WEB_BACKOFF_MS, envMs('AIM_START_WEB_BACKOFF_MAX_MS', 30_000));
const WEB_STABLE_MS = envMs('AIM_START_WEB_STABLE_MS', 60_000);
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

const running = new Set();
/** The restarts waiting out their delay. */
const restarts = new Set();
const exitCodes = [];
// 128 + the number of each signal forwarded: the Next server exits with it after its own cleanup
// (143 for SIGTERM), so after that signal it is a clean stop like 0.
const forwardedCodes = new Set();
let killTimer;

const stoppedCleanly = (code) => code === 0 || forwardedCodes.has(code);

/** Sends `signal` to every child still running; the first call arms the SIGKILL escalation. */
function stopAll(signal) {
  for (const timer of restarts) clearTimeout(timer);
  restarts.clear();
  for (const child of running) child.kill(signal);
  killTimer ??= setTimeout(() => {
    for (const child of running) child.kill('SIGKILL');
  }, KILL_AFTER_MS);
}

/** 0 when a forwarded signal stopped every child cleanly; else the first failing exit code, or 1. */
function finish() {
  clearTimeout(killTimer);
  if (forwardedCodes.size > 0 && exitCodes.every(stoppedCleanly)) process.exit(0);
  process.exit(exitCodes.find((code) => code !== null && !stoppedCleanly(code)) ?? 1);
}

/**
 * Starts `argv`. `onDeath(code, how, ranMs)` is called once when it ends on its own while nothing is
 * stopping the pair; an end during a stop is only recorded, and the last one finishes the supervisor.
 */
function launch(argv, onDeath) {
  const [command, ...args] = argv;
  const startedAt = Date.now();
  const child = spawn(command, args, { cwd: import.meta.dirname, stdio: 'inherit' });
  running.add(child);
  let ended = false;
  const onEnd = (code, how) => {
    if (ended) return;
    ended = true;
    running.delete(child);
    if (killTimer === undefined) {
      onDeath(code, how, Date.now() - startedAt);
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
    console.error(`start: ${argv.join(' ')} ${how}; stopping the rest`);
    stopAll('SIGTERM');
  });
}

/** A web that ends on its own comes back after `delayMs`; the next delay doubles up to the ceiling. */
function startWeb(argv, delayMs = WEB_BACKOFF_MS) {
  launch(argv, (_code, how, ranMs) => {
    const wait = ranMs >= WEB_STABLE_MS ? WEB_BACKOFF_MS : delayMs;
    console.error(`start: ${argv.join(' ')} ${how}; restarting in ${wait} ms`);
    const timer = setTimeout(() => {
      restarts.delete(timer);
      startWeb(argv, Math.min(wait * 2, WEB_BACKOFF_MAX_MS));
    }, wait);
    restarts.add(timer);
  });
}

startWorker(workerCmd);
for (const argv of webCmds) startWeb(argv);

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    forwardedCodes.add(128 + constants.signals[signal]);
    stopAll(signal);
  });
}
