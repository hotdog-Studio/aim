#!/usr/bin/env node
// The local showcase (Task 180, D29/D36, D31, D32; SH-13): a screenshot of every state of every screen a stack can produce, in four looks
// (1280x800 and 375x812, light and dark; the base state of each page also at 320 px and 640x400), an index page to look through, and an
// informational diff against the previous run. By hand only: it is NEVER part of `preflight`, `preflight:linux`, `preflight:image` or any
// Jenkinsfile (D29/D36: "i never want to run it on jenkins"; scripts/showcase.test.mjs checks that).
//
//   corepack pnpm showcase                       # everything
//   corepack pnpm showcase --spec dashboard-cards,jobs   # only specs whose names contain one of these
//   corepack pnpm showcase --keep                # leave the stack up afterwards (http://127.0.0.1:8095)
//   corepack pnpm showcase --no-build            # use the image `aim-showcase` (or AIM_SHOWCASE_IMAGE) as it is
//   corepack pnpm showcase --no-visual-pass     # leave out the a11y suite's visual pass (a run with --spec leaves it out too)
//   corepack pnpm showcase --reuse --spec jobs   # run specs against the stack a --keep run left up (for writing specs)
//
// What it does: builds the image (cached), makes the card media, starts the demo stack with the test hooks on
// (docker-compose.demo.yml + docker-compose.demo.hooks.yml, project `aim-showcase`, its folders under ./e2e), runs the specs in
// apps/web/cypress/e2e/showcase in the local Chrome, writes results/showcase/<timestamp>/ (shots/, index.html, index.css, diff/, the
// stack's log) and keeps the last five runs. docs/testing.md has the details. Needs Node 24, Docker and Google Chrome.
import console from 'node:console';
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { runner } from './run.mjs';

export const ROOT = path.join(import.meta.dirname, '..');
export const RESULTS = path.join(ROOT, 'results', 'showcase');
/** How many runs `results/showcase` keeps (D32). */
export const KEEP_RUNS = 5;
export const PROJECT = 'aim-showcase';
export const COMPOSE_FILES = ['docker-compose.demo.yml', 'docker-compose.demo.hooks.yml'];
/** The folders the stack mounts (docker-compose.demo.hooks.yml), under ./e2e. */
export const STACK_DIRS = ['config', 'import', 'import/exists', 'drop', 'drop/inbox', 'drop/moved', 'reader', 'remote', 'camera'];
/** The ports on 127.0.0.1: AIM, the webhook sink and ntfy; off the demo's own (8090-8092) and the e2e stack's (8000). */
export const PORTS = { aim: 8095, sink: 8096, ntfy: 8097 };

/** `{ specs, keep, build }` from the command line; throws on an option it does not know. */
export function parseArgs(argv) {
  const out = { specs: [], keep: false, build: true, reuse: false, visualPass: true, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--keep') out.keep = true;
    else if (arg === '--no-build') out.build = false;
    else if (arg === '--no-visual-pass') out.visualPass = false;
    else if (arg === '--reuse') {
      out.reuse = true;
      out.keep = true;
    }
    else if (arg === '--help') out.help = true;
    else if (arg === '--spec') {
      i += 1;
      const value = argv[i];
      if (value === undefined || value.startsWith('--')) throw new Error('--spec needs spec names, comma separated');
      out.specs.push(...value.split(',').filter((s) => s !== ''));
    } else throw new Error(`Unknown option ${arg}`);
  }
  return out;
}

/** The run's folder name: the UTC time, `2026-11-11T12-30-05Z`, so runs sort by name. */
export function runName(date) {
  return `${date.toISOString().slice(0, 19).replaceAll(':', '-')}Z`;
}

/**
 * The instant the seeded history counts back from, and the browser's clock is frozen near: today 12:00 UTC. It moves with the day,
 * so a seed is always inside the worker's 90 days (Task 178) and a run on one day is repeatable.
 */
export function showcaseAt(date) {
  const at = new Date(date);
  at.setUTCHours(12, 0, 0, 0);
  return at.toISOString();
}

