#!/usr/bin/env node
// The local twin of the Jenkins 'Build image' and 'Run E2E Tests' stages (R153): makes sure the
// fixture cards exist, builds the image as `aim`, starts the e2e stack (docker-compose.e2e.yml)
// from an empty ./e2e, runs scripts/smoke.mjs against it and always takes the stack down again,
// printing its log first when something failed. Exits with the failing step's code. Needs Docker.
//
//   corepack pnpm preflight:image
import { spawn } from 'node:child_process';
import console from 'node:console';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.join(import.meta.dirname, '..');
const IMAGE = 'aim';
const COMPOSE = ['compose', '-f', 'docker-compose.e2e.yml', '-p', 'aim-e2e'];
const BUILD = ['build', '-t', IMAGE, '--build-arg', 'APP_VERSION=dev', '--build-arg', 'NEXT_PUBLIC_APP_VERSION=dev', '.'];
const DOWN = [...COMPOSE, 'down', '-v', '--remove-orphans'];
// ./e2e outlives `down -v` (bind mounts) and /setup needs an empty config. Cleared through the image
// because on Linux the container left it root-owned.
const CLEAR_E2E = [
  'run', '--rm', '--entrypoint', 'rm', '-v', `${path.join(ROOT, 'e2e')}:/e2e`, IMAGE,
  '-rf', '/e2e/config', '/e2e/fake', '/e2e/import',
];

/** Runs a command from the repo root with inherited stdio; resolves with its exit code (1 if it could not start). */
function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: 'inherit' });
    child.on('error', (err) => {
      console.error(`${command} could not start: ${err.message}`);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

/** Up, smoke test, and down whatever happened; the stack's log is shown before a failed run's down. */
async function smokeTheStack() {
  let code = 1;
  try {
    code = await run('docker', [...COMPOSE, 'up', '-d', '--wait']);
    if (code === 0) code = await run(process.execPath, ['scripts/smoke.mjs']);
  } finally {
    if (code !== 0) await run('docker', [...COMPOSE, 'logs', '--no-color', '--tail', '200']);
    await run('docker', DOWN);
  }
  return code;
}

async function preflight() {
  let code = await run(process.execPath, ['scripts/make-fixture-cards.mjs']);
  if (code === 0) code = await run('docker', BUILD);
  if (code !== 0) return code;
  await run('docker', DOWN); // a stack left over from an interrupted run; nothing to stop is fine
  code = await run('docker', CLEAR_E2E);
  return code === 0 ? smokeTheStack() : code;
}

const code = await preflight();
console.log(code === 0 ? 'preflight:image PASSED' : `preflight:image FAILED with exit ${code}`);
process.exitCode = code;
