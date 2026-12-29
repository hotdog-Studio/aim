#!/usr/bin/env node
// Builds the Linux AppImage in a container of the build image (scripts/appimage-image.mjs: Ubuntu 22.04, so the result runs on Ubuntu 22.04 and newer).
//
//   node scripts/appimage-build.mjs --arch x64|arm64 --version <MAJOR.MINOR.PATCH> --out <folder> [--memory 3g] [--name <container name>] [--headless-start] [--min-free <size> [--min-free-cached <size>]] [--remove-older-images]
//
// `git archive HEAD` goes into `docker run -i` on stdin; inside, a script unpacks it and runs the steps below in order, each named in the log. A step that fails ends the run with
// its own exit code (STEP_EXIT_BASE + its place), which says here which step it was. The container is not started with --rm, so that it can be committed once it ended, and
// `docker rm -f` removes it in every outcome (a stop signal included). The pnpm store, the fetched tools and the packager's downloads live in three named volumes per
// architecture, so a later build downloads nothing it already has; each download is pinned by a checksum or an exact version. The container is never privileged.
//
// Once the build container ended well it is committed to an image of its own, and the app smoke (scripts/preflight-app.mjs) runs on the AppImage in two containers made from that
// image, one after the other: with the sandbox on (under the seccomp profile of scripts/seccomp-userns.json, which lets Chromium make the user namespace its sandbox needs: the whole
// smoke) and with it off (under Docker's own profile, where the launcher switches the sandbox off itself: the first start only). They have no network, no capability and nothing
// mounted, and are never privileged. The build container is removed right after its commit (its tree is in the image, and a disk that holds it twice may be small). The AppImage and its update file are copied out only after both runs passed, from a
// container made from the smoke image and never started (`docker create`, then `docker cp`); a red run's logs are copied into the output folder first. Both smoke containers, that copy-out container, the image and the
// build container are removed in every outcome.
//
// With --headless-start the build makes ONE smoke run: the sandbox-off one (Docker's own profile, the first start only: the window's page is served and the tray is made or reported absent, then the
// app is stopped). The sandbox-on run is not made, so the board that builds the arm64 AppImage, which has no desktop and little memory, starts the app once and does not run the whole smoke. Nothing else changes:
// the steps, the memory cap, the commit, the copy-out only after that run passed, and the removal of what was made.
//
// The peak memory of the build container and of each smoke run is printed as a line (aim-appimage: peak memory of ...), read from the container's own cgroup when it ends, whatever the outcome. The cgroup's peak
// counts the page cache the files read and written left behind, so it is an upper bound (a build container that wrote much reads exactly its cap), and the line says so. It is
// information only: nothing judges it, and a container whose kernel offers neither cgroup file says the peak is unknown.
//
// With --min-free <size> (the syntax of --memory) the build first checks that the filesystem holding --out has at least that much free space, and fails at once, before anything is started, with one
// line that says where, how much is free and what the floor is. A small board whose disk holds the system, Docker's data and the agent's workspace together would otherwise fill the disk in the middle of the
// build; the check makes that a clear failure of its own. Without the option there is no floor and nothing is measured.
//
// With --min-free-cached <size> (and --min-free, the higher or equal one) the floor follows what is cached: the build looks first whether its build image is already here (the same `docker image inspect` the
// image check makes). The image there, it needs less room (it does not make the image) and --min-free-cached applies; the image to be made, --min-free applies. The line that refuses says which floor applied and why.
//
// With --remove-older-images the build first removes the build images of its architecture that are older than the one it uses (`docker image rm <tag>`, by tag, one log line each, never the current one, never
// with -f, never a prune): a change to the build image's inputs makes another tag and nothing else removes the old one, and the disk of a small board would keep them all. It runs before the room check, so that
// the space it frees counts; a removal that fails is logged and the check decides.
//
// Everything that touches the system is injected (`deps`: `start` and `runSync` of scripts/run.mjs, `mkdir`, `removeFile`, `statfs`, `log`), so scripts/appimage-build.test.mjs drives it with a fake
// Docker. `main` wires the real ones. Exit codes: 0 built; 1 the build failed; 2 a bad command line.
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, statfs as fsStatfs } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { APPIMAGE_ARCHES, appImageImageTag, CACHE_DIRS, ensureAppImageImage, exitCodeOf } from './appimage-image.mjs';
import { appImageFileName, updateFileName } from './appimage-names.mjs';
import { removeOnSignal } from './lane-run.mjs';
import { runner } from './run.mjs';

