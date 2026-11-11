#!/usr/bin/env node
// The local twin of the Jenkins 'Build image', 'Run E2E Tests' and 'Report E2E Tests' stages (R153,
// R186): makes sure the fixture cards exist, builds the image as `aim`, starts the e2e stack
// (docker-compose.e2e.yml) from an empty ./e2e and runs scripts/smoke.mjs against it; then resets
// the stack (down -v, ./e2e/config and ./e2e/fake emptied, up again: the smoke left its user and its
// card behind) and runs the Cypress e2e suite through scripts/cypress.mjs. Whatever happened, both
// stacks' logs (results/e2e-smoke-stack.log, results/e2e-stack.log) and a listing of ./e2e/import
// (results/e2e-import.txt) are kept, the stack comes down and ./e2e is emptied. The stack
// publishes an ephemeral port, read back after each `up`, so nothing else on 8000 gets in the way.
// ./e2e/drop, the stack's read-only drop folder, is made before every `up` (R290): the Cypress
// tasks write it as this user. Exits with the failing step's code. Needs Docker.
//
//   corepack pnpm preflight:image
import console from 'node:console';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { runner } from './run.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const RESULTS = path.join(ROOT, 'results');
const E2E = path.join(ROOT, 'e2e');
const IMAGE = 'aim';
const COMPOSE = ['compose', '-f', 'docker-compose.e2e.yml', '-p', 'aim-e2e'];
// Host port 0: Docker picks a free one (docker-compose.e2e.yml reads AIM_E2E_PORT).
const STACK_ENV = { ...process.env, AIM_E2E_PORT: '0' };
const BUILD = ['build', '-t', IMAGE, '--build-arg', 'APP_VERSION=dev', '--build-arg', 'NEXT_PUBLIC_APP_VERSION=dev', '.'];
const DOWN = [...COMPOSE, 'down', '-v', '--remove-orphans'];
const LOGS = [...COMPOSE, 'logs', '--no-color'];
// ./e2e outlives `down -v` (bind mounts) and /setup needs an empty config. Cleared and listed
// through the image because on Linux the container left it root-owned.
const clearE2e = (...dirs) => [
  'run', '--rm', '--entrypoint', 'rm', '-v', `${E2E}:/e2e`, IMAGE, '-rf', ...dirs.map((d) => `/e2e/${d}`),
];
const LIST_IMPORT = ['run', '--rm', '--entrypoint', 'ls', '-v', `${E2E}:/e2e:ro`, IMAGE, '-lR', '/e2e/import'];

// Commands run from the repo root with the stack's environment.
const { run, exitCode } = runner(ROOT, STACK_ENV);

/**
 * ./e2e/drop, the stack's read-only drop folder, made as this user (R290): Docker makes a missing
 * bind source itself, owned by root on Linux, where the Cypress tasks could not write to it. So it
 * comes before the first bind of ./e2e (a missing ./e2e would be made root-owned too) and before
 * every `up`, after the clears that empty it.
 */
const makeDropDir = () => mkdirSync(path.join(E2E, 'drop'), { recursive: true });

/** The drop folder made, then `up --wait`, then the stack's URL on the port Docker picked. */
async function up() {
  makeDropDir();
  const code = await exitCode('docker', [...COMPOSE, 'up', '-d', '--wait']);
  if (code !== 0) return { code };
  const { code: portCode, output } = await run('docker', [...COMPOSE, 'port', 'aim', '8000'], { capture: true });
  return portCode === 0 && output !== '' ? { code: 0, url: `http://${output}` } : { code: portCode || 1 };
}

/** Up and the smoke test; the stack's log goes to results/ before the reset below takes it away. */
async function smoke() {
  const { code, url } = await up();
  const smoked =
    code === 0 ? await exitCode(process.execPath, ['scripts/smoke.mjs'], { env: { SMOKE_URL: url, SMOKE_IMAGE: IMAGE } }) : code;
  await exitCode('docker', LOGS, { toFile: path.join(RESULTS, 'e2e-smoke-stack.log') });
  return smoked;
}

/**
 * The smoke left its user in ./e2e/config (setup then answers 409) and its card in ./e2e/fake:
 * Cypress gets a fresh stack.
 */
async function cypress() {
  let code = await exitCode('docker', DOWN);
  if (code === 0) code = await exitCode('docker', clearE2e('config', 'fake'));
  if (code !== 0) return code;
  const started = await up();
  if (started.code !== 0) return started.code;
  return exitCode(process.execPath, ['scripts/cypress.mjs', 'e2e'], { env: { CYPRESS_BASE_URL: started.url } });
}

/**
 * What the Report stage keeps, whatever happened: the stack's log, the exported tree; then down, ./e2e emptied.
 * Answers the exit code of that last down and clear: a stack left up or a root-owned ./e2e would break the
 * next run, so a run whose suites passed but whose clean-up failed is no PASSED (SW-A-19).
 */
async function report(failed) {
  await exitCode('docker', LOGS, { toFile: path.join(RESULTS, 'e2e-stack.log') });
  if (failed) await exitCode('docker', [...LOGS, '--tail', '200']);
  await exitCode('docker', LIST_IMPORT, { toFile: path.join(RESULTS, 'e2e-import.txt') });
  const down = await exitCode('docker', DOWN);
  const cleared = await exitCode('docker', clearE2e('config', 'fake', 'import', 'drop', 'camera'));
  return down || cleared;
}

async function preflight() {
  mkdirSync(RESULTS, { recursive: true });
  makeDropDir();
  let code = await exitCode(process.execPath, ['scripts/make-fixture-cards.mjs']);
  if (code === 0) code = await exitCode('docker', BUILD);
  if (code !== 0) return code;
  await exitCode('docker', DOWN); // a stack left over from an interrupted run; nothing to stop is fine
  // A folder an interrupted run left in ./e2e/drop would import during the smoke; up() makes it again.
  code = await exitCode('docker', clearE2e('config', 'fake', 'import', 'drop', 'camera'));
  if (code !== 0) return code;
  code = await smoke();
  if (code === 0) code = await cypress();
  const cleanup = await report(code !== 0);
  if (code === 0 && cleanup !== 0) console.log('preflight:image: the suites passed, but the final down or clear of ./e2e failed');
  return code || cleanup;
}

const code = await preflight();
console.log(code === 0 ? 'preflight:image PASSED' : `preflight:image FAILED with exit ${code}`);
process.exitCode = code;
