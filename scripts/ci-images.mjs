// scripts/ci-images.mjs — the Jenkins build agents' side of a release: the arm64 and the Windows image of the same commit and version.
//
//   node scripts/ci-images.mjs engine <arm64|win>   the Docker engine here must answer as linux/arm64 (win: windows/amd64), else exit 1
//   node scripts/ci-images.mjs stamp                put VERSION into the root package.json, so build:app (and the web bundle) carry the exact build
//   node scripts/ci-images.mjs build <arm64|win>    build the image; win first checks the build folder and puts Dockerfile.windows in dist/
//   node scripts/ci-images.mjs check <arm64|win>    run the image once, wait for GET /api/health, remove the container (by its id, always)
//   node scripts/ci-images.mjs push <arm64|win>     tag and push the platform tags (the release's git tag exists by then)
//   node scripts/ci-images.mjs tags <arm64|win>     print the tags the push would make
//   node scripts/ci-images.mjs clean <arm64|win>    remove the images this build made, by name (never a prune)
//
// Inputs, from the environment the Jenkinsfile sets: BRANCH_NAME, VERSION (what scripts/ci-version.sh printed), SHA (the first 8 characters of
// the built commit), COMMIT (all 40) and TARGET (the registry path, <registry>/hotdogstudio/aim); `engine` and `stamp` need only what they name.
//
// The tags (the controller's own linux/amd64 image owns the bare ones: :<version>, :<sha8> and, on main, :latest; an agent never pushes those):
//   arm64   :<sha8>-arm64   :<version>-arm64   and on main :latest-arm64
//   win     :<sha8>-win     :<version>-win     and on main :latest-win
// Which branches release is scripts/ci-release.mjs's `decide`; the tag names are its `plan`'s image tags with the platform's suffix (the tests
// compare the two). Everything that touches docker, the file system or the clock is injected, so scripts/ci-images.test.mjs drives it with
// recorded fakes; `main` wires the real ones. No shell string is built: docker gets an argument array.
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { decide } from './ci-release.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const SOURCE_URL = 'https://github.com/hotdog-Studio/aim';
const IMAGE_FILE = 'Dockerfile.windows';
const BUILD_FOLDER = path.join('dist', 'aim');
/** The heap bound for Next's build on the 4 GB arm64 agent (Dockerfile: NODE_BUILD_OPTIONS). It bounds JavaScript heap, not memory outside it. */
export const ARM64_NODE_BUILD_OPTIONS = '--max-old-space-size=2048';

/** The two platform images: the tag suffix, the engine they need, the local name, what the start check runs and how long it waits. */
export const PLATFORMS = {
  arm64: { suffix: 'arm64', engine: 'linux/arm64', local: 'aim-ci-arm64', node: 'node', waitMs: 180_000, runFlags: [] },
  win: { suffix: 'win', engine: 'windows/amd64', local: 'aim-ci-win', node: 'node', waitMs: 420_000, runFlags: ['--isolation=hyperv'] },
};

/** The platform named on the command line, or a thrown message. */
export function platformOf(name) {
  if (!Object.hasOwn(PLATFORMS, name ?? '')) throw new Error(`unknown platform '${name ?? ''}' (arm64 or win)`);
  return PLATFORMS[name];
}

/** The tags this platform's image gets for a build, or a thrown message when the branch does not release. Order: sha8, version, then latest (main only). */
export function imageTags({ branch, version, sha, platform }) {
  const decision = decide({ branch, version });
  if (!decision.release) throw new Error(decision.reason);
  const bare = [sha, version];
  if (branch === 'main') bare.push('latest');
  return bare.map((tag) => `${tag}-${platformOf(platform).suffix}`);
}

/** The local name a build gives its image, before any registry tag: `aim-ci-arm64:<sha8>`. */
export const localRef = (platform, sha) => `${platformOf(platform).local}:${sha}`;

/** Every name this build can have made on the agent: the local one and one registry reference per tag. */
export function imageRefs({ branch, version, sha, target, platform }) {
  return [localRef(platform, sha), ...imageTags({ branch, version, sha, platform }).map((tag) => `${target}:${tag}`)];
}

const labels = ({ version, commit }) => [
  '--label', `org.opencontainers.image.revision=${commit}`,
  '--label', `org.opencontainers.image.version=${version}`,
  '--label', `org.opencontainers.image.source=${SOURCE_URL}`,
];

/**
 * The `docker build` arguments. arm64: the repo's own Dockerfile, the same build arguments as the amd64 image (plus the heap bound), the checkout as
 * the context. win: Dockerfile.windows in `dist/`, which is the context (it holds the build folder `aim/` beside it), under Hyper-V isolation.
 */