const ROOT = path.join(import.meta.dirname, '..');

/** Where the archive is unpacked in the container, and the packager's output folder under it (`dist/desktop`). */
const CONTAINER_SRC = '/home/builder/src';
export const CONTAINER_OUT = path.posix.join(CONTAINER_SRC, 'dist', 'desktop');

/** The first exit code of the steps: step number `i` ends the container with `STEP_EXIT_BASE + i` (above the codes a shell or docker use for themselves). */
export const STEP_EXIT_BASE = 20;

const DEFAULT_MEMORY = '3g';

/** The seccomp profile of the checkout the sandbox-on smoke runs under (the docker client reads the file from here). */
export const SECCOMP_FILE = path.join(ROOT, 'scripts', 'seccomp-userns.json');

/** The two runs of the app smoke, in order: the sandbox on (the whole smoke), then off (the first start only). */
export const SMOKE_MODES = ['on', 'off'];

/** The runs a build makes: both, or with a headless start the sandbox-off run alone. */
export const smokeModes = ({ headlessStart }) => (headlessStart ? ['off'] : SMOKE_MODES);

/**
 * The shell function that prints the peak memory of the container it runs in, as one line of its own on stderr, naming `$1` and saying that the number includes the page cache, so it is an upper bound: the cgroup v2 file (kernel 5.19 and newer), else the cgroup v1 file,
 * else "unknown". It always returns 0, so it never changes what a container ends with. One line, so a test pins it exactly.
 */
export const PEAK_FUNCTION =
  'peak_line() { for f in /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory/memory.max_usage_in_bytes; do if [ -r "$f" ] && read -r bytes < "$f"; then case "$bytes" in \'\'|*[!0-9]*) ;; *) echo "aim-appimage: peak memory of $1, page cache included (an upper bound): $((bytes / 1048576)) MiB ($f)" >&2; return 0;; esac; fi; done; echo "aim-appimage: peak memory of $1: unknown" >&2; return 0; }';

/** Where the smoke leaves its logs when it ends red, in its container. */
const SMOKE_LOGS = path.posix.join(CONTAINER_SRC, 'dist', 'desktop-smoke-logs');

/** The image the build container is committed to, and the name of the smoke container of one run: both made from the build container's own name. */
export const smokeImageTag = (name) => `aim-appimage-smoke:${name}`;
export const smokeName = (name, mode) => `${name}-smoke-${mode}`;

// The AppImage's file names are scripts/appimage-names.mjs's (the release's bookkeeping reads them too); this file keeps exporting them for its own callers.
export { appImageFileName, updateFileName };

/**
 * The steps the container runs, in order: `{ name, command }`. There is no step of `build:app` of its own: `build:desktop` makes its own server folder (`dist/desktop-aim`, with AIM's own Node and
 * the fetched tools) and nothing of a Linux build reads `dist/aim`, so a second build of the web and the worker would only cost minutes and memory. The packaged app's smoke is no step of this
 * container: it runs in two containers of its own, made from this one once it ended well (`smokeRunArgs`).
 */
