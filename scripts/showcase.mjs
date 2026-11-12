#!/usr/bin/env node
// The local showcase (Task 180, D29/D36, D31, D32; SH-13): a screenshot of every state of every screen a stack can produce, in four looks
// (1280x800 and 375x812, light and dark; the base state of each page also at 320 px and 640x400), an index page to look through, and an
// informational diff against the previous run. By hand only: it is NEVER part of `preflight`, `preflight:linux`, `preflight:image` or any
// Jenkinsfile (D29/D36: "i never want to run it on jenkins"; scripts/showcase.test.mjs checks that).
//
//   corepack pnpm showcase                       # everything
//   corepack pnpm showcase --spec dashboard-cards,jobs   # only specs whose names contain one of these
//   corepack pnpm showcase --keep                # leave the stack up afterwards (http://127.0.0.1:8095); skips the visual pass,
//                                                # which empties ./e2e
//   corepack pnpm showcase --no-build            # use the image `aim-showcase` (or AIM_SHOWCASE_IMAGE) as it is
//   corepack pnpm showcase --no-visual-pass     # leave out the a11y suite's visual pass (a run with --spec leaves it out too)
//   corepack pnpm showcase --reuse --spec jobs   # run specs against the stack a --keep run left up (for writing specs)
//
// What it does: builds the image (cached), makes the card media, starts the demo stack with the test hooks on
// (docker-compose.demo.yml + docker-compose.demo.hooks.yml, project `aim-showcase`, its folders under ./e2e), runs the specs in
// apps/web/cypress/e2e/showcase in the local Chrome, writes results/showcase/<timestamp>/ (shots/, index.html, index.css, diff/, the
// stack's log) and keeps the last five runs. docs/testing.md has the details. Needs Node 24, Docker and Google Chrome.
import console from 'node:console';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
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

/** The run folders under `results`, oldest first (names that look like `runName`'s), complete or not. */
export async function runsIn(results) {
  const names = await readdir(results).catch(() => []);
  return names.filter((n) => /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/.test(n)).toSorted((a, b) => a.localeCompare(b, 'en'));
}

const exists = (p) => stat(p).then(() => true, () => false);