export function buildArgs({ platform, version, sha, commit }) {
  const common = ['--build-arg', `APP_VERSION=${version}`, ...labels({ version, commit }), '-t', localRef(platform, sha)];
  if (platform === 'arm64') {
    return ['build', '-f', 'Dockerfile', '--build-arg', `NEXT_PUBLIC_APP_VERSION=${version}`, '--build-arg', `NODE_BUILD_OPTIONS=${ARM64_NODE_BUILD_OPTIONS}`, ...common, '.'];
  }
  return ['build', '--isolation=hyperv', '-f', path.join('dist', IMAGE_FILE), ...common, 'dist'];
}

/** The command the start check runs inside the container: GET /api/health on its own loopback, the body printed when the answer is 200. No double quote anywhere (Windows command lines). */
export function healthCommand(platform) {
  const script = "fetch('http://127.0.0.1:8000/api/health').then(async r=>{if(!r.ok)process.exit(1);console.log(await r.text())},()=>process.exit(1))";
  return [platformOf(platform).node, '-e', script];
}

/** The same for GET /api/notifications, which the start check only reports on. */
export function notificationsCommand(platform) {
  const script = "fetch('http://127.0.0.1:8000/api/notifications').then(r=>r.text()).then(t=>console.log(t))";
  return [platformOf(platform).node, '-e', script];
}

/** `docker version --format` for the engine check. */
export const ENGINE_FORMAT = '{{.Server.Os}}/{{.Server.Arch}}';

/** Fails with a message that names the agent's problem when Docker answers as another engine. `run(args)` returns stdout. */
export function checkEngine({ platform, run }) {
  const { engine, suffix } = platformOf(platform);
  let answer;
  try {
    answer = run(['version', '--format', ENGINE_FORMAT]).trim();
  } catch (error) {
    throw new Error(`docker does not answer on this agent (${error.message}); the ${suffix} image needs a running ${engine} engine (after a reboot Docker needs a minute or two)`);
  }
  if (answer !== engine) {
    const hint = platform === 'win' ? ' Never switch engines or contexts in a build (docker context use, DockerCli -Switch...): the agent default is the Windows engine; ask the owner.' : '';
    throw new Error(`the ${suffix} image needs a ${engine} Docker engine, but docker answers '${answer}'.${hint}`);
  }
  return answer;
}

/** The root package.json text with its version set (the first "version" line, as scripts/ci-version.sh reads it); everything else byte for byte. */
export function stampVersion(text, version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`'${version}' is not MAJOR.MINOR.PATCH`);
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trimStart().startsWith('"version"') && /"\d+\.\d+\.\d+"/.test(l));
  if (at < 0) throw new Error('the root package.json has no "version": "MAJOR.MINOR.PATCH" line');
  lines[at] = lines[at].replace(/\d{1,9}\.\d{1,9}\.\d{1,9}/, version);
  return lines.join('\n');
}

/**
 * What the Windows image is built from, checked before docker is asked: the build folder from build:app with its start file, its helper, the
 * version stamp the Jenkinsfile set, and every tool the manifest ships for win32-x64 (a tools:fetch that stopped half way would otherwise make an
 * image without ffmpeg). Returns the problems, empty when it is complete. `files` is `{ exists(p), read(p) }`.
 */
export function buildFolderProblems({ version, shippedTools, files }) {
  const problems = [];
  const need = (relative, why) => {
    if (!files.exists(path.join(BUILD_FOLDER, relative))) problems.push(`${path.join(BUILD_FOLDER, relative)} is missing (${why})`);
  };
  need('start.mjs', 'build:app did not run');
  need(path.join('helper', 'aim-helper.exe'), 'the Windows helper is compiled by build:app');
  need(path.join('web', 'apps', 'web', 'server.js'), 'the web server');
  need(path.join('worker', 'dist', 'main.mjs'), 'the worker');
  for (const tool of shippedTools) need(path.join('tools', 'win32-x64', tool), 'corepack pnpm tools:fetch did not complete');
  if (files.exists(path.join(BUILD_FOLDER, 'VERSION')) && files.read(path.join(BUILD_FOLDER, 'VERSION')).trim() !== version) {
    problems.push(`${path.join(BUILD_FOLDER, 'VERSION')} is not ${version}: the version was not stamped before build:app`);
  }
  return problems;
}

