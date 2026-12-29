// scripts/ci-ghcr.mjs — the controller's side of publishing a main release's Docker images on GitHub's container registry, ghcr.io/hotdog-studio/aim.
//
//   node scripts/ci-ghcr.mjs tags      print what a release pushes for VERSION: the two per-arch tags and the two index tags (runs no docker)
//   node scripts/ci-ghcr.mjs publish   push the linux/amd64 and linux/arm64 images and make the multi-arch tags :<version> and :latest from them
//
// Inputs, from the environment the Jenkinsfile sets: VERSION (what scripts/ci-version.sh printed, digits.digits.digits), and for `publish` also TARGET (the private registry's
// repository, <registry>/hotdogstudio/aim, as the controller's Docker daemon reaches it) and GITHUB_USER and GITHUB_TOKEN (the Jenkins credential of the GitHub stages; the token
// needs write:packages). Optional: AIM_GHCR_CONFIG, an absolute path whose last name starts with aim-ghcr-: the folder to use as this run's Docker config (made fresh, mode 0700). The
// Jenkinsfile names one so that it can remove it itself when this process is killed before its own finally runs (an abort, a timeout, the out-of-memory killer).
//
// What `publish` does, in this order. Everything docker does here runs with a DOCKER_CONFIG folder made for this run, so no credential stays on the controller:
//   1. makes that folder (with the controller's own `proxies` and `cliPluginsExtraDirs`), makes the controller's own `docker buildx` visible in it and checks that `docker buildx version` answers (nothing is pushed otherwise)
//   2. docker login ghcr.io, the token on stdin (never in an argument)
//   3. amd64: tags the controller's own image <TARGET>:<version> as ghcr.io/hotdog-studio/aim:<version>-amd64 and pushes it
//   4. arm64: `docker pull --platform linux/arm64` of <TARGET>:<version>-arm64 (the daemon reaches the private registry; this script's own process may not, so buildx never reads
//      it), tags it ghcr.io/hotdog-studio/aim:<version>-arm64 and pushes it
//   5. `docker buildx imagetools create` makes :<version> and :latest, each an index of the two, with the source, description and version annotations on the index
//   6. `docker buildx imagetools inspect` of :<version> and :latest must list linux/amd64 and linux/arm64
//   7. always, last: removes the ghcr.io tags and the pulled arm64 image by name (never a prune), then the DOCKER_CONFIG folder
//
// Exit codes: 0 published; 3 GitHub refused the credential (a login, a push or the index answered unauthorized, denied or 403) or the user or token is empty: the token needs
// write:packages; 1 anything else (a bad VERSION, an image that is not the platform it is pushed as, the private registry, a verify that failed); 2 a bad command line.
// The private registry's own images are never touched. A refusal of the private registry (the arm64 pull) is a failure, not a refusal by GitHub.
//
// Everything that touches docker is injected (`run`), so scripts/ci-ghcr.test.mjs drives it with a recorded fake: no test runs docker or needs a token. The token is never
// printed: every line the script says passes a filter that removes it.
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const IMAGE = 'ghcr.io/hotdog-studio/aim';
export const SOURCE_URL = 'https://github.com/hotdog-Studio/aim';
export const DESCRIPTION = 'AIM imports photos and videos from cards, cameras and phones and sends them where you choose';
// AIM's own licence, as an SPDX identifier; the image's THIRD-PARTY-NOTICES.md names the programs it carries and their licences.
const LICENCE = 'MIT';
export const EXIT_PUBLISHED = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_REFUSED = 3;

/** The program every call runs: found as the controller's Docker is installed (no shell is used). */
const DOCKER = 'docker';
const VERSION_FORM = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
const PLATFORM_FORMAT = '{{.Os}}/{{.Architecture}}';

/** The tags a release pushes to ghcr.io: the two per-arch tags, and the two index tags (`:<version>` and `:latest`) made from them. No minor tag, no sha tag. */
export function ghcrTags(version) {
  return { amd64: `${IMAGE}:${version}-amd64`, arm64: `${IMAGE}:${version}-arm64`, index: [`${IMAGE}:${version}`, `${IMAGE}:latest`] };
}