/** The run folders under `results`, oldest first (names that look like `runName`'s). */
export async function runsIn(results) {
  const names = await readdir(results).catch(() => []);
  return names.filter((n) => /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/.test(n)).toSorted();
}

/** Removes the oldest runs so `keep` remain; resolves with the names removed. */
export async function pruneRuns(results, keep = KEEP_RUNS) {
  const names = await runsIn(results);
  const drop = names.slice(0, Math.max(0, names.length - keep));
  await Promise.all(drop.map((n) => rm(path.join(results, n), { recursive: true, force: true })));
  return drop;
}

/** The docker compose arguments for the showcase stack. */
export const composeArgs = (...args) => ['compose', ...COMPOSE_FILES.flatMap((f) => ['-f', f]), '-p', PROJECT, ...args];

/** What the compose files read from the environment, and what the specs' tasks need. */
export function stackEnv(image, root = ROOT) {
  return {
    AIM_DEMO_IMAGE: image,
    AIM_DEMO_PORT: String(PORTS.aim),
    AIM_DEMO_SINK_PORT: String(PORTS.sink),
    AIM_DEMO_NTFY_PORT: String(PORTS.ntfy),
    AIM_DEMO_ROOT: root,
  };
}

/** The Cypress run's environment. */
export function cypressEnv({ runDir, at }) {
  return {
    AIM_E2E_SHOWCASE: '1',
    AIM_SHOWCASE_DIR: runDir,
    AIM_SHOWCASE_AT: at,
    AIM_E2E_ALIAS: PROJECT,
    CYPRESS_BASE_URL: `http://127.0.0.1:${PORTS.aim}`,
  };
}

/** The `cypress run` arguments: the local Chrome, the junit report beside the shots, the specs asked for (all when none). */
export function cypressArgs({ runDir, specs }) {
  const named = (s) => (s.endsWith('.cy.ts') ? s : `${s}.cy.ts`);
  const files = specs.map((s) => `cypress/e2e/showcase/${named(s)}`);
  const base = ['--browser', 'chrome', '--reporter', 'junit', '--reporter-options', `mochaFile=${path.join(runDir, 'junit', '[hash].xml')}`];
  return files.length === 0 ? base : [...base, '--spec', files.join(',')];
}

// ---------------------------------------------------------------------------------------------------------------------

const { fetch } = globalThis;

const say = (line) => console.log(`showcase: ${line}`);

async function ensureImage(sh, image, build) {
  const present = (await sh.run('docker', ['image', 'inspect', image], { capture: true })).code === 0;
  if (present && !build) return;
  say(`building the image ${image} (cached layers make a rebuild quick)`);
  const args = ['build', '-t', image, '--build-arg', 'APP_VERSION=showcase', '--build-arg', 'NEXT_PUBLIC_APP_VERSION=showcase', '.'];
  if ((await sh.exitCode('docker', args)) !== 0) throw new Error('docker build failed');
}

/** The e2e stack and the demo use ports of their own; the showcase's three must be free. */
async function portIsFree(port) {
  const { createServer } = await import('node:net');
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** Empties ./e2e through the image (what a stack wrote there is root-owned on Linux), so every run starts from nothing. */
async function emptyStackFolders(sh, image) {
  const dirs = ['config', 'import', 'drop', 'reader', 'remote', 'camera'];
  const script = dirs.map((d) => `rm -rf /e2e/${d}`).join(' && ');
  const code = await sh.exitCode('docker', ['run', '--rm', '--entrypoint', 'sh', '-v', `${path.join(ROOT, 'e2e')}:/e2e`, image, '-c', script]);
  if (code !== 0) throw new Error(`could not empty ./e2e through the image ${image}`);
}

/**
 * The web app makes the AIM_USERNAME user once per process and per bundle (its pages and its routes are separate ones). A first
 * `/setup` after a reset would otherwise meet the user the page bundle makes on its first request, so both bundles meet their first
 * request here, before the specs (their reset deletes the user).
 */
async function warmUp() {
  const base = `http://127.0.0.1:${PORTS.aim}`;
  await fetch(`${base}/login`).then((r) => r.text(), () => '');
  await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'tom', password: 'change-me-1' }) }).catch(() => undefined);
}

