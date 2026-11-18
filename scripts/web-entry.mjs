#!/usr/bin/env node
// The web server's entry (design 6.2): the supervisor (scripts/start.mjs) starts the web as `node web-entry.mjs` on every platform, and this file sits
// beside it (build-app.mjs and the Dockerfile copy it). Off Windows the supervisor gives each child a pipe as its standard input, never writes to it, and sets
// `AIM_PARENT_WATCH=1`: the pipe ends when the supervisor dies, however it dies (even SIGKILL), and this process then exits, so a killed supervisor leaves no web
// holding the port. Without the variable (a start by hand, a test, Windows, where the job is the mechanism) nothing reads standard input and this file only
// loads Next's standalone server, `web/apps/web/server.js`, found from this file's own folder.
//
// This file is copied alone, like start.mjs: it imports nothing of the repository.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// `process` is the global, NOT `import process from 'node:process'`: that import reads every property of `process`, `stdin` among them, which creates the stream.
const { process } = globalThis;

/** Set by the supervisor for a child whose standard input is its pipe (scripts/start.mjs, `PARENT_WATCH_ENV`). */
const PARENT_WATCH_ENV = 'AIM_PARENT_WATCH';

/** The standalone server, relative to this file's folder (the build folder and the image both hold `web/` beside it). */
export const SERVER_FILE = join('web', 'apps', 'web', 'server.js');

/**
 * Calls `onEnd()` once when `input` ends, closes or fails (the supervisor that holds its other end is gone). The input is read and its data thrown away (a pipe
 * nobody reads would never report its end).
 */
export function watchInputEnd(input, onEnd) {
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    onEnd();
  };
  input.on('end', end);
  input.on('close', end);
  input.on('error', end);
  input.resume();
}

/** Whether the parent-death watch is on: `AIM_PARENT_WATCH` is exactly `1`. */
export const watchesParent = (env) => env[PARENT_WATCH_ENV] === '1';

/**
 * What this file does: watch the pipe when the variable says so, then load the server. `inputOf()` gives standard input and is called ONLY when the watch is on:
 * evaluating `process.stdin` creates the stream (on Windows it broke the worker's PowerShell reads), which a start without the variable must never do.
 * `load(file)` is the import, a test seam.
 */
export async function main({ env, dir, inputOf, exit, load }) {
  if (watchesParent(env)) watchInputEnd(inputOf(), () => exit(0));
  await load(join(dir, SERVER_FILE));
}

if (import.meta.main) {
  await main({
    env: process.env,
    dir: import.meta.dirname,
    inputOf: () => process.stdin,
    exit: (code) => process.exit(code),
    load: (file) => import(pathToFileURL(file).href),
  });
}