/** Every docker command a release runs, as argument arrays (no shell is used anywhere). `login(user)` reads the token from stdin. */
export function commandsFor({ version, target }) {
  const tags = ghcrTags(version);
  const own = `${target}:${version}`;
  const privateArm64 = `${target}:${version}-arm64`;
  return {
    version: ['buildx', 'version'],
    login: (user) => ['login', 'ghcr.io', '-u', user, '--password-stdin'],
    checkAmd64: ['image', 'inspect', '--format', PLATFORM_FORMAT, own],
    tagAmd64: ['tag', own, tags.amd64],
    pushAmd64: ['push', tags.amd64],
    pull: ['pull', '--platform', 'linux/arm64', privateArm64],
    checkArm64: ['image', 'inspect', '--format', PLATFORM_FORMAT, privateArm64],
    tagArm64: ['tag', privateArm64, tags.arm64],
    pushArm64: ['push', tags.arm64],
    create: [
      'buildx', 'imagetools', 'create',
      '-t', tags.index[0],
      '-t', tags.index[1],
      '--annotation', `index:org.opencontainers.image.source=${SOURCE_URL}`,
      '--annotation', `index:org.opencontainers.image.description=${DESCRIPTION}`,
      '--annotation', `index:org.opencontainers.image.version=${version}`,
      '--annotation', `index:org.opencontainers.image.licenses=${LICENCE}`,
      tags.amd64,
      tags.arm64,
    ],
    inspect: ['buildx', 'imagetools', 'inspect', tags.index[0]],
    inspectLatest: ['buildx', 'imagetools', 'inspect', tags.index[1]],
    remove: [tags.amd64, tags.arm64, privateArm64].map((ref) => ['image', 'rm', ref]),
  };
}

/** The first line of an error, cut: what a failed step reports. */
const firstLine = (error) => String(error?.message ?? error).split(/\r?\n/)[0].slice(0, 300);

/** True when GitHub said no to the credential: unauthorized, `denied:` (GHCR's own word), 403 or forbidden. A daemon socket's "permission denied" is not one. */
export function isRefusal(error) {
  const text = `${error?.message ?? ''}\n${typeof error?.stderr === 'string' ? error.stderr : String(error?.stderr ?? '')}`;
  return /\bunauthorized\b|\bdenied:|\b403\b|\bforbidden\b|insufficient_scope/i.test(text);
}

/** Thrown for a step whose answer was GitHub refusing the credential: exit 3. */
class Refused extends Error {}

const REFUSED_NOTE = 'the token needs write:packages (and read:packages) on the GitHub account that owns the credential';

/** The folder the controller's own Docker config lives in: DOCKER_CONFIG, else ~/.docker. */
function ownConfigDir(env) {
  return env.DOCKER_CONFIG || path.join(os.homedir(), '.docker');
}

/** The keys of the controller's own config.json a run keeps: how its docker reaches the network and where its plugins are. Never a credential, a store or a context. */
const KEPT_KEYS = ['proxies', 'cliPluginsExtraDirs'];

/** What the temporary config.json says: the kept keys of the controller's own config.json, or null when it has none of them or cannot be read. */
function keptConfig(realConfigDir) {
  try {
    const own = JSON.parse(readFileSync(path.join(realConfigDir, 'config.json'), 'utf8'));
    const kept = Object.fromEntries(KEPT_KEYS.filter((key) => own?.[key] !== undefined).map((key) => [key, own[key]]));
    return Object.keys(kept).length > 0 ? kept : null;
  } catch {
    return null;
  }
}

/** The folder name a run may be told to use (AIM_GHCR_CONFIG) starts with this: a run empties and removes that folder, so it must be one made for it. */
const GIVEN_PREFIX = 'aim-ghcr-';

/** A folder named by the caller: an absolute path whose last name starts with `aim-ghcr-`; else a thrown message. */
function givenFolder(given) {
  if (!path.isAbsolute(given) || !path.basename(given).startsWith(GIVEN_PREFIX)) {
    throw new Error(`AIM_GHCR_CONFIG must be an absolute path whose last name starts with ${GIVEN_PREFIX}: '${given}'`);
  }
  return given;
}

/**
 * Makes the temporary Docker config: a folder of its own (mode 0700), or the folder the caller names in `given` (created fresh: emptied first when it exists, so a token an
 * earlier run left there is gone). The Jenkinsfile names one so that it can remove it itself when this process is killed (an abort, a timeout, the machine's out-of-memory
 * killer) before the finally of this run could. Into it go the controller's own `proxies` and `cliPluginsExtraDirs` (so docker reaches the network and finds its plugins as it
 * does outside a run), and, when the controller's own buildx is a CLI plugin in its own config folder (which a different DOCKER_CONFIG cannot see), a link to it: a symbolic
 * link, else a copy. A plugin in a system folder needs nothing. The daemon is reached through the default socket or DOCKER_HOST, not through a named context, so the controller's
 * contexts are left behind on purpose. Returns the folder.
 */