async function waitForAim() {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const ok = await fetch(`http://127.0.0.1:${PORTS.aim}/api/health`).then((r) => r.status === 200, () => false); // NOSONAR a poll waits between its asks
    if (ok) return warmUp();
    if (Date.now() > deadline) throw new Error('AIM did not answer /api/health within 120 s');
    await sleep(1000); // NOSONAR a poll waits between its asks
  }
}

/** Starts the stack from nothing: image, empty folders, card media, containers, a warmed-up web app. */
async function startStack(sh, image, args) {
  // A stack a --keep run left up goes first; any other user of a port is an error.
  await sh.exitCode('docker', composeArgs('down', '--remove-orphans'), { env: stackEnv(image) });
  const ports = Object.values(PORTS);
  const free = await Promise.all(ports.map(portIsFree));
  const busy = ports.filter((_, i) => !free[i]);
  if (busy.length > 0) throw new Error(`port ${busy.join(', ')} on 127.0.0.1 is in use by something that is not the showcase`);
  await ensureImage(sh, image, args.build);
  await emptyStackFolders(sh, image);
  await Promise.all(STACK_DIRS.map((d) => mkdir(path.join(ROOT, 'e2e', d), { recursive: true })));
  for (const script of ['make-fixture-cards.mjs', 'make-demo-cards.mjs']) {
    const code = await sh.exitCode(process.execPath, [path.join(ROOT, 'scripts', script)]);
    if (code !== 0) say(`${script} failed (exit ${code}); the states that need its cards will fail`);
  }
  say(`starting the stack (project ${PROJECT}, image ${image})`);
  const up = await sh.exitCode('docker', composeArgs('up', '-d', '--build', '--wait'), { env: stackEnv(image) });
  if (up !== 0) throw new Error(`docker compose up failed with exit ${up}`);
  await waitForAim();

}

/** The login-off spec runs on its own stack start (AIM_AUTH=off); every other showcase spec on the stack with login. */
export const LOGIN_OFF_SPEC = 'login-off';

/** The specs of the showcase folder (names without `.cy.ts`), sorted. */
export async function specNames(folder = path.join(ROOT, 'apps', 'web', 'cypress', 'e2e', 'showcase')) {
  const names = await readdir(folder).catch(() => []);
  return names.filter((n) => n.endsWith('.cy.ts')).map((n) => n.slice(0, -'.cy.ts'.length)).toSorted();
}

/** Which of the specs run in the main stage and whether the login-off stage runs, for the specs asked for (all when none). */
export function stages(all, asked) {
  const wanted = asked.map((a) => (a.endsWith('.cy.ts') ? a.slice(0, -'.cy.ts'.length) : a));
  const chosen = wanted.length === 0 ? all : all.filter((n) => wanted.some((w) => n.includes(w)));
  return { main: chosen.filter((n) => n !== LOGIN_OFF_SPEC), loginOff: chosen.includes(LOGIN_OFF_SPEC) };
}

async function runCypress(sh, { runDir, specs, at }) {
  const script = path.join(ROOT, 'scripts', 'cypress.mjs');
  return sh.exitCode(process.execPath, [script, 'e2e', ...cypressArgs({ runDir, specs })], { env: cypressEnv({ runDir, at }) });
}