/** The image's own idea of what it is: `Os/Architecture` from `docker image inspect`, which must be the platform's. */
export function checkImagePlatform({ platform, ref, run }) {
  const { engine } = platformOf(platform);
  const got = run(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', ref]).trim();
  if (got !== engine) throw new Error(`${ref} is ${got}, not ${engine}: it is not pushed`);
  return got;
}

/** A health answer that is 200 but is not this build's version: no use polling on. */
class Mismatch extends Error {}

const CONTAINER_ID = /^[0-9a-f]{12,64}$/;

/**
 * Waits for the container's /api/health to answer 200 with this build's version. Each poll is one `docker exec` of `node -e fetch(...)` inside the
 * container (nothing is published, so no port or loopback of the agent matters); a container that is no longer running ends the wait at once.
 * `run(args, { timeoutMs })` returns stdout and throws on a non-zero exit; `now()` and `sleep(ms)` are the clock.
 */
export async function waitHealthy({ platform, id, version, run, now, sleep, timeoutMs, intervalMs = 3000, log }) {
  const started = now();
  let last = 'no answer yet';
  for (;;) {
    try {
      const body = run(['exec', id, ...healthCommand(platform)], { timeoutMs: 60_000 });
      const reported = JSON.parse(body).version;
      if (reported !== version) throw new Mismatch(`the container reports version '${reported}' at /api/health, not ${version}`);
      log(`start check: /api/health answered 200 with version ${reported} after ${Math.round((now() - started) / 1000)} s`);
      return reported;
    } catch (error) {
      if (error instanceof Mismatch) throw error;
      last = error.message.split('\n')[0];
    }
    const running = tryRun(run, ['inspect', '--format', '{{.State.Running}}', id]);
    if (running !== undefined && running.trim() === 'false') {
      throw new Error(`the container stopped before /api/health answered (last poll: ${last})`);
    }
    if (now() - started >= timeoutMs) {
      throw new Error(`/api/health did not answer 200 within ${Math.round(timeoutMs / 1000)} s (last poll: ${last})`);
    }
    await sleep(intervalMs);
  }
}

function tryRun(run, args) {
  try {
    return run(args, { timeoutMs: 60_000 });
  } catch {
    return undefined;
  }
}

/**
 * The start check: one container from `ref`, started detached, polled, and removed by the id `docker run` printed whatever happens. The container's
 * last log lines and (best effort) its notifications are printed, so the first run shows what the worker said about the helper and the tools.
 */
export async function startCheck({ platform, ref, version, run, now, sleep, log, intervalMs }) {
  const { runFlags, waitMs } = platformOf(platform);
  const id = run(['run', '-d', ...runFlags, ref], { timeoutMs: 180_000 }).trim();
  if (!CONTAINER_ID.test(id)) throw new Error(`docker run did not print a container id (it printed '${id.slice(0, 80)}'): nothing to remove, nothing started`);
  log(`start check: container ${id.slice(0, 12)} from ${ref}`);
  try {
    await waitHealthy({ platform, id, version, run, now, sleep, timeoutMs: waitMs, intervalMs, log });
    const notes = tryRun(run, ['exec', id, ...notificationsCommand(platform)]);
    if (notes !== undefined) {
      log(`start check: notifications: ${notes.trim().slice(0, 2000) || '(none)'}`);
      if (/Windows helper/.test(notes)) log('start check: WARNING the worker reports a problem with the Windows helper (a container may not allow its job object); see the log above');
    }
  } finally {
    const logs = tryRun(run, ['logs', '--tail', '60', id]);
    if (logs !== undefined) log(`start check: the container's last log lines:\n${logs.trimEnd()}`);
    try {
      run(['rm', '-f', id], { timeoutMs: 120_000 });
      log(`start check: container ${id.slice(0, 12)} removed`);
    } catch (error) {
      log(`start check: could not remove container ${id.slice(0, 12)}: ${error.message}`);
    }
  }
}

/** Tags and pushes each platform tag, in order. */
export function pushImages({ branch, version, sha, target, platform, run }) {
  for (const tag of imageTags({ branch, version, sha, platform })) {
    const ref = `${target}:${tag}`;
    run(['tag', localRef(platform, sha), ref]);
    run(['push', ref], { show: true });
  }
}

/** Removes the images this build made (the local name and each registry reference), by exact name; one that is not there is not an error. */
export function cleanImages({ branch, version, sha, target, platform, run, log }) {
  for (const ref of imageRefs({ branch, version, sha, target, platform })) {
    try {
      run(['image', 'rm', ref]);
      log(`removed ${ref}`);
    } catch {
      log(`${ref} is not here`);
    }
  }
}

const VARS = {
  engine: [],
  stamp: ['VERSION'],
  build: ['VERSION', 'SHA', 'COMMIT'],
  check: ['VERSION', 'SHA'],
  push: ['BRANCH_NAME', 'VERSION', 'SHA', 'TARGET'],
  tags: ['BRANCH_NAME', 'VERSION', 'SHA'],
  clean: ['BRANCH_NAME', 'VERSION', 'SHA', 'TARGET'],
};

/** The real docker: an argument array, no shell. `show` lets docker write to the build log as it goes (a build, a push), and returns nothing. */
export function realDocker(args, opts = {}) {
  return runTool('docker', args, opts);
}

/** One program started from an argument array (as scripts/ci-release.mjs's runner does): no shell, the command found as the agent's Docker is installed. */
function runTool(command, args, { show = false, timeoutMs } = {}) {
  if (show) {
    execFileSync(command, args, { stdio: ['ignore', 'inherit', 'inherit'], timeout: timeoutMs });
    return '';
  }
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs });
}

