// The local e2e runners' way to run a command (scripts/preflight-image.mjs, scripts/preflight-nightly.mjs):
// from one directory, with one base environment, no shell between.
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { closeSync, openSync } from 'node:fs';

/**
 * `run` and `exitCode` for commands started in `cwd` with `baseEnv`. `run` resolves with the
 * command's exit code (1 if it could not start); its output goes to the terminal, or with `capture`
 * its stdout comes back as `output`, and with `toFile` both streams go to that file. `env` is laid
 * over `baseEnv`. `exitCode` resolves with the code alone.
 */
export function runner(cwd, baseEnv) {
  function run(command, args, { env = {}, capture = false, toFile } = {}) {
    return new Promise((resolve) => {
      const fd = toFile === undefined ? undefined : openSync(toFile, 'w');
      const out = capture ? 'pipe' : (fd ?? 'inherit');
      const stdio = ['inherit', out, fd ?? 'inherit'];
      const child = spawn(command, args, { cwd, env: { ...baseEnv, ...env }, stdio });
      const chunks = [];
      child.stdout?.on('data', (chunk) => chunks.push(chunk));
      const done = (code) => {
        if (fd !== undefined) closeSync(fd);
        resolve({ code, output: Buffer.concat(chunks).toString().trim() });
      };
      child.on('error', (err) => {
        console.error(`${command} could not start: ${err.message}`);
        done(1);
      });
      child.on('exit', (code) => done(code ?? 1));
    });
  }
  const exitCode = async (command, args, options) => (await run(command, args, options)).code;
  return { run, exitCode };
}
