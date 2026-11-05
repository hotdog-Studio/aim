#!/usr/bin/env node
// The container's supervisor (spec: tini runs it as `node start.mjs` in /app). Starts the worker
// and the Next server side by side and forwards SIGTERM/SIGINT to both. When either one exits it
// stops the other (SIGTERM, then SIGKILL after 38 s: past the worker's 30 s grace, the 5 s its
// notifications get after a forced fail and its close) and exits with the first non-zero code, or
// 1, so Docker's restart policy brings the pair back. After a forwarded signal it exits 0 when both
// stopped cleanly.
//
//   node start.mjs                                        # in the image
//   AIM_START_CMDS='[["node","a.mjs"],["node","b.mjs"]]' node scripts/start.mjs
//
// AIM_START_CMDS (the commands) and AIM_START_KILL_AFTER_MS (the SIGKILL delay) exist for the
// supervisor's own tests (scripts/start.test.mjs); the image sets neither.
import { spawn } from 'node:child_process';
import console from 'node:console';
import { constants } from 'node:os';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';

const KILL_AFTER_MS = Number(process.env.AIM_START_KILL_AFTER_MS) || 38_000;
// Relative to this file's directory: /app in the image.
const DEFAULT_CMDS = [
  ['node', 'worker/dist/main.mjs'],
  ['node', 'web/apps/web/server.js'],
];

const cmds = process.env.AIM_START_CMDS ? JSON.parse(process.env.AIM_START_CMDS) : DEFAULT_CMDS;

// The web only logs this on its first request (R47); the container log should show it at start.
if (process.env.AIM_AUTH === 'off' || process.env.AIM_USERNAME === '') {
  console.warn('Login is disabled (AIM_AUTH=off or an empty AIM_USERNAME): every request runs as an anonymous user');
}

const running = new Set();
const exitCodes = [];
// 128 + the number of each signal forwarded: the Next server exits with it after its own cleanup
// (143 for SIGTERM), so after that signal it is a clean stop like 0.
const forwardedCodes = new Set();
let killTimer;

const stoppedCleanly = (code) => code === 0 || forwardedCodes.has(code);

/** Sends `signal` to every child still running; the first call arms the SIGKILL escalation. */
function stopAll(signal) {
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

for (const argv of cmds) {
  const [command, ...args] = argv;
  const child = spawn(command, args, { cwd: import.meta.dirname, stdio: 'inherit' });
  running.add(child);
  let ended = false;
  const onEnd = (code, how) => {
    if (ended) return;
    ended = true;
    running.delete(child);
    exitCodes.push(code);
    if (running.size === 0) {
      finish();
    } else if (killTimer === undefined) {
      // The first to end on its own: nothing is stopping the rest yet.
      console.error(`start: ${argv.join(' ')} ${how}; stopping the rest`);
      stopAll('SIGTERM');
    }
  };
  child.on('error', (err) => onEnd(1, `could not start (${err.message})`));
  child.on('exit', (code, signal) => onEnd(code, code === null ? `was killed by ${signal}` : `exited with ${code}`));
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    forwardedCodes.add(128 + constants.signals[signal]);
    stopAll(signal);
  });
}
