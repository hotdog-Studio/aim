// The local runners' way to run a command (scripts/preflight-image.mjs, scripts/preflight-loop.mjs,
// scripts/preflight-nightly.mjs): from one directory, with one base environment, no shell between.
import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import console from 'node:console';
import { closeSync, openSync } from 'node:fs';
import process from 'node:process';

/**
 * `run` and `exitCode` for commands started in `cwd` with `baseEnv`. `run` resolves with the
 * command's exit code (1 if it could not start); its output goes to the terminal, or with `capture`
 * its stdout comes back as `output`, and with `toFile` both streams go to that file. `env` is laid
 * over `baseEnv`. `exitCode` resolves with the code alone. For a caller that pipes one command into
 * another or signals it, `start` hands back the child process itself; `runSync` waits for the command
 * and returns spawnSync's result, its output as text; it also takes `timeout` (milliseconds; a command still running then is killed and the
 * result's `error.code` is ETIMEDOUT). Both take `stdio` as spawn does. The third argument is for the tests: `{ spawn, spawnSync, log }`
 * replace child_process.spawn, child_process.spawnSync and console.error.
 */
export function runner(cwd, baseEnv, { spawn: spawnChild = spawn, spawnSync: spawnSyncChild = spawnSync, log = console.error } = {}) {
  const start = (command, args, { env = {}, stdio } = {}) =>
    spawnChild(command, args, { cwd, env: { ...baseEnv, ...env }, stdio });
  const runSync = (command, args, { env = {}, stdio, timeout } = {}) =>
    spawnSyncChild(command, args, { cwd, env: { ...baseEnv, ...env }, stdio, encoding: 'utf8', timeout });
  function run(command, args, { env = {}, capture = false, toFile } = {}) {
    return new Promise((resolve) => {
      const fd = toFile === undefined ? undefined : openSync(toFile, 'w');
      const out = capture ? 'pipe' : (fd ?? 'inherit');
      const child = start(command, args, { env, stdio: ['inherit', out, fd ?? 'inherit'] });
      const chunks = [];
      child.stdout?.on('data', (chunk) => chunks.push(chunk));
      // `error` and `exit` can both arrive for one child; the first settles it, so the file closes once (SW-A-11).
      let settled = false;
      const done = (code) => {
        if (settled) return;
        settled = true;
        if (fd !== undefined) closeSync(fd);
        resolve({ code, output: Buffer.concat(chunks).toString().trim() });
      };
      child.on('error', (err) => {
        log(`${command} could not start: ${err.message}`);
        done(1);
      });
      child.on('exit', (code) => done(code ?? 1));
    });
  }
  const exitCode = async (command, args, options) => (await run(command, args, options)).code;
  return { run, exitCode, start, runSync };
}

/** Commands that are `.cmd` shims on Windows, which Node will not start without cmd.exe. */
const WINDOWS_SHIMS = new Set(['corepack', 'pnpm', 'npm', 'npx']);

/**
 * `{ file, args }` for an argv array, with no shell string anywhere: on Windows a shim such as `corepack` goes through `cmd /d /s /c`,
 * so its arguments must hold no spaces or cmd metacharacters (ours are fixed script names and flags). Everything else starts directly.
 */
export function resolveCommand(argv, platform = process.platform, env = process.env) {
  const [first, ...rest] = argv;
  if (platform === 'win32' && WINDOWS_SHIMS.has(first)) return { file: env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', first, ...rest] };
  return { file: first, args: rest };
}