export function buildSteps({ arch, version }) {
  return [
    { name: 'unpack the source', command: 'tar -xf -' },
    { name: 'stamp the version', command: `env VERSION=${version} node scripts/ci-desktop.mjs stamp` },
    { name: 'install the dependencies', command: 'corepack pnpm install --frozen-lockfile' },
    { name: 'fetch the tools', command: `corepack pnpm tools:fetch --replace --to=${toolsDir(arch)}` },
    { name: 'build the AppImage', command: `corepack pnpm build:desktop --target=linux --arch=${arch} --fetch` },
  ];
}

/**
 * The folder `tools:fetch` fills and the build reads (`AIM_BUNDLED_TOOLS_DIR`): the platform's folder inside the tools volume. The build owns that volume, so its fetch passes `--replace`: a folder an
 * earlier build fetched that is not what the manifest says now (a set that gained a package, a program at another version) is removed and fetched again, with no step by hand.
 */
const toolsDir = (arch) => `${CACHE_DIRS.tools}/linux-${arch}`;

/**
 * The shell script `docker run` runs (`sh -c`). It stands in the folder of the unpacked archive, points the caches at the volumes, and runs each step through `step`, which
 * prints the step's name to stderr and, when the step fails, its name again with the exit code, then ends the container with the step's own code. An EXIT trap prints the container's peak memory
 * (PEAK_FUNCTION) at every end, a failed step's included. stdin is the archive.
 */
export function buildScript({ arch, version }) {
  const env = [
    `npm_config_store_dir=${CACHE_DIRS.pnpm}/store`,
    `COREPACK_HOME=${CACHE_DIRS.pnpm}/corepack`,
    'COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
    `ELECTRON_CACHE=${CACHE_DIRS.packager}/electron`,
    `ELECTRON_BUILDER_CACHE=${CACHE_DIRS.packager}/builder`,
    `AIM_BUNDLED_TOOLS_DIR=${toolsDir(arch)}`,
    'CYPRESS_INSTALL_BINARY=0',
    'NO_UPDATE_NOTIFIER=1',
    'npm_config_update_notifier=false',
  ];
  const steps = buildSteps({ arch, version }).map((step, index) => `step ${STEP_EXIT_BASE + index} '${step.name}' ${step.command}`);
  return [
    'set -u',
    `export ${env.join(' ')}`,
    'step() { code=$1; name=$2; shift 2; echo "aim-appimage: step: $name" >&2; "$@" || { status=$?; echo "aim-appimage: step failed: $name (exit $status)" >&2; exit "$code"; }; }',
    PEAK_FUNCTION,
    'trap \'peak_line "the build container"\' EXIT',
    `mkdir -p ${CONTAINER_SRC} "$AIM_BUNDLED_TOOLS_DIR" && cd ${CONTAINER_SRC} || exit 1`,
    ...steps,
    '',
  ].join('\n');
}

/** The arguments of `docker run` for the build: the memory cap as both limits, the three volumes of the architecture, the container's name, never privileged and no `--rm`. */
export function runArgs({ tag, arch, version, memory, name }) {
  const volumes = Object.entries(CACHE_DIRS).flatMap(([cache, dir]) => ['-v', `aim-appimage-${cache}-${arch}:${dir}`]);
  return ['run', '-i', '--name', name, '--memory', memory, '--memory-swap', memory, ...volumes, '--user', 'builder', tag, 'sh', '-c', buildScript({ arch, version })];
}

/** The shell a smoke run goes through (`sh -c`, the smoke's words as its arguments `"$@"`): it runs them, prints the run's peak memory (PEAK_FUNCTION) and ends with the smoke's own exit code, which says whether it passed. */
function smokeScript(mode) {
  return [PEAK_FUNCTION, '"$@"', 'status=$?', `peak_line "the smoke run with the sandbox ${mode}"`, 'exit "$status"', ''].join('\n');
}