/** The a11y suite's visual pass (docs/accessibility.md), on the e2e stack as the push run has it, its pictures copied into the run. */
async function visualPass(sh, { image, runDir }) {
  const project = 'aim-e2e-showcase';
  const port = 8098;
  const stack = { APP_IMAGE: image, AIM_E2E_PORT: String(port), AIM_E2E_ROOT: ROOT };
  const compose = (...a) => ['compose', '-f', 'docker-compose.e2e.yml', '-p', project, ...a];
  await emptyStackFolders(sh, image);
  await Promise.all(['config', 'fake', 'import', 'drop', 'camera'].map((d) => mkdir(path.join(ROOT, 'e2e', d), { recursive: true })));
  say('visual pass: starting the e2e stack for the accessibility specs');
  const up = await sh.exitCode('docker', compose('up', '-d', '--wait'), { env: stack });
  if (up !== 0) {
    say('visual pass: the e2e stack did not start; skipped');
    return 1;
  }
  const specs = ['--spec', 'cypress/e2e/a11y/*.cy.ts'];
  const env = { CYPRESS_BASE_URL: `http://127.0.0.1:${port}`, CYPRESS_A11Y_SHOTS: '1', AIM_E2E_ALIAS: project };
  const code = await sh.exitCode(process.execPath, [path.join(ROOT, 'scripts', 'cypress.mjs'), 'e2e', '--browser', 'chrome', ...specs], { env });
  await sh.exitCode('docker', compose('down', '--remove-orphans'), { env: stack });
  await cp(path.join(ROOT, 'apps', 'web', 'cypress', 'screenshots'), path.join(runDir, 'visual-pass'), { recursive: true }).catch(() => undefined);
  return code;
}

export async function main(argv, env = process.env) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('Usage: corepack pnpm showcase [--spec name,name] [--keep] [--no-build] [--reuse] [--no-visual-pass]. See the header of scripts/showcase.mjs.');
    return 0;
  }
  const image = env.AIM_SHOWCASE_IMAGE ?? 'aim-showcase';
  const sh = runner(ROOT, env);
  const started = new Date();
  const runDir = path.join(RESULTS, runName(started));
  const at = showcaseAt(started);
  const plan = stages(await specNames(), args.specs);

  await mkdir(runDir, { recursive: true });
  if (!args.reuse) await startStack(sh, image, args);

  const codes = [];
  if (plan.main.length > 0) {
    say(`running ${plan.main.length} specs; the pictures go to ${runDir}`);
    codes.push(await runCypress(sh, { runDir, specs: plan.main, at }));
  }
  await sh.run('docker', composeArgs('logs', '--no-color', '--timestamps'), { toFile: path.join(runDir, 'stack.log'), env: stackEnv(image) });
  if (plan.loginOff) {
    say('login off: restarting the stack with AIM_AUTH=off');
    const off = { ...stackEnv(image), AIM_SHOWCASE_AUTH: 'off' };
    await sh.exitCode('docker', composeArgs('up', '-d', '--wait'), { env: off });
    await waitForAim();
    codes.push(await runCypress(sh, { runDir, specs: [LOGIN_OFF_SPEC], at }));
  }
  if (!args.keep) await sh.exitCode('docker', composeArgs('down', '--remove-orphans'), { env: stackEnv(image) });
  const withVisualPass = args.visualPass && args.specs.length === 0;
  if (withVisualPass) codes.push(await visualPass(sh, { image, runDir }));
  const info = { started: started.toISOString(), at, image, specs: args.specs, stages: plan, visualPass: withVisualPass, cypressExits: codes };
  await writeFile(path.join(runDir, 'run.json'), `${JSON.stringify(info, null, 2)}\n`);

  const previous = (await runsIn(RESULTS)).findLast((n) => n !== path.basename(runDir));
  const indexArgs = [path.join(ROOT, 'scripts', 'showcase-index.mjs'), runDir, ...(previous === undefined ? [] : ['--previous', path.join(RESULTS, previous)])];
  const index = await sh.exitCode(process.execPath, indexArgs);
  const pruned = await pruneRuns(RESULTS);
  if (pruned.length > 0) say(`removed the oldest runs: ${pruned.join(', ')}`);
  say(`index: ${path.join(runDir, 'index.html')}`);
  if (args.keep) say(`the stack is still up at http://127.0.0.1:${PORTS.aim} (docker compose -p ${PROJECT} down to stop it)`);
  // Informational about the pictures (D32); a spec that crashed is a failure of the run itself.
  return codes.every((c) => c === 0) && index === 0 ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    console.error(`showcase: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
