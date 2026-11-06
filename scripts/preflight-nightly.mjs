#!/usr/bin/env node
// The local twin of Jenkinsfile.nightly (plan Task 60): makes sure the fixture cards exist, builds
// the image as `aim`, then runs each lane asked for (both by default) on a stack of its own, started
// from an empty ./e2e. Whatever happened, the stack's log (results/nightly-<lane>-stack.log) and a
// listing of ./e2e/import (results/nightly-<lane>-import.txt) are kept, the stack comes down with
// its volumes and ./e2e is emptied. Every stack publishes ephemeral ports, read back after `up`.
// - immich: docker-compose.e2e.yml + docker-compose.e2e.immich.yml (a real Immich v3.3.5 and an
//   ntfy server; R194, R195), then cypress/e2e/nightly/immich.cy.ts with their URLs.
// - loop (R197): Task 59's loop-image suite (scripts/preflight-loop.mjs, which also builds the
//   helper's image), then docker-compose.e2e.yml + docker-compose.e2e.loop.yml (the image privileged
//   with AIM_ALLOW_LOOP=1 and no fake devices, a helper plugging a FAT32 card image in as a loop
//   device) and cypress/e2e/nightly/loop-import.cy.ts. It needs a Docker host that allows
//   --privileged; AIM_LOOP_SKIP reaches the suite (a kernel without exfat or ntfs3, R191).
// Both parts of a lane and both lanes run whatever the one before did; the exit code is the first
// failing step's. Needs Docker.
//
//   corepack pnpm preflight:nightly                                   # both lanes
//   corepack pnpm preflight:nightly immich
//   AIM_LOOP_SKIP=exfat,ntfs corepack pnpm preflight:nightly loop     # on Docker Desktop's kernel
import console from 'node:console';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { runner } from './run.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const RESULTS = path.join(ROOT, 'results');
const E2E = path.join(ROOT, 'e2e');
const IMAGE = 'aim';
// Host port 0: Docker picks a free one for each service it publishes.
const STACK_ENV = { ...process.env, AIM_E2E_PORT: '0', AIM_E2E_IMMICH_PORT: '0', AIM_E2E_NTFY_PORT: '0' };
const VERSION_ARGS = ['--build-arg', 'APP_VERSION=dev', '--build-arg', 'NEXT_PUBLIC_APP_VERSION=dev'];
const BUILD = ['build', '-t', IMAGE, ...VERSION_ARGS, '.'];
// ./e2e outlives `down -v` (bind mounts) and /setup needs an empty config. Cleared and listed
// through the image because on Linux the container left it root-owned.
const E2E_DIRS = ['/e2e/config', '/e2e/fake', '/e2e/import', '/e2e/drop'];
const CLEAR_E2E = ['run', '--rm', '--entrypoint', 'rm', '-v', `${E2E}:/e2e`, IMAGE, '-rf', ...E2E_DIRS];
const LIST_IMPORT = ['run', '--rm', '--entrypoint', 'ls', '-v', `${E2E}:/e2e:ro`, IMAGE, '-lR', '/e2e/import'];

/**
 * ./e2e/drop, the stacks' read-only drop folder, made as this user (R290): before the first bind of
 * ./e2e, which Docker would otherwise make root-owned when it is missing, and again after the clear.
 */
const makeDropDir = () => mkdirSync(path.join(E2E, 'drop'), { recursive: true });

/**
 * Each lane: its compose files and project (also the stack's name for the specs' docker calls,
 * AIM_E2E_ALIAS), the suite run before its stack if any, its spec, and the services besides `aim`
 * the spec dials, by the env var cypress.config.ts reads their URL from.
 */
const LANES = {
  immich: {
    files: ['docker-compose.e2e.yml', 'docker-compose.e2e.immich.yml'],
    project: 'aim-nightly',
    spec: 'cypress/e2e/nightly/immich.cy.ts',
    dials: { AIM_E2E_IMMICH_URL: ['e2e-immich', '2283'], AIM_E2E_NTFY_URL: ['e2e-ntfy', '80'] },
  },
  loop: {
    files: ['docker-compose.e2e.yml', 'docker-compose.e2e.loop.yml'],
    project: 'aim-nightly-loop',
    suite: 'scripts/preflight-loop.mjs',
    spec: 'cypress/e2e/nightly/loop-import.cy.ts',
    dials: {},
  },
};