/**
 * The arguments of `docker run` for one smoke run, from `image` (the committed build container, whose tree holds the AppImage): the build's memory cap as both limits, no network, the builder user, an
 * init, 1 GiB of shared memory (Chromium's), no new privileges, no capability, at most 2048 processes, the tree's own folder as the working folder, nothing mounted, never privileged and no `--rm` (the
 * logs of a red run are copied out of the stopped container). `mode` 'on' adds the checkout's seccomp profile; 'off' keeps Docker's default and runs the first start only. `name`, `arch`, `version` and `memory` are the build's.
 * The smoke's words run through `sh -c` (`smokeScript`), which adds the run's peak memory line and ends with the smoke's own exit code.
 */
export function smokeRunArgs({ image, arch, version, memory, name, mode }) {
  const profile = mode === 'on' ? ['--security-opt', `seccomp=${SECCOMP_FILE}`] : [];
  const only = mode === 'on' ? [] : ['--first-start-only'];
  const smoke = ['xvfb-run', '-a', 'node', 'scripts/preflight-app.mjs', `--appimage=dist/desktop/${appImageFileName(version, arch)}`, `--expect-sandbox=${mode}`, ...only];
  return ['run', '--name', smokeName(name, mode), '--network', 'none', '--user', 'builder', '--init', '--shm-size=1g', '--security-opt', 'no-new-privileges', ...profile, '--cap-drop', 'ALL', '--pids-limit', '2048', '--memory', memory, '--memory-swap', memory, '--workdir', CONTAINER_SRC, image, 'sh', '-c', smokeScript(mode), 'sh', ...smoke];
}

/** The name of the container the copy-out reads: made from the smoke image, never started. */
export const copyName = (name) => `${name}-copy`;

/**
 * The `docker` commands that remove what a build made, in the order they must run: the smoke containers `smokes` (their runs), the copy-out container when `copy` (it is made from the smoke image, so it goes
 * before it), the smoke image when `image`, and the build container.
 */
export function removalArgs({ name, smokes, copy, image }) {
  return [...smokes.map((mode) => ['rm', '-f', smokeName(name, mode)]), ...(copy ? [['rm', '-f', copyName(name)]] : []), ...(image ? [['image', 'rm', '-f', smokeImageTag(name)]] : []), ['rm', '-f', name]];
}

/** What a stop signal removes: everything a build with these options may have made, whichever step it was in (a headless start never made the sandbox-on container). */
export function stopRemovals({ name, headlessStart }) {
  return removalArgs({ name, smokes: smokeModes({ headlessStart }), copy: true, image: true });
}

/** Runs one `docker` removal and says so in the log when it did not end well: a removal never fails a build. */
function removeQuietly(args, deps) {
  const removed = deps.runSync('docker', args);
  if (removed.status !== 0) deps.log(`docker ${args.join(' ')} ended with exit ${removed.status}`);
}

/** A size as docker writes it: a number and k, m or g (case ignored). */
const SIZE = /^[1-9]\d*[kmg]$/i;

/** The bytes of a size that passed `SIZE`: k, m and g are powers of 1024, as docker reads them. */
export function sizeBytes(size) {
  return Number.parseInt(size, 10) * 1024 ** ('kmg'.indexOf(size.at(-1).toLowerCase()) + 1);
}

/** The first thing wrong with the options of a build, as a sentence naming the option, or undefined. */
export function optionProblem({ arch, version, out, memory, name, minFree, minFreeCached }) {
  if (!APPIMAGE_ARCHES.includes(arch)) return `--arch must be ${APPIMAGE_ARCHES.join(' or ')} (got '${arch}')`;
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) return `--version must be MAJOR.MINOR.PATCH (got '${version}')`;
  if (typeof out !== 'string' || out === '') return '--out must be a folder';
  if (!SIZE.test(memory ?? '')) return `--memory must be a size such as 3g (got '${memory}')`;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name ?? '')) return `--name must be a container name of letters, digits, '_', '.' and '-' (got '${name}')`;
  return floorProblem({ minFree, minFreeCached });
}

