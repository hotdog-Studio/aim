#!/usr/bin/env node
// `corepack pnpm dev` (D23, G-003): the worker (`node --watch`, restarted when its source changes) and the web app
// (`next dev`) side by side, with a throwaway config folder and a folder of fake devices under `.aim/dev/` so a
// checkout runs without Docker, cards or `/config`. It is the container supervisor (scripts/start.mjs) with the
// development commands: the first command is the worker (its end ends the run), the second is the web app, started
// again if it dies. Ctrl-C (SIGINT) and SIGTERM stop both and the run ends 0 when they stopped cleanly (on Windows a stop is a kill, and a child that was
// asked to stop counts as clean).
//
//   corepack pnpm dev                  # web on http://localhost:3000, worker on 127.0.0.1:8001
//   PORT=3100 corepack pnpm dev        # another web port (Next reads PORT)
//   AIM_DEV_CMDS='[{"argv":["node","a.mjs"]},{"argv":["node","b.mjs"]}]' node scripts/dev.mjs
//
// Each AIM_* variable below keeps the value you set; only the ones you leave out get a default under `.aim/dev/`
// (gitignored): AIM_CONFIG_DIR (the database, settings and worker token), AIM_FAKE_DEVICES (every subfolder is a
// plugged-in card) and AIM_ALLOWED_ROOTS (the folders the directory picker offers; put a Folder destination's root
// there). AIM_DEV_CMDS (the commands, as a JSON list of `{argv, cwd?}`) and AIM_DEV_KILL_AFTER_MS (the SIGKILL delay)
// exist for the script's own tests (scripts/dev.test.mjs).
import { spawn } from 'node:child_process';
import console from 'node:console';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { createSupervisor, endChild, envMs } from './start.mjs';

const ROOT = resolve(import.meta.dirname, '..');
/** How long a stop waits before it kills what is left. Next dev and `node --watch` stop at once; this is a backstop. */
const KILL_AFTER_MS = 10_000;

/**
 * The variables a development run needs, each only when `env` does not set it: the config folder, the fake devices
 * folder and the directory picker's roots, all under `<root>/.aim/dev/`. Returns the values to add to the environment.
 */
export function devDefaults(env, root = ROOT) {
  const base = join(root, '.aim', 'dev');
  const defaults = {
    AIM_CONFIG_DIR: join(base, 'config'),
    AIM_FAKE_DEVICES: join(base, 'devices'),
    AIM_ALLOWED_ROOTS: join(base, 'import'),
  };
  return Object.fromEntries(Object.entries(defaults).filter(([name]) => env[name] === undefined || env[name] === ''));
}

/** Makes the folders `defaults` names (the ones `devDefaults` chose), and nothing else. */
export function makeDefaultDirs(defaults) {
  for (const dir of Object.values(defaults)) mkdirSync(dir, { recursive: true });
}

/**
 * The worker's command, then the web app's: `{argv, cwd}` each, as `pnpm --filter @aim/worker dev` and
 * `pnpm --filter @aim/web dev` ran them (`node --watch src/main.ts` in apps/worker, `next dev` in apps/web), without a
 * package manager in between, so pnpm need not be on the PATH and a signal reaches the process itself.
 */
export function devCommands(root = ROOT) {
  const next = createRequire(join(root, 'apps', 'web', 'package.json')).resolve('next/dist/bin/next');
  return [
    { argv: [process.execPath, '--watch', 'src/main.ts'], cwd: join(root, 'apps', 'worker') },
    { argv: [process.execPath, next, 'dev'], cwd: join(root, 'apps', 'web') },
  ];
}

/** The commands `AIM_DEV_CMDS` gives, else the development ones. */
function commandsFrom(env, root) {
  return env.AIM_DEV_CMDS ? JSON.parse(env.AIM_DEV_CMDS) : devCommands(root);
}

/**
 * Starts `argv` in `cwd` and returns what the supervisor needs of it: `on` and `kill`. On Windows `kill` ends the whole
 * tree (`node --watch` runs the worker as a child, and a plain kill would leave it holding port 8001) through the scripts' one
 * tree killer (`endChild` in start.mjs); elsewhere it sends the signal, which `node --watch` and `next dev` pass on and exit for.
 */
export function launch({ argv: [command, ...args], cwd }, env, platform, end = endChild) {
  const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
  const handle = new EventEmitter();
  child.on('error', (err) => handle.emit('error', err));
  // taskkill /F ends a process with code 1, which is not a failure of the run: a child that was asked to stop reports 0.
  let stopping = false;
  // The kill is a process of its own now (taskkill, which `spawnSync` used to wait for): the child's `exit` reaches the supervisor, and
  // so the run's own exit, only once the tree killer has finished, so nothing of the tree is still being ended when the run is over.
  let ending = Promise.resolve();
  child.on('exit', (code, signal) => {
    // A listener that throws is the supervisor's error to hear, not a rejection nobody awaits.
    ending.then(() => handle.emit('exit', stopping ? 0 : code, signal)).catch((err) => handle.emit('error', err));
  });
  handle.kill = (signal) => {
    if (platform === 'win32') stopping = true;
    // A tree killer that failed has still finished (the real one reports its own failure and never rejects): the exit is forwarded either way.
    ending = Promise.all([ending, end(child, signal, platform)]).then(
      () => undefined,
      (err) => console.error(`dev: ending the process tree of pid ${child.pid} failed: ${err?.message ?? err}`),
    );
  };
  return handle;
}

if (import.meta.main) {
  const defaults = devDefaults(process.env);
  const env = { ...process.env, ...defaults };
  // Only the folders made up here: a folder you named yourself is yours to create.
  makeDefaultDirs(defaults);
  const commands = commandsFrom(env, ROOT);
  const byArgv = new Map(commands.map((command) => [command.argv, command]));
  const [workerCmd, ...webCmds] = commands.map((command) => command.argv);
  console.error(
    `dev: config ${env.AIM_CONFIG_DIR}; fake devices ${env.AIM_FAKE_DEVICES} (a folder with a DCIM folder inside is a card); ` +
      `allowed roots ${env.AIM_ALLOWED_ROOTS} (a Folder destination's root goes here); Ctrl-C stops both`,
  );

  const supervisor = createSupervisor({
    spawnChild: (argv) => launch(byArgv.get(argv), env, process.platform),
    now: () => performance.now(),
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    log: (line) => console.error(line),
    exit: (code) => process.exit(code),
    killAfterMs: envMs(process.env, 'AIM_DEV_KILL_AFTER_MS', KILL_AFTER_MS, (line) => console.warn(line)),
    backoffMs: 1000,
    backoffMaxMs: 30_000,
    stableMs: 60_000,
  });
  supervisor.start(workerCmd, webCmds);

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => supervisor.forward(signal, 128 + constants.signals[signal]));
  }
}