// Commands run from the repo root with the stacks' environment.
const { run, exitCode } = runner(ROOT, STACK_ENV);

/** The URL at which this machine reaches `service`'s `port` of the stack. */
async function urlOf(compose, service, port) {
  const { code, output } = await run('docker', [...compose, 'port', service, port], { capture: true });
  return code === 0 && output !== '' ? `http://${output}` : undefined;
}

/** `up --wait` from an empty ./e2e, then the spec against the stack; the first failing step's code. */
async function flow(name, { project, spec, dials }, compose) {
  await exitCode('docker', [...compose, 'down', '-v', '--remove-orphans']); // a stack left over from an interrupted run
  makeDropDir();
  let code = await exitCode('docker', CLEAR_E2E);
  if (code === 0) makeDropDir();
  if (code === 0) code = await exitCode('docker', [...compose, 'up', '-d', '--wait']);
  if (code !== 0) return code;
  const urls = Object.entries({ CYPRESS_BASE_URL: ['aim', '8000'], ...dials }).map(async ([key, [service, port]]) => [
    key,
    await urlOf(compose, service, port),
  ]);
  const env = { AIM_E2E_NIGHTLY: '1', AIM_E2E_ALIAS: project, ...Object.fromEntries(await Promise.all(urls)) };
  const missing = Object.keys(env).filter((key) => env[key] === undefined);
  if (missing.length > 0) {
    console.error(`${name}: no published port for ${missing.join(', ')}`);
    return 1;
  }
  return exitCode(process.execPath, ['scripts/cypress.mjs', 'e2e', '--spec', spec], { env });
}

/** What Jenkins archives, whatever happened: the stack's log, the exported tree; then down -v, ./e2e emptied. */
async function report(name, compose, failed) {
  const logs = [...compose, 'logs', '--no-color'];
  await exitCode('docker', logs, { toFile: path.join(RESULTS, `nightly-${name}-stack.log`) });
  if (failed) await exitCode('docker', [...logs, '--tail', '200']);
  await exitCode('docker', LIST_IMPORT, { toFile: path.join(RESULTS, `nightly-${name}-import.txt`) });
  await exitCode('docker', [...compose, 'down', '-v', '--remove-orphans']);
  await exitCode('docker', CLEAR_E2E);
}

async function lane(name) {
  const config = LANES[name];
  const compose = ['compose', ...config.files.flatMap((file) => ['-f', file]), '-p', config.project];
  const suite = config.suite === undefined ? 0 : await exitCode(process.execPath, [config.suite]);
  const flowed = await flow(name, config, compose);
  await report(name, compose, flowed !== 0);
  console.log(`preflight:nightly ${name}: ${suite === 0 && flowed === 0 ? 'PASSED' : 'FAILED'}`);
  return suite || flowed;
}

/**
 * The lanes one after the other, each whatever the one before did; the first failing code.
 * Recursive, not a loop of awaits.
 */
async function lanes([name, ...rest], code = 0) {
  if (name === undefined) return code;
  const laneCode = await lane(name);
  return lanes(rest, code || laneCode);
}

async function preflight(names) {
  mkdirSync(RESULTS, { recursive: true });
  let code = await exitCode(process.execPath, ['scripts/make-fixture-cards.mjs']);
  if (code === 0) code = await exitCode('docker', BUILD);
  return code === 0 ? lanes(names) : code;
}

const asked = process.argv.slice(2);
const unknown = asked.filter((name) => !Object.hasOwn(LANES, name));
let code = 2;
if (unknown.length > 0) {
  const choices = Object.keys(LANES).map((name) => `[${name}]`).join(' ');
  console.error(`usage: node scripts/preflight-nightly.mjs ${choices}; unknown: ${unknown.join(', ')}`);
} else {
  code = await preflight(asked.length > 0 ? asked : Object.keys(LANES));
  console.log(code === 0 ? 'preflight:nightly PASSED' : `preflight:nightly FAILED with exit ${code}`);
}
process.exitCode = code;