/** The first thing wrong with the floors of free space (`--min-free`, and `--min-free-cached` for a build image that is already here), or undefined. */
function floorProblem({ minFree, minFreeCached }) {
  if (minFree !== undefined && !SIZE.test(minFree)) return `--min-free must be a size such as 10g (got '${minFree}')`;
  if (minFreeCached === undefined) return undefined;
  if (!SIZE.test(minFreeCached)) return `--min-free-cached must be a size such as 9g (got '${minFreeCached}')`;
  if (minFree === undefined) return '--min-free-cached needs --min-free (the floor when the build image has to be made)';
  if (sizeBytes(minFreeCached) > sizeBytes(minFree)) return `--min-free-cached (${minFreeCached}) must not be above --min-free (${minFree})`;
  return undefined;
}

/** The names of the options the command line takes, each with a value. */
const OPTION_NAMES = new Set(['--arch', '--version', '--out', '--memory', '--name', '--min-free', '--min-free-cached']);

/** The options that take no value: the build makes the sandbox-off smoke run alone (`smokeModes`); the build removes the older build images of its architecture first (`removeOlderBuildImages`). */
const HEADLESS_START = '--headless-start';
const REMOVE_OLDER_IMAGES = '--remove-older-images';
const FLAGS = new Set([HEADLESS_START, REMOVE_OLDER_IMAGES]);

/**
 * The options of a command line: `{ options }` (`out` resolved against `cwd`, `memory` defaulted, `name` left undefined when not given: `main` makes one, `minFree` and `minFreeCached` undefined when not given, `headlessStart` and `removeOlderImages` false unless the flag is given
 * anywhere among them) or `{ error }`. The name is checked only when given, the rest always, so that nothing starts on a wrong value.
 */
export function parseArgs(argv, cwd = process.cwd()) {
  const headlessStart = argv.includes(HEADLESS_START);
  const removeOlderImages = argv.includes(REMOVE_OLDER_IMAGES);
  const pairs = argv.filter((arg) => !FLAGS.has(arg));
  const given = {};
  for (let at = 0; at < pairs.length; at += 2) {
    const option = pairs[at];
    if (!OPTION_NAMES.has(option)) return { error: `unknown option ${option}` };
    if (pairs[at + 1] === undefined) return { error: `${option} needs a value` };
    given[option.slice(2)] = pairs[at + 1];
  }
  for (const required of ['arch', 'version', 'out']) if (given[required] === undefined) return { error: `--${required} is required` };
  const options = { arch: given.arch, version: given.version, out: path.resolve(cwd, given.out), memory: given.memory ?? DEFAULT_MEMORY, name: given.name, headlessStart, minFree: given['min-free'], minFreeCached: given['min-free-cached'], removeOlderImages };
  const problem = optionProblem({ ...options, name: options.name ?? 'placeholder' });
  return problem === undefined ? { options } : { error: problem };
}

/** Free bytes as GiB with one decimal, for the one line that says there is no room (the line also gives the bytes, so a miss of one block never reads as two equal numbers). */
const gib = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/**
 * The free bytes of the filesystem holding `folder`, or of the nearest folder above it that exists (`out` may not have been made yet): `{ folder, free }`, free being the blocks a user may take
 * times the block size. Any error of `statfs` but a missing folder is thrown.
 */
async function freeSpace(folder, statfs) {
  try {
    const stats = await statfs(folder);
    return { folder, free: Number(stats.bavail) * Number(stats.bsize) };
  } catch (error) {
    const parent = path.dirname(folder);
    if (error.code !== 'ENOENT' || parent === folder) throw error;
    return freeSpace(parent, statfs);
  }
}

/**
 * The one line that says a build has no room, or undefined when the filesystem holding `out` has `minFree` (a size) or more free. The workspace and Docker's data share one disk on the small board this
 * is for, so the workspace's filesystem is the one measured. `because` (when there are two floors) says why this one applied.
 */