function makeConfig({ realConfigDir, given }) {
  let dir;
  if (given) {
    dir = givenFolder(given);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  } else {
    dir = mkdtempSync(path.join(os.tmpdir(), GIVEN_PREFIX));
  }
  const kept = keptConfig(realConfigDir);
  if (kept !== null) writeFileSync(path.join(dir, 'config.json'), JSON.stringify(kept), { mode: 0o600 });
  const plugin = path.join(realConfigDir, 'cli-plugins', 'docker-buildx');
  if (existsSync(plugin)) {
    mkdirSync(path.join(dir, 'cli-plugins'));
    const linked = path.join(dir, 'cli-plugins', 'docker-buildx');
    try {
      symlinkSync(plugin, linked);
    } catch {
      copyFileSync(plugin, linked);
    }
  }
  return dir;
}

/** The platforms an `imagetools inspect` lists (the `Platform:` lines), the `unknown/unknown` entries of attestations left out. A variant (`linux/arm64/v8`) is checked by the caller. */
const platformsOf = (text) =>
  String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('Platform:'))
    .map((line) => line.slice('Platform:'.length).trim())
    .filter((platform) => platform !== 'unknown/unknown');

/**
 * One run's docker calls. `step(what, args, { ghcr, ...opts })` says `what` first; its failure is a refusal (exit 3) only for a step that talks to ghcr.io and only when
 * GitHub's own words say so. `requirePlatform(ref, args, want)` proves an image is the platform it is about to be pushed as, else nothing of it is pushed.
 */
function stepsOf({ run, say, withConfig }) {
  const step = (what, args, { ghcr = false, ...opts } = {}) => {
    say(what);
    try {
      return run(args, { ...withConfig, ...opts });
    } catch (error) {
      if (ghcr && isRefusal(error)) throw new Refused(`${what}: GitHub refused it (${firstLine(error)})`);
      throw new Error(`${what} failed: ${firstLine(error)}`);
    }
  };
  const requirePlatform = (ref, args, want) => {
    const got = String(step(`checking the platform of ${ref}`, args)).trim();
    if (got !== want) throw new Error(`${ref} is ${got}, not ${want}: it is not pushed`);
  };
  return { step, requirePlatform };
}

/** Both platform images, pushed under their own tags: the controller's amd64 image, then the arm64 image the daemon pulls from the private registry. */
function pushBoth({ commands, env, version, steps }) {
  const tags = ghcrTags(version);
  const { step, requirePlatform } = steps;
  requirePlatform(`${env.TARGET}:${version}`, commands.checkAmd64, 'linux/amd64');
  step(`tagging ${tags.amd64}`, commands.tagAmd64);
  step(`pushing ${tags.amd64}`, commands.pushAmd64, { ghcr: true, show: true });

  step(`pulling ${env.TARGET}:${version}-arm64 (linux/arm64, through the daemon)`, commands.pull, { show: true });
  requirePlatform(`${env.TARGET}:${version}-arm64`, commands.checkArm64, 'linux/arm64');
  step(`tagging ${tags.arm64}`, commands.tagArm64);
  step(`pushing ${tags.arm64}`, commands.pushArm64, { ghcr: true, show: true });
}

/** The two multi-arch tags are made, and each is read back from the registry: it must list both platforms. */
function makeAndVerifyIndex({ commands, version, steps, say }) {
  const tags = ghcrTags(version);
  steps.step(`making the multi-arch tags ${tags.index.join(' and ')}`, commands.create, { ghcr: true, show: true });
  for (const [args, tag] of [[commands.inspect, tags.index[0]], [commands.inspectLatest, tags.index[1]]]) {
    const listed = platformsOf(steps.step(`verifying ${tag}`, args, { ghcr: true }));
    const lacking = ['linux/amd64', 'linux/arm64'].filter((want) => !listed.some((p) => p === want || p.startsWith(`${want}/`)));
    if (lacking.length > 0) throw new Error(`${tag} does not list ${lacking.join(' and ')} (it lists ${listed.join(', ') || 'nothing'})`);
    say(`${tag} lists ${listed.join(' and ')}`);
  }
}

/** What is done before a docker call is made: the exit code of a run that must stop now, or null. */
function precheck({ env, say }) {
  if (!VERSION_FORM.test(env.VERSION ?? '')) {
    say(`ghcr: VERSION must be digits.digits.digits, not '${env.VERSION ?? ''}'`);
    return EXIT_FAILED;
  }
  if (!env.GITHUB_USER || !env.GITHUB_TOKEN) {
    say(`GitHub images SKIPPED: GITHUB_USER or GITHUB_TOKEN is empty (${REFUSED_NOTE})`);
    return EXIT_REFUSED;
  }
  if (!env.TARGET) {
    say('ghcr: TARGET (the private registry repository) is not set');
    return EXIT_FAILED;
  }
  return null;
}