/** What a run's `run.json` says of it: the specs it was asked for (none: a full run), or undefined when it cannot be read. */
async function specsOf(results, name) {
  try {
    const info = JSON.parse(await readFile(path.join(results, name, 'run.json'), 'utf8'));
    return Array.isArray(info.specs) ? info.specs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The runs that are finished: they hold pictures and a readable `run.json` (a run that failed to start, or died before it finished,
 * has neither), as `{ name, subset }`, oldest first. A subset run is one that took some of the specs (`--spec`).
 */
export async function describeRuns(results) {
  const names = await runsIn(results);
  const found = await Promise.all(
    names.map(async (name) => {
      const specs = (await exists(path.join(results, name, 'shots'))) ? await specsOf(results, name) : undefined;
      return specs === undefined ? undefined : { name, subset: specs.length > 0 };
    }),
  );
  return found.filter((r) => r !== undefined);
}

/** The names of the finished runs, subset runs among them. */
export async function completeRuns(results) {
  return (await describeRuns(results)).map((r) => r.name);
}

/**
 * The newest finished FULL run other than `current`: what the next run is compared with, a subset run included (it compares its own
 * states with it). A subset run is never a baseline: it holds a few states, and a full run compared with it would list the rest as new.
 */
export async function previousRun(results, current) {
  return (await describeRuns(results)).findLast((r) => !r.subset && r.name !== current)?.name;
}

/**
 * Removes what does not count and the oldest runs; resolves with the names removed. A folder that never finished goes first. The five
 * newest full runs stay, and the five newest subset runs stay on their own count, so a few `--spec` runs never push a full run out. `current` is
 * the name of the run in progress, which is never removed (none by default: no run has the name '').
 */
export async function pruneRuns(results, keep = KEEP_RUNS, current = '') {
  const all = await runsIn(results);
  const finished = await describeRuns(results);
  const known = new Set(finished.map((r) => r.name));
  // The run in progress is never removed: when every state failed before a picture it has raw/ and no shots/, and would count as unfinished.
  const hollow = all.filter((n) => !known.has(n) && n !== current);
  const oldest = (runs) => runs.slice(0, Math.max(0, runs.length - keep)).map((r) => r.name);
  const drop = [...hollow, ...oldest(finished.filter((r) => !r.subset)), ...oldest(finished.filter((r) => r.subset))];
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

/** The compose projects whose containers mount ./e2e; none may be up while it is emptied. */
export const E2E_PROJECTS = ['aim-e2e', 'aim-e2e-showcase', PROJECT];

/** Refuses to go on when a stack that mounts ./e2e is up: emptying ./e2e under it would delete its database. */
export async function assertE2eFree(sh) {
  const ask = async (project) => {
    const files = project === PROJECT ? COMPOSE_FILES : ['docker-compose.e2e.yml'];
    const { code, output } = await sh.run('docker', ['compose', ...files.flatMap((file) => ['-f', file]), '-p', project, 'ps', '-q'], { capture: true });
    // Not knowing is not "nothing is up": a compose error or a hung daemon must not let ./e2e be emptied.
    if (code !== 0) throw new Error(`could not tell whether the compose project ${project} is up (docker compose ps exited ${code}); the showcase will not empty ./e2e without knowing`);
    return [project, output.trim()];
  };
  const asked = await Promise.all(E2E_PROJECTS.map((project) => ask(project)));
  const up = asked.find(([, output]) => output !== '');
  if (up !== undefined) throw new Error(`the compose project ${up[0]} is up and has ./e2e mounted: take it down first (docker compose -p ${up[0]} down); the showcase empties ./e2e`);
}

/** Empties ./e2e through the image (what a stack wrote there is root-owned on Linux), so every run starts from nothing. */
async function emptyStackFolders(sh, image, e2e) {
  await assertE2eFree(sh);
  const dirs = ['config', 'import', 'drop', 'reader', 'remote', 'camera'];
  const script = dirs.map((d) => `rm -rf /e2e/${d}`).join(' && ');
  const code = await sh.exitCode('docker', ['run', '--rm', '--entrypoint', 'sh', '-v', `${e2e}:/e2e`, image, '-c', script]);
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

async function waitForAim(deadline = Date.now() + 120_000) {
  const ok = await fetch(`http://127.0.0.1:${PORTS.aim}/api/health`).then((r) => r.status === 200, () => false);
  if (ok) return warmUp();
  if (Date.now() > deadline) throw new Error('AIM did not answer /api/health within 120 s');
  await sleep(1000);
  return waitForAim(deadline);
}

/**
 * Starts the stack from nothing: image, empty folders, card media, containers, a warmed-up web app. `mark` is called right before
 * the containers are asked for, so a start that fails halfway is still taken down.
 */
async function startStack(sh, image, args, { e2e, mark, ready, free: isFree }) {
  // A stack a --keep run left up goes first; any other user of a port is an error.
  await sh.exitCode('docker', composeArgs('down', '--remove-orphans'), { env: stackEnv(image) });
  const ports = Object.values(PORTS);
  const free = await Promise.all(ports.map((port) => isFree(port)));
  const busy = ports.filter((_, i) => !free[i]);
  if (busy.length > 0) throw new Error(`port ${busy.join(', ')} on 127.0.0.1 is in use by something that is not the showcase`);
  await ensureImage(sh, image, args.build);
  await emptyStackFolders(sh, image, e2e);
  await Promise.all(STACK_DIRS.map((d) => mkdir(path.join(e2e, d), { recursive: true })));
  const codes = await Promise.all(['make-fixture-cards.mjs', 'make-demo-cards.mjs'].map((script) => sh.exitCode(process.execPath, [path.join(ROOT, 'scripts', script)])));
  for (const [i, script] of ['make-fixture-cards.mjs', 'make-demo-cards.mjs'].entries()) {
    if (codes[i] !== 0) say(`${script} failed (exit ${codes[i]}); the states that need its cards will fail`);
  }
  say(`starting the stack (project ${PROJECT}, image ${image})`);
  mark();
  const up = await sh.exitCode('docker', composeArgs('up', '-d', '--build', '--wait'), { env: stackEnv(image) });
  if (up !== 0) throw new Error(`docker compose up failed with exit ${up}`);
  await ready();
}

/** The login-off spec runs on its own stack start (AIM_AUTH=off); every other showcase spec on the stack with login. */
export const LOGIN_OFF_SPEC = 'login-off';

/** The specs of the showcase folder (names without `.cy.ts`), sorted. */
export async function specNames(folder = path.join(ROOT, 'apps', 'web', 'cypress', 'e2e', 'showcase')) {
  const names = await readdir(folder).catch(() => []);
  return names.filter((n) => n.endsWith('.cy.ts')).map((n) => n.slice(0, -'.cy.ts'.length)).toSorted((a, b) => a.localeCompare(b, 'en'));
}

/** Which of the specs run in the main stage and whether the login-off stage runs, for the specs asked for (all when none). */
export function stages(all, asked) {
  const wanted = asked.map((a) => (a.endsWith('.cy.ts') ? a.slice(0, -'.cy.ts'.length) : a));
  const chosen = wanted.length === 0 ? all : all.filter((n) => wanted.some((w) => n.includes(w)));
  return { main: chosen.filter((n) => n !== LOGIN_OFF_SPEC), loginOff: chosen.includes(LOGIN_OFF_SPEC) };
}

async function runCypress(sh, { runDir, specs, at }) {
  const script = path.join(ROOT, 'scripts', 'cypress.mjs');
  return await sh.exitCode(process.execPath, [script, 'e2e', ...cypressArgs({ runDir, specs })], { env: cypressEnv({ runDir, at }) });
}

/**
 * The a11y suite's visual pass (docs/accessibility.md), on the e2e stack as the push run has it, its pictures copied into the run. It
 * empties ./e2e, so it never runs while a stack of the showcase is meant to stay up (--keep, --reuse), and it refuses while any stack that
 * mounts ./e2e is up.
 */
async function visualPass(sh, { image, runDir, e2e, register }) {
  const project = 'aim-e2e-showcase';
  const port = 8098;
  const stack = { APP_IMAGE: image, AIM_E2E_PORT: String(port), AIM_E2E_ROOT: ROOT };
  const compose = (...a) => ['compose', '-f', 'docker-compose.e2e.yml', '-p', project, ...a];
  await emptyStackFolders(sh, image, e2e);
  await Promise.all(['config', 'fake', 'import', 'drop', 'camera'].map((d) => mkdir(path.join(e2e, d), { recursive: true })));
  say('visual pass: starting the e2e stack for the accessibility specs');
  // Registered before the stack is asked for, with the signal path: a Ctrl-C ends the process, which skips the finally below.
  const down = register(() => sh.exitCode('docker', compose('down', '--remove-orphans'), { env: stack }));
  try {
    const up = await sh.exitCode('docker', compose('up', '-d', '--wait'), { env: stack });
    if (up !== 0) {
      say('visual pass: the e2e stack did not start; skipped');
      return 1;
    }
    const specs = ['--spec', 'cypress/e2e/a11y/*.cy.ts'];
    const env = { CYPRESS_BASE_URL: `http://127.0.0.1:${port}`, CYPRESS_A11Y_SHOTS: '1', AIM_E2E_ALIAS: project };
    const code = await sh.exitCode(process.execPath, [path.join(ROOT, 'scripts', 'cypress.mjs'), 'e2e', '--browser', 'chrome', ...specs], { env });
    await cp(path.join(ROOT, 'apps', 'web', 'cypress', 'screenshots'), path.join(runDir, 'visual-pass'), { recursive: true }).catch(() => undefined);
    return code;
  } finally {
    await down();
  }
}

/** True once Cypress has written a picture (or its raw folder) into the run: a run with none has nothing to keep. */
async function hasPictures(runDir) {
  return (await exists(path.join(runDir, 'raw'))) || (await exists(path.join(runDir, 'shots')));
}

/** The Cypress stages: the main specs on the stack with login, then login-off on a restart with AIM_AUTH=off; then the stack goes down. */
async function runStages({ sh, plan, image, runDir, at, ready }, takeDown) {
  const codes = [];
  if (plan.main.length > 0) {
    say(`running ${plan.main.length} specs; the pictures go to ${runDir}`);
    codes.push(await runCypress(sh, { runDir, specs: plan.main, at }));
  }
  await sh.run('docker', composeArgs('logs', '--no-color', '--timestamps'), { toFile: path.join(runDir, 'stack.log'), env: stackEnv(image) });
  if (plan.loginOff) {
    say('login off: restarting the stack with AIM_AUTH=off');
    await sh.exitCode('docker', composeArgs('up', '-d', '--wait'), { env: { ...stackEnv(image), AIM_SHOWCASE_AUTH: 'off' } });
    await ready();
    codes.push(await runCypress(sh, { runDir, specs: [LOGIN_OFF_SPEC], at }));
  }
  await takeDown();
  return codes;
}

/** After the stages: run.json, the index against the newest complete earlier run, the five kept; the exit code. */
async function finish({ sh, args, plan, image, runDir, at, started, results }, codes, visualPassRan) {
  const info = { started: started.toISOString(), at, image, specs: args.specs, stages: plan, visualPass: visualPassRan, cypressExits: codes };
  await writeFile(path.join(runDir, 'run.json'), `${JSON.stringify(info, null, 2)}\n`);
  if (!(await hasPictures(runDir))) {
    await rm(runDir, { recursive: true, force: true });
    say('no picture was taken; nothing was kept');
    return 1;
  }
  const previous = await previousRun(results, path.basename(runDir));
  const against = previous === undefined ? [] : ['--previous', path.join(results, previous)];
  const subset = args.specs.length > 0 ? ['--subset'] : [];
  const indexArgs = [path.join(ROOT, 'scripts', 'showcase-index.mjs'), runDir, ...against, ...subset];
  const index = await sh.exitCode(process.execPath, indexArgs);
  const pruned = await pruneRuns(results, KEEP_RUNS, path.basename(runDir));
  if (pruned.length > 0) say(`removed the oldest runs: ${pruned.join(', ')}`);
  say(`index: ${path.join(runDir, 'index.html')}`);
  if (args.keep) {
    const off = plan.loginOff ? '; the login-off stage left it on AIM_AUTH=off' : '';
    say(`the stack is still up at http://127.0.0.1:${PORTS.aim} (docker compose -p ${PROJECT} down to stop it)${off}`);
  }
  // Informational about the pictures (D32); a spec that crashed is a failure of the run itself.
  return codes.every((c) => c === 0) && index === 0 ? 0 : 1;
}

/**
 * The whole run. `seams` are for the tests: `sh` (the command runner), `results` (where runs go), `e2e` (the stack's folders),
 * `ready` (waits for AIM), `signals` (where SIGINT and SIGTERM arrive) and `exit` (what a signal ends the process with).
 */
export async function main(argv, env = process.env, seams = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('Usage: corepack pnpm showcase [--spec name,name] [--keep] [--no-build] [--reuse] [--no-visual-pass]. See the header of scripts/showcase.mjs.');
    return 0;
  }
  const image = env.AIM_SHOWCASE_IMAGE ?? 'aim-showcase';
  const sh = seams.sh ?? runner(ROOT, env);
  const results = seams.results ?? RESULTS;
  const e2e = seams.e2e ?? path.join(ROOT, 'e2e');
  const started = new Date();
  const runDir = path.join(results, runName(started));
  const at = showcaseAt(started);
  const plan = stages(await specNames(), args.specs);

  // The stack goes down on any way out, unless --keep: an error, a failed start, Ctrl-C or SIGTERM.
  const state = { stack: args.reuse, down: false };
  /** Teardowns of stacks started later (the visual pass's), each run once, by the signal path or by its own finally. */
  const extras = [];
  const register = (teardown) => {
    let running;
    const once = () => (running ??= teardown());
    extras.push(once);
    return once;
  };
  const takeDown = async () => {
    if (!state.stack || args.keep || state.down) return;
    state.down = true;
    await sh.exitCode('docker', composeArgs('down', '--remove-orphans'), { env: stackEnv(image) });
  };
  const signals = seams.signals ?? process;
  const handlers = ['SIGINT', 'SIGTERM'].map((name) => [
    name,
    () => {
      say(`${name}: taking the stack down`);
      // A teardown that fails must not stop the exit, and must not become an unhandled rejection after it: say so and go on.
      Promise.all([takeDown(), ...extras.map((down) => down())])
        .catch((e) => console.error(`showcase: could not take the stack down: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => (seams.exit ?? process.exit)(130));
    },
  ]);
  for (const [name, handler] of handlers) signals.once(name, handler);

  try {
    if (!args.reuse) {
      const mark = () => {
        state.stack = true;
      };
      await startStack(sh, image, args, { e2e, mark, ready: seams.ready ?? waitForAim, free: seams.portIsFree ?? portIsFree });
    }
    await mkdir(runDir, { recursive: true });
    const run = { sh, args, plan, image, runDir, e2e, at, started, results, ready: seams.ready ?? waitForAim };
    const codes = await runStages(run, takeDown);
    const withVisualPass = args.visualPass && args.specs.length === 0 && !args.keep;
    if (args.visualPass && args.specs.length === 0 && args.keep) say('visual pass skipped: it empties ./e2e, under the stack --keep leaves up');
    if (withVisualPass) codes.push(await visualPass(sh, { image, runDir, e2e, register }));
    return await finish(run, codes, withVisualPass);
  } finally {
    await takeDown();
    for (const [name, handler] of handlers) signals.removeListener(name, handler);
    // Nothing was taken: no empty run folder is left to count toward the five or to be "previous".
    if (!(await hasPictures(runDir))) await rm(runDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    console.error(`showcase: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