/** Runs one command with the real environment; returns the exit code. Deps are injectable for the tests. */
export async function runCommand(argv, env, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const run = deps.run ?? realDocker;
  const [command, name] = argv;
  if (!Object.hasOwn(VARS, command ?? '')) {
    log(`usage: ci-images.mjs ${Object.keys(VARS).join('|')} ${command === 'stamp' ? '' : '<arm64|win>'}`);
    return 2;
  }
  const missing = VARS[command].filter((key) => !env[key]);
  if (missing.length > 0) {
    log(`ci-images: ${command} needs ${missing.join(', ')}`);
    return 2;
  }
  try {
    const platform = command === 'stamp' ? undefined : name;
    if (platform !== undefined) platformOf(platform);
    const input = { branch: env.BRANCH_NAME, version: env.VERSION, sha: env.SHA, commit: env.COMMIT, target: env.TARGET, platform };
    await dispatch(command, input, { run, log, ...deps });
    return 0;
  } catch (error) {
    const named = name ? `${command} ${name}` : command;
    log(`ci-images: ${named} failed: ${error.message}`);
    return 1;
  }
}

async function dispatch(command, input, deps) {
  const { run, log } = deps;
  const { platform } = input;
  switch (command) {
    case 'engine':
      log(`docker engine: ${checkEngine({ platform, run })}`);
      break;
    case 'stamp': {
      const file = deps.packageFile ?? path.join(ROOT, 'package.json');
      const write = deps.writeFile ?? writeFileSync;
      write(file, stampVersion((deps.readFile ?? readFileSync)(file, 'utf8'), input.version));
      log(`package.json version is now ${input.version}`);
      break;
    }
    case 'build':
      if (platform === 'win') await prepareWindowsContext(input, deps);
      run(buildArgs(input), { show: true });
      log(`built ${localRef(platform, input.sha)} (${checkImagePlatform({ platform, ref: localRef(platform, input.sha), run })})`);
      break;
    case 'check':
      await startCheck({ platform, ref: localRef(platform, input.sha), version: input.version, run, now: deps.now ?? (() => Date.now()), sleep: deps.sleep ?? sleepMs, log, intervalMs: deps.intervalMs });
      break;
    case 'push':
      checkImagePlatform({ platform, ref: localRef(platform, input.sha), run });
      pushImages({ ...input, run });
      log(`pushed ${imageRefs(input).slice(1).join(', ')}`);
      break;
    case 'tags':
      for (const tag of imageTags(input)) log(tag);
      break;
    default:
      cleanImages({ ...input, run, log });
  }
}

/** The Windows context: the build folder checked, then Dockerfile.windows beside it in dist/. */
async function prepareWindowsContext({ version }, deps) {
  const files = deps.files ?? { exists: (p) => existsSync(path.join(ROOT, p)), read: (p) => readFileSync(path.join(ROOT, p), 'utf8') };
  const { loadManifest, platformKey, toolsOf } = await import('./tools-manifest.mjs');
  const manifest = deps.manifest ?? loadManifest();
  const shippedTools = Object.entries(toolsOf(manifest, platformKey('win32', 'x64'))).filter(([, tool]) => tool.ships === true).map(([tool]) => tool);
  const problems = buildFolderProblems({ version, shippedTools, files });
  if (problems.length > 0) throw new Error(`the Windows build folder is not complete:\n- ${problems.join('\n- ')}`);
  (deps.copyFile ?? copyFileSync)(path.join(ROOT, IMAGE_FILE), path.join(ROOT, 'dist', IMAGE_FILE));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCommand(process.argv.slice(2), process.env);
}