/** The last thing a run does: what it made on this machine is removed by name (a failure is a warning, never the exit code), then its Docker config. */
function cleanUp({ commands, run, say, withConfig, config }) {
  for (const args of commands.remove) {
    try {
      run(args, withConfig);
      say(`removed ${args[2]}`);
    } catch (error) {
      say(`WARNING ${args[2]} was not removed (${firstLine(error)})`);
    }
  }
  rmSync(config, { recursive: true, force: true });
  say('removed the temporary Docker config (no credential stays on this machine)');
}

/**
 * Publishes the images of v<VERSION>. Returns the exit code and says what happened through `log`. `run(args, { env, input, show })` runs docker (the real one is `realDocker`) and returns
 * its stdout, throwing an error (with `.stderr`) when docker fails. `realConfigDir` is the controller's own Docker config folder (default: DOCKER_CONFIG, else ~/.docker).
 */
export function publishImages({ env, run, log, realConfigDir }) {
  const token = env.GITHUB_TOKEN ?? '';
  // every line passes this filter: a token that came back in a docker error must not reach the build log
  const say = (line) => log(token === '' ? line : String(line).replaceAll(token, '***'));
  const stopped = precheck({ env, say });
  if (stopped !== null) return stopped;
  const version = env.VERSION;
  const commands = commandsFor({ version, target: env.TARGET });
  let config;
  try {
    config = makeConfig({ realConfigDir: realConfigDir ?? ownConfigDir(process.env), given: env.AIM_GHCR_CONFIG });
  } catch (error) {
    say(`GitHub images FAILED: the temporary Docker config could not be made (${firstLine(error)})`);
    return EXIT_FAILED;
  }
  const withConfig = { env: { DOCKER_CONFIG: config } };
  const steps = stepsOf({ run, say, withConfig });
  try {
    say(`GitHub images: ${IMAGE}:${version} (linux/amd64, linux/arm64) from ${env.TARGET}`);
    say('checking that docker buildx answers');
    try {
      run(commands.version, withConfig);
    } catch (error) {
      throw new Error(`docker buildx does not answer under a Docker config of its own (${firstLine(error)}): install the buildx plugin for the controller's docker (a system plugin folder, or ~/.docker/cli-plugins)`);
    }
    steps.step('logging in to ghcr.io (the token on stdin)', commands.login(env.GITHUB_USER), { ghcr: true, input: token });
    pushBoth({ commands, env, version, steps });
    makeAndVerifyIndex({ commands, version, steps, say });
    const tags = ghcrTags(version);
    say(`GitHub images ${IMAGE}:${version} published (linux/amd64, linux/arm64); also ${IMAGE}:latest, and the per-arch tags ${tags.amd64} and ${tags.arm64}`);
    return EXIT_PUBLISHED;
  } catch (error) {
    if (error instanceof Refused) {
      say(`GitHub images SKIPPED: ${error.message}; ${REFUSED_NOTE}`);
      return EXIT_REFUSED;
    }
    say(`GitHub images FAILED: ${error.message}`);
    return EXIT_FAILED;
  } finally {
    cleanUp({ commands, run, say, withConfig, config });
  }
}

/**
 * The real docker: an argument array, no shell, the environment of this process plus `env`. `input` is written to its stdin (the token). `show`: its standard output goes to the build
 * log as it comes. Its standard error is kept (a refusal is read from it) and also written to this process's standard error. Throws, with `.stderr`, when docker exits non-zero.
 */
export function realDocker(args, { env = {}, input, show = false, command = DOCKER } = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    input,
    env: { ...process.env, ...env },
    stdio: [input === undefined ? 'ignore' : 'pipe', show ? 'inherit' : 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const stderr = String(result.stderr ?? '');
  if (stderr !== '') process.stderr.write(stderr);
  if (result.status !== 0) {
    throw Object.assign(new Error(`docker ${args[0]} exited ${result.status}: ${stderr.split(/\r?\n/)[0]}`), { stderr, status: result.status });
  }
  return String(result.stdout ?? '');
}

/** Runs one command; returns the exit code. Deps are injectable for the tests. */
export function runCommand(argv, env, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const [command] = argv;
  if (command === 'tags') {
    if (!VERSION_FORM.test(env.VERSION ?? '')) {
      log(`ghcr: VERSION must be digits.digits.digits, not '${env.VERSION ?? ''}'`);
      return EXIT_FAILED;
    }
    const tags = ghcrTags(env.VERSION);
    for (const tag of [tags.amd64, tags.arm64, ...tags.index]) log(tag);
    return EXIT_PUBLISHED;
  }
  if (command === 'publish') {
    return publishImages({ env, run: deps.run ?? realDocker, log, realConfigDir: deps.realConfigDir });
  }
  log('usage: ci-ghcr.mjs tags|publish');
  return EXIT_USAGE;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runCommand(process.argv.slice(2), process.env);
}