export async function roomProblem({ out, minFree, because, statfs }) {
  const { folder, free } = await freeSpace(out, statfs);
  const floor = sizeBytes(minFree);
  if (free >= floor) return undefined;
  const why = because === undefined ? '' : `: ${because}`;
  return `not enough room: ${folder} has ${gib(free)} (${free} bytes) free and the floor is ${minFree} (${gib(floor)}, ${floor} bytes${why}); make room on that disk`;
}

/**
 * The floor that applies: `o.minFree` alone, or with `o.minFreeCached` the lower one when the build image `tag` is already here (a build then needs less room: it does not make the image) and the higher one when it
 * has to be made. `because` says which, for the line that refuses.
 */
function floorOf(o, tag, deps) {
  if (o.minFreeCached === undefined) return { size: o.minFree, because: undefined };
  const here = deps.runSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status === 0;
  return here ? { size: o.minFreeCached, because: 'the build image is here' } : { size: o.minFree, because: 'the build image has to be made' };
}

/**
 * Removes the build images of `arch` older than `keep`, by tag, each with one line in the log: only `<repository>:<arch>-<12 hex>` names of the build image's own repository, never `keep`, never with `-f` (an image a
 * container still uses stays, and says so), never a prune. A removal or a listing that fails is logged and the build goes on: the check of the room decides. A change to the build image's inputs makes another tag and
 * nothing else removes the old one, so a small board's disk would keep every one.
 */
function removeOlderBuildImages({ arch, keep, deps }) {
  const prefix = `${keep.slice(0, keep.indexOf(':'))}:${arch}-`;
  const listed = deps.runSync('docker', ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', '--filter', `reference=${prefix}*`]);
  if (listed.status !== 0) {
    deps.log(`could not list the older build images: ${String(listed.stderr ?? '').trim()}`);
    return;
  }
  const older = String(listed.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((tag) => tag !== keep && tag.startsWith(prefix) && /^[0-9a-f]{12}$/.test(tag.slice(prefix.length)));
  for (const tag of older) {
    deps.log(`removing an older build image: ${tag}`);
    const removed = deps.runSync('docker', ['image', 'rm', tag]);
    if (removed.status !== 0) deps.log(`could not remove the older build image ${tag}: ${String(removed.stderr ?? '').trim()}`);
  }
}

/** The sentence for a container that ended with `code`: the step it names, or its own exit code. */
function failureText(code, { arch, version, memory }) {
  const step = buildSteps({ arch, version })[code - STEP_EXIT_BASE];
  if (step !== undefined) return `the step '${step.name}' failed (exit ${code})`;
  const hint = code === 137 ? ` (killed: the memory limit ${memory} is the usual cause)` : '';
  return `the container ended with exit ${code}${hint}`;
}

/** Why `child` could not start (its error's message), or undefined when it started and ended. */
const startErrorOf = (child) =>
  new Promise((resolve) => {
    child.once('error', (error) => resolve(error.message));
    child.once('close', () => resolve(undefined));
  });

/**
 * Runs the build container: `git archive HEAD` into `docker run -i`. Resolves with `{ code, archiveCode, startError }`, the exit codes of the container and of git, and why git could not start (undefined when it did) (a container that
 * ended early makes git fail on its pipe, so the container's code is read first).
 */
async function runContainer({ tag, o, deps }) {
  const archive = deps.start('git', ['archive', '--format=tar', 'HEAD'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const docker = deps.start('docker', runArgs({ tag, ...o }), { stdio: ['pipe', 'inherit', 'inherit'] });
  docker.stdin.on('error', () => undefined); // a container that ended before it read the archive says why through its exit code
  archive.stdout.pipe(docker.stdin);
  // git that cannot start sends nothing and ends nothing: the container's stdin is ended here, or `tar -xf -` in it would wait for an archive until the stage's own bound
  archive.on('error', () => docker.stdin.end());
  const [code, archiveCode, startError] = await Promise.all([exitCodeOf(docker, deps.log), exitCodeOf(archive, deps.log, 'git'), startErrorOf(archive)]);
  return { code, archiveCode, startError };
}

/** `docker cp` of one file of the copy-out container into `out`: the path it was copied to, or undefined with docker's words in `reason` when it could not. */
function copyOut({ name, file, out, deps }) {
  const to = path.join(out, file);
  const from = path.posix.join(CONTAINER_OUT, file);
  const copied = deps.runSync('docker', ['cp', `${name}:${from}`, to]);
  return copied.status === 0 ? { path: to, from } : { path: undefined, from, reason: String(copied.stderr ?? '').trim() };
}

/**
 * The smoke of the AppImage the build container made: commits the container to an image (`made.image` says it exists) and removes the build container, whose tree the image holds (a removal that fails is logged and the
 * finally tries again), then runs the sandbox-on and the sandbox-off smoke in containers of their own, one after
 * the other (`smokeModes`: with a headless start, the sandbox-off run alone; `made.smokes` lists the ones started). A run that ends red has its logs copied into `out` and ends the build, naming the run; the next run is not started.
 */
async function runSmokes({ o, out, made, deps }) {
  const image = smokeImageTag(o.name);
  const committed = deps.runSync('docker', ['commit', o.name, image]);
  if (committed.status !== 0) throw new Error(`AppImage build failed: docker commit of ${o.name} ended with exit ${committed.status}: ${String(committed.stderr ?? '').trim()}`);
  made.image = true;
  removeQuietly(['rm', '-f', o.name], deps);
  for (const mode of smokeModes(o)) {
    made.smokes.push(mode);
    deps.log(`smoke with the sandbox ${mode} in container ${smokeName(o.name, mode)}`);
    const child = deps.start('docker', smokeRunArgs({ image, ...o, mode }), { stdio: ['ignore', 'inherit', 'inherit'] });
    const code = await exitCodeOf(child, deps.log); // NOSONAR S9382: the runs are one after the other, and the second is not started after a red first
    if (code !== 0) throw new Error(`AppImage build failed: ${await redSmoke({ o, out, mode, code, deps })}`);
  }
}

/** What a red smoke run says: the run and its exit code, and where its logs were put (copied out of the stopped container into `out`; said so when it made none). */
async function redSmoke({ o, out, mode, code, deps }) {
  const container = smokeName(o.name, mode);
  const to = path.join(out, `smoke-logs-sandbox-${mode}`);
  await deps.mkdir(out);
  const copied = deps.runSync('docker', ['cp', `${container}:${SMOKE_LOGS}`, to]);
  const said = copied.status === 0 ? `its logs are in ${to}` : `it left no logs in ${container}:${SMOKE_LOGS} (${String(copied.stderr ?? '').trim()})`;
  deps.log(copied.status === 0 ? `logs of the smoke with the sandbox ${mode}: ${to}` : `no logs of the smoke with the sandbox ${mode}: ${said}`);
  return `the smoke with the sandbox ${mode} failed (exit ${code}); ${said}`;
}

/**
 * Builds the AppImage of `o.version` for `o.arch` from `git archive HEAD` in a container named `o.name` with `o.memory` as its memory and swap limit, runs the app smoke on it (once with the sandbox
 * on and once with it off, in containers of their own: `runSmokes`; with `o.headlessStart`, the sandbox-off run alone), and only when every run passed copies it and its update file into `o.out` (an update file of this architecture already there is removed first, so a build that makes none leaves none). Resolves with
 * `{ appImage, updateFile }`, absolute paths. Throws, naming the failed step or the failed smoke run, when the build or a smoke run fails or the AppImage or its update file
 * is not where the packager writes it (the release needs the update file: the desktop app reads it to update itself); every container this made and the smoke image are removed in every outcome once the build was started. With `o.minFree` the room is checked first (`roomProblem`, through `deps.statfs`): too little fails
 * the build before anything starts. The copy-out reads a container made from the smoke image (`docker create`, never started) once every smoke run passed: the build container itself was removed after its commit.
 */
export async function buildAppImage(o, deps) {
  const problem = optionProblem(o);
  if (problem !== undefined) throw new Error(problem);
  const out = path.resolve(o.out);
  const current = appImageImageTag(o.arch);
  if (o.removeOlderImages) removeOlderBuildImages({ arch: o.arch, keep: current, deps });
  if (o.minFree !== undefined) {
    const { size, because } = floorOf(o, current, deps);
    const noRoom = await roomProblem({ out, minFree: size, because, statfs: deps.statfs });
    if (noRoom !== undefined) throw new Error(`AppImage build failed: ${noRoom}`);
  }
  const tag = await ensureAppImageImage(o.arch, deps);
  const made = { smokes: [], copy: false, image: false };
  try {
    deps.log(`building AIM ${o.version} for ${o.arch} in container ${o.name} (memory and swap ${o.memory})`);
    const { code, archiveCode, startError } = await runContainer({ tag, o, deps });
    if (startError !== undefined) throw new Error(`AppImage build failed: git could not start: ${startError}`); // the container's own code is then only the empty archive
    if (code !== 0) throw new Error(`AppImage build failed: ${failureText(code, o)}`);
    if (archiveCode !== 0) throw new Error(`AppImage build failed: git archive ended with exit ${archiveCode}`);
    await runSmokes({ o, out, made, deps });
    await deps.mkdir(out);
    await deps.removeFile(path.join(out, updateFileName(o.arch)));
    const copy = copyName(o.name);
    const created = deps.runSync('docker', ['create', '--name', copy, smokeImageTag(o.name)]);
    if (created.status !== 0) throw new Error(`AppImage build failed: docker create of ${copy} ended with exit ${created.status}: ${String(created.stderr ?? '').trim()}`);
    made.copy = true;
    const appImage = copyOut({ name: copy, file: appImageFileName(o.version, o.arch), out, deps });
    if (appImage.path === undefined) throw new Error(`AppImage build failed: no AppImage at ${copy}:${appImage.from} in the container (${appImage.reason})`);
    const update = copyOut({ name: copy, file: updateFileName(o.arch), out, deps });
    if (update.path === undefined) throw new Error(`AppImage build failed: no update file at ${copy}:${update.from} in the container (${update.reason})`);
    deps.log(`copied ${appImage.path} (update file ${update.path})`);
    return { appImage: appImage.path, updateFile: update.path };
  } finally {
    for (const args of removalArgs({ name: o.name, ...made })) removeQuietly(args, deps);
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error !== undefined) {
    console.error(`appimage-build: ${parsed.error}`);
    console.error('usage: appimage-build.mjs --arch x64|arm64 --version <MAJOR.MINOR.PATCH> --out <folder> [--memory 3g] [--name <container name>] [--headless-start] [--min-free <size> [--min-free-cached <size>]] [--remove-older-images]');
    return 2;
  }
  const options = { ...parsed.options, name: parsed.options.name ?? `aim-appimage-build-${parsed.options.arch}-${randomBytes(4).toString('hex')}` };
  const { start, runSync } = runner(ROOT, process.env);
  // A stop signal removes everything a build may have made, whichever step it was in.
  const remove = () => {
    for (const args of stopRemovals(options)) runSync('docker', args, { stdio: 'ignore' });
  };
  removeOnSignal({ proc: process, remove, exit: (code) => process.exit(code) });
  try {
    const built = await buildAppImage(options, { start, runSync, mkdir: (dir) => mkdir(dir, { recursive: true }), removeFile: (file) => rm(file, { force: true }), statfs: fsStatfs, log: console.log });
    console.log(`AppImage: ${built.appImage}`);
    console.log(`Update file: ${built.updateFile}`);
    return 0;
  } catch (error) {
    console.error(`appimage-build: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
