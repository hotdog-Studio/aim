#!/usr/bin/env node
// preflight:deb — the first real Debian package of the desktop app, built, read back and installed (design 6.10, Task 231):
//
//   corepack pnpm preflight:deb [--out=<folder>]
//   corepack pnpm preflight:deb --smoke=<a .deb file>     (only the app smoke below, on a package that exists: no build, no pull, no network)
//
// `preflight:linux` runs it last, after the Docker lane's two passes; it runs alone too. Four steps, every container named `aim-deb-...`, labelled for the gate (`aim-gate=<label>` when AIM_GATE_LABEL is set, so
// that the gate removes it when it stops or times out), bounded, and removed on success, on failure and on a signal. Nothing is mounted from the workspace (on Jenkins the agent is itself a container beside the
// Docker daemon, so a bind mount of a workspace path does not exist on the daemon's side) and no volume is left (`--rm`, and `docker rm -f -v`). The tree goes in as a tar stream, as the lane's does.
//
//   Build    in the lane image (scripts/lane-image.mjs: the packager's archives are a layer of it, so nothing is downloaded), as its unprivileged user: `build:desktop --target=linux --arch=x64` WITHOUT `--fetch`,
//            with `BUILD_NUMBER` set in the container's environment (the package's version must still carry no suffix).
//   Read back  in that same container with scripts/deb-check.mjs: the control fields, the control scripts, the entries, the menu entry, the links, the layout (scripts/deb-check.mjs lists them).
//   App smoke  in a fresh container of the lane image with the options of SMOKE_OPTIONS (no network, the unprivileged user, the repository's seccomp profile, every capability dropped, nothing mounted): the package unpacked with
//            `dpkg-deb -x`, a virtual display, and `node scripts/preflight-app.mjs --app=<unpacked>/opt/AIM`. It passes only on exit 0 with the line `preflight:app PASSED`; a red smoke ends the stage before the installs.
//   Install  in a fresh `debian:12` and a fresh `ubuntu:24.04` container (pulled by this stage; the image's digest is printed), root there, with Docker's own init and ONE added capability, CAP_SYS_PTRACE: Docker's default
//            root cannot read another user's /proc/<pid>/exe and environ as a real machine's root can, and the package's maintainer scripts then REFUSE rather than guess that no AIM runs. The package comes from the build
//            container through this machine's temporary folder (`docker exec <build> cat <file>` into a file, then `docker exec -i <install> cat > <file>`): a file, not a mount. scripts/deb-install-test.sh runs there and
//            scripts/deb-install.mjs judges what it printed.
//
// `--out=<folder>` copies the built package there (Task 233 archives it). One line per requirement, then a verdict line. What this does not prove is printed at the end and written in docs/testing.md.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, rmSync, statSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import console from 'node:console';
import path from 'node:path';
import process from 'node:process';
import { pipeline } from 'node:stream/promises';
import { clearTimeout, setTimeout } from 'node:timers';
import { pathToFileURL } from 'node:url';
import { isReleaseVersion } from '../apps/desktop/electron-builder.config.mjs';
import { artifactNames } from './build-desktop.mjs';
import { installRequirementsFor, parseSteps } from './deb-install.mjs';
import { ensureLaneImage, laneImageHere } from './lane-image.mjs';
import { removeOnSignal } from './lane-run.mjs';
import { runner } from './run.mjs';
import { loadManifest, nodeOf } from './tools-manifest.mjs';
import { workingTree } from './working-tree.mjs';

const ROOT = path.join(import.meta.dirname, '..');

/** The bounds of the stage, in seconds, in one table: each is a ceiling that kills what it bounds, none a measurement (the first real run replaces them). */
export const LIMITS = { build: 30 * 60, readBack: 10 * 60, tree: 10 * 60, copy: 10 * 60, pull: 10 * 60, install: 15 * 60, smoke: 20 * 60, quick: 120 };
/** The number the build container's BUILD_NUMBER holds: Jenkins sets one, and the package's version must not carry it. */
export const BUILD_NUMBER = '4242';
/** Where the build container keeps the fetched tools (the lane image's own architecture), and where the package is built. */
const TOOLS_FOLDER = '/opt/aim-tools/linux-x64';
const WORKSPACE = '/w';
/** The images the package is installed in, what each says it is, and which of them also runs the case without CAP_SYS_PTRACE. */
export const DISTROS = [
  { image: 'debian:12', osPattern: /^Debian GNU\/Linux 12 /, dropCapability: true },
  { image: 'ubuntu:24.04', osPattern: /^Ubuntu 24\.04/, dropCapability: false },
];
/** The install test's script, a file of the tested tree. */
export const INSTALL_SCRIPT = 'scripts/deb-install-test.sh';

/** The folder the package and the test script are put in, inside an install container. */
const INSTALL_FOLDER = '/tmp/aim-deb';

/** The seccomp profile of the smoke container, the repository's own file, as the checkout that runs the stage has it (the docker client reads it, so on Jenkins it is the agent's path). */
export const PROFILE = path.join(ROOT, 'scripts', 'seccomp-userns-test-container.json');

/** The folder the smoke container holds the package and its unpacked copy in (in the node user's home, the container's own, never a mount). */
const SMOKE_FOLDER = '/home/node/aim-smoke';

/**
 * The options of the smoke container beyond its name, label and image, and no others: no network; the unprivileged user; Docker's init, which reaps what the app leaves; a shared-memory folder of 1 GiB, which
 * Chromium needs; no gain of privilege through a set-uid program; the profile that lets Chromium make its user namespace and refuses the rest of what a container has no use for (scripts/seccomp-userns-test-container.mjs's
 * test says what it is and what it leaves open); every capability dropped; a ceiling on processes; and a memory ceiling. The ceilings are there to stop a runaway, not to squeeze a healthy run: the development PC's runs
 * peaked at 3.6 to 3.9 GiB under a limit of 4, almost all of it page cache of the two copies of the app, so the limit is 6 GiB, which has room and was not tested to bind. `--memory` bounds memory only: no `--memory-swap` is given, so where the host has swap Docker's default lets the container use as much again in swap, and the ceiling is softer than its number.
 */
export const SMOKE_OPTIONS = (profile) => [
  '--network', 'none', '--user', 'node', '--init', '--shm-size=1g', '--security-opt', 'no-new-privileges', '--security-opt', `seccomp=${profile}`, '--cap-drop', 'ALL', '--pids-limit', '2048', '--memory', '6g',
];

/**
 * What runs in the smoke container as its unprivileged user: the package unpacked by `dpkg-deb -x` (not installed: so chrome-sandbox keeps its mode and Chromium takes the user-namespace route), a virtual display waited
 * for with xdpyinfo for ten seconds at most, and the app smoke on the unpacked app. The script's exit code is the smoke's (the display is ended by the trap).
 */
export const SMOKE_SCRIPT = [
  'set -eu',
  `unpacked=${SMOKE_FOLDER}/unpacked`,
  'rm -rf "$unpacked" && mkdir -p "$unpacked"',
  `dpkg-deb -x ${SMOKE_FOLDER}/aim.deb "$unpacked"`,
  'export DISPLAY=:99',
  `Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >${SMOKE_FOLDER}/xvfb.log 2>&1 &`,
  'display=$!',
  "trap 'kill \"$display\" 2>/dev/null || true' EXIT",
  'tries=0',
  'until xdpyinfo >/dev/null 2>&1; do',
  '  tries=$((tries + 1))',
  '  if [ "$tries" -ge 50 ] || ! kill -0 "$display" 2>/dev/null; then',
  "    echo 'preflight:deb: the virtual display did not come up:'",
  `    cat ${SMOKE_FOLDER}/xvfb.log`,
  '    exit 1',
  '  fi',
  '  sleep 0.2',
  'done',
  "echo 'preflight:deb: the virtual display :99 is up'",
  'node scripts/preflight-app.mjs --app="$unpacked/opt/AIM"',
].join('\n');

/** What this stage does not prove, said in its output and in docs/testing.md. */
export const NOT_PROVEN = [
  'the INSTALLED app starting (the smoke starts the unpacked package as an unprivileged user in a container: the files are not root-owned, chrome-sandbox is not set-uid, and the AppArmor route Ubuntu 24.04 gives the sandbox is not taken)',
  '`aim --quit` reaching a real running AIM from a maintainer script (the stand-in is a copy of sleep, which fails any --quit)',
  'the AppArmor profile on Ubuntu 24.04 (a container has no AppArmor of its own)',
  'the menu entry and notifications on a real desktop',
  'a real desktop session and a session bus (the smoke runs on a virtual display with no bus)',
  'anything on arm64 (the desktop agents and Task 233)',
];

/** The exit code of a stage that ran nothing (a lane image that is not for x64): not 0, which says the package was built and installed, and not 1, which says it was not and should have been (the convention of automake's tests). */
export const SKIPPED_EXIT = 77;

/** The exit code of a stage's result: 0 passed, 1 failed, SKIPPED_EXIT skipped. */
export const exitCodeOf = (result) => {
  if (result.skipped === true) return SKIPPED_EXIT;
  return result.ok ? 0 : 1;
};

/** The names of the containers of a run: `aim-deb-<what>-<id>`. */
export const containerNames = (id) => ({ build: `aim-deb-build-${id}`, smoke: `aim-deb-smoke-${id}`, install: (image) => `aim-deb-${image.split(':')[0]}-${id}` });

/** `--label aim-gate=<label>` when the gate gave one. */
export const labelArgs = (label) => (label === undefined || label === '' ? [] : ['--label', `aim-gate=${label}`]);

/** Docker's commands of the stage, as argument lists (without `docker`): one place that builds each, so that a test reads them in the order the stage issues them. */
export const dockerCommands = {
  inspectArchitecture: (tag) => ['image', 'inspect', '--format', '{{.Architecture}}', tag],
  startBuild: ({ name, label, tag, seconds }) => ['run', '-d', '--rm', '--name', name, ...labelArgs(label), '--user', 'node', tag, 'sleep', String(seconds)],
  treeIn: (name) => ['exec', '-i', name, 'sh', '-c', `cd ${WORKSPACE} && tar -xf -`],
  build: (name) => ['exec', '-w', WORKSPACE, '-e', `BUILD_NUMBER=${BUILD_NUMBER}`, '-e', `AIM_BUNDLED_TOOLS_DIR=${TOOLS_FOLDER}`, name, 'timeout', '--kill-after=60', String(LIMITS.build), 'corepack', 'pnpm', 'build:desktop', '--target=linux', '--arch=x64'],
  check: (name, deb) => ['exec', '-w', WORKSPACE, name, 'sh', '-c', `rm -rf /tmp/aim-deb-ctl && mkdir /tmp/aim-deb-ctl && node scripts/deb-check.mjs --deb=dist/desktop/${deb} --unpacked=dist/desktop/linux-unpacked --scratch=/tmp/aim-deb-ctl`],
  findings: (name) => ['exec', name, 'sh', '-c', 'for f in /tmp/aim-deb-ctl/findings-*.txt; do [ -f "$f" ] && echo "== $f" && head -n 40 "$f"; done; true'],
  dangling: (name) => ['exec', '-w', `${WORKSPACE}/dist/desktop/linux-unpacked`, name, 'find', '.', '-xtype', 'l', '-printf', '%P\n'],
  checksum: (name, deb) => ['exec', '-w', `${WORKSPACE}/dist/desktop`, name, 'sha256sum', deb],
  copyOut: (name, deb) => ['exec', name, 'cat', `${WORKSPACE}/dist/desktop/${deb}`],
  remove: (name) => ['rm', '-f', '-v', name],
  pull: (image) => ['pull', image],
  digest: (image) => ['image', 'inspect', '--format', '{{index .RepoDigests 0}}', image],
  startInstall: ({ name, label, image, seconds }) => ['run', '-d', '--rm', '--init', '--cap-add', 'SYS_PTRACE', '--name', name, ...labelArgs(label), image, 'sleep', String(seconds)],
  putPackage: (name) => ['exec', '-i', name, 'sh', '-c', `mkdir -p ${INSTALL_FOLDER} && cat > ${INSTALL_FOLDER}/aim.deb && chmod 755 ${INSTALL_FOLDER} && chmod 644 ${INSTALL_FOLDER}/aim.deb`],
  startSmoke: ({ name, label, tag, seconds, profile }) => ['run', '-d', '--rm', '--pull', 'never', '--name', name, ...labelArgs(label), ...SMOKE_OPTIONS(profile), tag, 'sleep', String(seconds)],
  putSmokePackage: (name) => ['exec', '-i', name, 'sh', '-c', `mkdir -p ${SMOKE_FOLDER} && cat > ${SMOKE_FOLDER}/aim.deb`],
  runSmoke: (name, bound = LIMITS.smoke) => ['exec', '-w', WORKSPACE, name, 'timeout', '--kill-after=60', String(bound), 'sh', '-c', SMOKE_SCRIPT],
  smokePeaks: (name) => ['exec', name, 'sh', '-c', 'for f in memory.peak memory.max pids.peak pids.max; do if [ -r "/sys/fs/cgroup/$f" ]; then echo "$f $(cat "/sys/fs/cgroup/$f")"; else echo "$f none"; fi; done'],
  smokeControl: (name) => ['exec', name, 'dpkg-deb', '-f', `${SMOKE_FOLDER}/aim.deb`, 'Package', 'Version', 'Architecture'],
  putScript: (name) => ['exec', '-i', name, 'sh', '-c', `cat > ${INSTALL_FOLDER}/install-test.sh`],
  runInstall: (name, { version, dropCapability }) => ['exec', name, 'bash', `${INSTALL_FOLDER}/install-test.sh`, version, dropCapability ? 'yes' : 'no'],
};

/** The phrase the stage prints about the capability it adds, and why. */
export const CAPABILITY_NOTE = 'adds ONE capability, SYS_PTRACE: Docker\'s default root cannot read another user\'s /proc/<pid>/exe and environ as a real machine\'s root can, and the package\'s maintainer scripts then refuse rather than guess that no AIM runs (one case in debian:12 drops it again for one command, to show that refusal)';

/** The bounds of the connections the install test's apt-get runs make, as the script sets them. */
export const APT_NOTE = 'apt-get: 3 retries on a connection, 30 s time-outs (http and https), 60 s for the dpkg lock, a `timeout` of its own around each call';

const seconds = (ms) => Math.round(ms / 1000);

/** A time taken as a phrase for a line (information only: nothing asserts it): `2.5 s` below a minute, `2 min 5 s` above. */
export function formatElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'an unknown time';
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)} min ${total % 60} s`;
}

/** The links of the build folder that lead nowhere, as the paths `find -printf %P` printed (one per line). */
const lines = (text) => text.split('\n').map((line) => line.trim()).filter((line) => line !== '');

/**
 * The stage. `exec({ argv, stdin, stdoutFile, timeoutMs, tail })` runs one command and resolves with `{ code, output, timedOut, sourceCode }` (scripts/preflight-deb.mjs's `realExec`, or a fake in the tests); `stdin` is
 * `{ argv }` (the command whose output is piped in), `{ file }` or `{ text }`. `files` holds the host's file operations (a temporary folder, a copy, a hash, a removal), also a seam.
 * Resolves with `{ ok, lines }`: every line the stage printed (it also hands each to `log` as it goes). Every container made is removed at the end, whatever happened.
 */
export async function runDebStage({ exec, ensureImage, tree, profile = PROFILE, version, nodeVersion, id, label, out, log, files, readTreeFile, limits = LIMITS, clock = () => Date.now() }) {
  const { printed, say, names, made, problems, state, docker, timed, requirement, removeNow, removeAll } = stageKit({ exec, id, log, files, limits, clock });
  // The version goes into commands (the package's file name, the install test's argument): it is the release's form or nothing starts.
  if (!isReleaseVersion(version)) {
    requirement('the release\'s version is MAJOR.MINOR.PATCH', false, JSON.stringify(version) + ' (from the tested tree\'s package.json) is not: no container was started');
    for (const line of verdict(problems)) say(line);
    return { ok: false, lines: printed };
  }
  try {
    // The install script is a file of the tree under test, like the rest of what the stage tests (read from the tree by `readTreeFile`, as `git show <tree>:<file>`; nothing is mounted): a stage run from one checkout
    // on another tree does not install that tree's package with this checkout's script.
    const installScript = readTreeFile(tree, INSTALL_SCRIPT);
    const tag = await ensureImage();
    const { value: arch, took: checked } = await timed(() => docker(dockerCommands.inspectArchitecture(tag), { timeoutMs: limits.quick * 1000, quiet: true }));
    if (arch.output.trim() !== 'amd64') {
      skipStage(say, arch.output.trim());
      return { ok: true, skipped: true, lines: printed };
    }
    say(`preflight:deb: the lane image ${tag} is for amd64 (took ${checked})`);
    const deb = artifactNames(version, 'x64', 'linux').deb;
    say(`preflight:deb: the package ${deb} of release ${version}, built in ${tag}`);
    state.temp = files.makeFolder();
    const built = await buildAndCheck({ docker, say, requirement, timed, removeNow, names, made, tag, tree, deb, label, limits, files, temp: state.temp });
    if (built !== undefined) await testPackage({ docker, say, requirement, timed, removeNow, names, made, tag, tree, label, limits, files, out, profile, installScript, version, nodeVersion, built });
  } catch (error) {
    requirement('the stage ran to its end', false, error instanceof Error ? error.message : String(error));
  } finally {
    await removeAll();
  }
  for (const line of verdict(problems)) say(line);
  return { ok: problems.length === 0, lines: printed };
}

/**
 * What both runs of the stage (the whole one and the smoke alone) are made of: the lines printed (each also handed to `log`), the names of the containers, the ones made, the requirements not met, `docker` (the
 * injected `exec` with its command's `docker` in front), the timer, the requirement line, and the two ways to remove a container (one at once; all that are left and this machine's temporary folder, `state.temp`).
 */
function stageKit({ exec, id, log, files, limits, clock }) {
  const printed = [];
  const say = (line) => {
    printed.push(line);
    log(line);
  };
  const names = containerNames(id);
  const made = [];
  const problems = [];
  const state = { temp: undefined };
  const docker = (args, options = {}) => exec({ argv: ['docker', ...args], ...options });
  // A step and the time it took, for the end of its line (the first real run measures the bounds with these).
  const timed = async (step) => {
    const from = clock();
    const value = await step();
    return { value, took: formatElapsed(clock() - from) };
  };
  const requirement = (text, ok, detail = '', took = undefined) => {
    const why = detail === '' ? '' : ': ' + detail;
    const after = took === undefined ? '' : ` (took ${took})`;
    say(ok ? `preflight:deb: ok    ${text}${after}` : `preflight:deb: FAIL  ${text}${why}${after}`);
    if (!ok) problems.push(text);
  };
  // One container, as soon as it is no longer needed (the `finally` below still removes whatever is left, on every way out).
  const removeNow = async (name) => {
    await docker(dockerCommands.remove(name), { timeoutMs: limits.quick * 1000, quiet: true });
    made.splice(made.indexOf(name), 1);
    say(`preflight:deb: removed ${name}`);
  };
  const removeAll = async () => {
    for (const name of made.toReversed()) await docker(dockerCommands.remove(name), { timeoutMs: limits.quick * 1000, quiet: true }); // NOSONAR S9382: one container after the other, each on its own bound
    if (made.length > 0) say(`preflight:deb: removed ${made.length} container(s): ${made.join(', ')}`);
    if (state.temp !== undefined) files.remove(state.temp);
  };
  return { printed, say, names, made, problems, state, docker, timed, requirement, removeNow, removeAll };
}

/**
 * The app smoke alone (`--smoke=<file>`): runs ONLY the smoke step on a package that already exists, with no build, no read-back, no install tests, no pull and no network. The lane image must be on this machine
 * (`ensureImage` throws when it is not) and the file must be a Debian package named aim of the tested tree's version (read with `dpkg-deb -f` inside the container). The arguments (that the file exists and is
 * named `.deb`, that the version is a release's) were judged before, by `stageInputs`, which ends the command with exit 2. The file is the caller's: it is read, and never copied, changed or removed. Its verdict line names itself as the smoke alone. It runs on a lane image of any architecture, which it says.
 */
export async function runSmokeAlone({ exec, ensureImage, tree, profile = PROFILE, version, id, label, smokeFile, log, files, limits = LIMITS, clock = () => Date.now() }) {
  const { printed, say, names, made, problems, docker, timed, requirement, removeNow, removeAll } = stageKit({ exec, id, log, files, limits, clock });
  try {
    const tag = await ensureImage();
    const { value: arch, took: checked } = await timed(() => docker(dockerCommands.inspectArchitecture(tag), { timeoutMs: limits.quick * 1000, quiet: true }));
    say(`preflight:deb: the lane image ${tag} is for ${arch.output.trim() || 'an unknown architecture'} (took ${checked})`);
    say(`preflight:deb: the app smoke alone, on ${smokeFile}: no build, no read-back, no install tests, no pull and no network (the lane image ${tag} is on this machine)`);
    await smokeIn({ docker, say, requirement, timed, removeNow, names, made, tag, tree, label, limits, file: smokeFile, profile, expect: { version, architecture: arch.output.trim(), tag } });
  } catch (error) {
    requirement('the stage ran to its end', false, error instanceof Error ? error.message : String(error));
  } finally {
    await removeAll();
  }
  for (const line of verdict(problems, smokeFile)) say(line);
  return { ok: problems.length === 0, lines: printed };
}

/**
 * What `dpkg-deb -f <file> Package Version Architecture` printed against the tested tree's version and the architecture of the lane image `tag` (as docker says it: `amd64`, `arm64`, the Debian names): undefined
 * when the file is the Debian package aim of that version, built for that architecture, else the sentence that says what it is instead.
 */
export function controlProblem({ code, output }, { version, architecture, tag }) {
  const seen = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  if (code !== 0) return `it is not a Debian package that dpkg-deb can read (dpkg-deb -f ended with ${code}: ${seen.at(-1) ?? 'no output'})`;
  const fields = new Map(seen.map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]));
  if (fields.get('Package') !== 'aim') return `it is the package ${fields.get('Package') ?? '(none named)'}, not aim`;
  const found = fields.get('Version');
  if (found === undefined) return 'it states no Version';
  if (found !== version) return `it is version ${found} and this tree's is ${version}`;
  const built = fields.get('Architecture');
  if (built === undefined) return 'it states no Architecture';
  return built === architecture ? undefined : `it is built for ${built}, and the lane image ${tag} is for ${architecture || 'an unknown architecture'}`;
}

/** The two lines of a stage that ran nothing because the lane image is not for x64. */
function skipStage(say, architecture) {
  const named = architecture || 'of an unknown architecture';
  say(`preflight:deb: not run: the lane image is ${named}, and this stage builds and installs the x64 package (the arm64 package is made on the x64 machine from the arm64 machine's folder, Task 233)`);
  say(`preflight:deb SKIPPED (the lane image is ${named}, not amd64: nothing was built or installed)`);
}

/** The lines that end the output: what was not proven, and the verdict. */
function verdict(problems, aloneOn = undefined) {
  const scope = aloneOn === undefined ? '' : `the app smoke alone, on ${aloneOn}`;
  const failures = `FAILED (${scope === '' ? '' : scope + '; '}${problems.length} requirement(s) not met: ${problems.join('; ')})`;
  const passed = scope === '' ? 'PASSED' : `PASSED (${scope})`;
  return [`preflight:deb: not proven by this stage: ${NOT_PROVEN.join('; ')}`, `preflight:deb ${problems.length === 0 ? passed : failures}`];
}

/**
 * The build container: started, given the tree, builds the package, reads it back with deb-check, takes the build folder's dangling links and the package's SHA-256, and hands the package to this machine's
 * temporary folder. Resolves with `{ file, dangling }`, or undefined when a step failed (said as a requirement).
 */
async function buildAndCheck({ docker, say, requirement, timed, removeNow, names, made, tag, tree, deb, label, limits, files, temp }) {
  const name = names.build;
  const sleep = limits.tree + limits.build + limits.readBack + limits.copy + limits.quick;
  const started = await docker(dockerCommands.startBuild({ name, label, tag, seconds: sleep }), { timeoutMs: limits.quick * 1000 });
  made.push(name);
  if (started.code !== 0) return failed(requirement, 'the build container started', `docker run ended with ${started.code}: ${started.output.trim()}`);
  say(`preflight:deb: build container ${name} started (its own end is ${seconds(sleep * 1000)} s away, whatever happens here)`);
  const { value: given, took: treeTook } = await timed(() => docker(dockerCommands.treeIn(name), { stdin: { argv: ['git', 'archive', '--format=tar', tree] }, timeoutMs: limits.tree * 1000 }));
  if (given.code !== 0 || given.sourceCode !== 0) return failed(requirement, 'the tree went into the build container as a tar stream', `docker exec ${given.code}, git archive ${given.sourceCode}: ${given.output.trim()}`);
  say(`preflight:deb: the tree went into ${name} as a tar stream (took ${treeTook})`);
  say(`preflight:deb: build: corepack pnpm build:desktop --target=linux --arch=x64 (no --fetch; BUILD_NUMBER=${BUILD_NUMBER} in the container; bound ${limits.build / 60} minutes)`);
  const { value: build, took: buildTook } = await timed(() => docker(dockerCommands.build(name), { timeoutMs: (limits.build + 120) * 1000, tail: 40 }));
  requirement(`build:desktop --target=linux --arch=x64 without --fetch makes ${deb} (exit ${build.code}${build.timedOut ? ', timed out' : ''})`, build.code === 0 && !build.timedOut, build.output.trim().split('\n').slice(-12).join(' | '), buildTook);
  if (build.code !== 0) return undefined;
  await readBack({ docker, say, requirement, timed, name, deb, limits });
  const out = await copyOut({ docker, requirement, timed, name, deb, limits, files, temp });
  // The big one (the build's whole tree) goes now that the package is out and its checksum has been compared: the installs need only the file.
  await removeNow(name);
  return out;
}

/** The read-back in the build container: deb-check's verdict as a requirement, and the findings it kept when it failed. */
async function readBack({ docker, say, requirement, timed, name, deb, limits }) {
  const { value: check, took: checkTook } = await timed(() => docker(dockerCommands.check(name, deb), { timeoutMs: limits.readBack * 1000 }));
  const checkLines = check.output.split('\n').filter((line) => line.startsWith('deb-check: '));
  const last = checkLines.at(-1) ?? 'no verdict (exit ' + check.code + ')';
  requirement('the package read back by deb-check: ' + last, check.code === 0 && last.startsWith('deb-check: PASSED'), checkLines.filter((line) => line.includes('FAIL')).join(' | '), checkTook);
  if (check.code !== 0) await showFindings({ docker, say, name, limits });
}

/** The build folder's dangling links and the package's SHA-256 in the container, the package copied to this machine's temporary folder and its SHA-256 compared. Resolves with `{ file, dangling, sha256 }`, or undefined when it did not arrive intact. */
async function copyOut({ docker, requirement, timed, name, deb, limits, files, temp }) {
  const dangling = await docker(dockerCommands.dangling(name), { timeoutMs: limits.quick * 1000, quiet: true });
  const sums = await docker(dockerCommands.checksum(name, deb), { timeoutMs: limits.quick * 1000, quiet: true });
  const file = path.join(temp, deb);
  const inside = sums.output.split(' ')[0];
  const { value: copy, took: copyTook } = await timed(async () => {
    const copied = await docker(dockerCommands.copyOut(name, deb), { stdoutFile: file, timeoutMs: limits.copy * 1000, quiet: true });
    return { copied, here: copied.code === 0 ? await files.sha256(file) : '' };
  });
  const { copied, here } = copy;
  requirement(`the package left the build container intact: ${deb}, ${files.size(file)} bytes, SHA-256 ${here}`, copied.code === 0 && sums.code === 0 && here === inside, `the container says ${inside}, the copy is ${here} (docker exec cat ended ${copied.code})`, copyTook);
  return here === inside && copied.code === 0 ? { file, dangling: new Set(lines(dangling.output)), sha256: here } : undefined;
}

/** The lists of findings a failed read-back wrote in the build container (every entry a requirement over the whole package found, not the six its line shows): their first 40 lines each, after its own output. */
async function showFindings({ docker, say, name, limits }) {
  const shown = await docker(dockerCommands.findings(name), { timeoutMs: limits.quick * 1000, quiet: true });
  const found = shown.output.split('\n').filter((line) => line !== '');
  if (found.length === 0) return;
  say('preflight:deb: the findings the read-back kept (the first 40 lines of each):');
  for (const line of found) say('preflight:deb:   ' + line);
}

/** What the stage does with the package once it is on this machine: hands it out when `--out` asked, starts its app, and only when that passed installs it in each image. */
async function testPackage({ docker, say, requirement, timed, removeNow, names, made, tag, tree, label, limits, files, out, profile, installScript, version, nodeVersion, built }) {
  handOut({ say, out, files, built });
  // The app is started before the package is installed, twice: a package whose app does not start is not installed in two more containers.
  const smoke = await smokeIn({ docker, say, requirement, timed, removeNow, names, made, tag, tree, label, limits, file: built.file, profile });
  if (!smoke.passed) {
    // Said as it was: an app that did not pass the smoke, or a smoke that could not run (its container, the tree or the package) and why.
    const because = smoke.why === undefined ? 'the packaged app did not pass the app smoke' : `the app smoke did not run (${smoke.why})`;
    say(`preflight:deb: the install tests did not run: ${because}, so the package is not installed twice`);
    return;
  }
  for (const distro of DISTROS) await installIn({ docker, say, requirement, timed, installScript, names, made, distro, label, limits, version, nodeVersion, buildDangling: built.dangling, file: built.file }); // NOSONAR S9382: one container at a time, so the load and the log stay readable
}

/** The text of the smoke's requirement: the line of the step, whatever it was told. */
const SMOKE_REQUIREMENT = 'the app smoke (preflight:app) on the unpacked package';

/**
 * The verdict of the smoke's run, from what it ended with: it passed ONLY on exit 0 together with the line `preflight:app PASSED`. Exit 0 with a SKIPPED line is a failure (the stage always passes `--app`: a skip
 * means the stage is wrong), exit 2 is a refusal whose sentence is shown, and any other exit is a failure. Resolves with `{ ok: true, line }` or `{ ok: false, problem }`; the bound it names is the one of `limits`.
 */
export function smokeVerdict({ code, output, timedOut }, limits = LIMITS) {
  const seen = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const last = seen.at(-1) ?? 'no output';
  const starts = (prefix) => (line) => line === prefix || line.startsWith(prefix + ' ');
  if (timedOut) return { ok: false, problem: `it was ended by its bound of ${limits.smoke / 60} minutes: ${last}` };
  if (code === 2) return { ok: false, problem: `it refused to run (exit 2): ${last}` };
  if (code !== 0) return { ok: false, problem: `it ended with exit ${code}: ${last}` };
  const skipped = seen.find(starts('preflight:app SKIPPED'));
  if (skipped !== undefined) return { ok: false, problem: `it ended with exit 0 and a SKIPPED line, and the stage always passes --app, so the stage is wrong: ${skipped}` };
  if (seen.some(starts('preflight:app FAILED'))) return { ok: false, problem: 'it ended with exit 0 and a preflight:app FAILED line' };
  const passed = seen.find(starts('preflight:app PASSED'));
  return passed === undefined ? { ok: false, problem: 'it ended with exit 0 but no `preflight:app PASSED` line' } : { ok: true, line: passed };
}

/** A size in bytes as GiB with one decimal. */
const gib = (bytes) => `${(Number(bytes) / 1024 ** 3).toFixed(1)} GiB`;

/** One peak of the container's cgroup against its limit, for the peaks line: `<peak> of <limit> (<file>)`, or why it is not measured. */
function peakPhrase({ what, file, needs, value, limit, show }) {
  if (!/^\d+$/.test(value ?? '')) return `${what} not measured here (${file} needs ${needs})`;
  return `${what} ${show(value)} of ${/^\d+$/.test(limit ?? '') ? show(limit) : 'no limit'} (${file})`;
}

/** The line about the smoke container's peaks, from the four cgroup files' text (`<file> <value|none>` per line). Information only: nothing asserts it. */
export function peaksLine(output) {
  const values = new Map(output.split(/\r?\n/).map((line) => line.trim().split(' ')).filter((parts) => parts.length === 2));
  const head = "preflight:deb: the smoke container's peaks (information only, nothing asserts them): ";
  if (!values.has('memory.peak') && !values.has('pids.peak')) return head + 'the cgroup files could not be read';
  const memory = peakPhrase({ what: 'memory', file: 'memory.peak', needs: 'cgroup v2 and kernel 5.19', value: values.get('memory.peak'), limit: values.get('memory.max'), show: gib });
  const pids = peakPhrase({ what: 'processes', file: 'pids.peak', needs: 'cgroup v2 and kernel 6.1', value: values.get('pids.peak'), limit: values.get('pids.max'), show: (n) => n });
  return head + memory + ', ' + pids;
}

/**
 * The app smoke: a fresh container of the lane image with the options of `SMOKE_OPTIONS` and nothing mounted, the tree in as a tar stream (as the build container gets it), the package in from the host's temporary file (as the
 * install containers get it), then `SMOKE_SCRIPT` as the container's unprivileged user. Said as one requirement; its own lines pass through to the output as they come. The container is removed whatever happened (and the
 * stage's `finally` removes it again if this throws). Resolves with `{ passed }`, and `why` (a sentence) when the smoke could not run at all, so that a red app and a harness that failed are not said alike.
 */
async function smokeIn({ docker, say, requirement, timed, removeNow, names, made, tag, tree, label, limits, file, profile, expect = undefined }) {
  const name = names.smoke;
  const sleep = limits.tree + limits.copy + limits.smoke + 120 + 2 * limits.quick;
  const started = await docker(dockerCommands.startSmoke({ name, label, tag, seconds: sleep, profile }), { timeoutMs: limits.quick * 1000 });
  made.push(name);
  let smoke;
  if (started.code === 0) {
    say(`preflight:deb: app smoke container ${name} started with ${SMOKE_OPTIONS(profile).join(' ')} (its own end is ${seconds(sleep * 1000)} s away, whatever happens here)`);
    smoke = await smokeSteps({ docker, say, requirement, timed, name, tree, limits, file, expect });
    const peaks = await docker(dockerCommands.smokePeaks(name), { timeoutMs: limits.quick * 1000, quiet: true });
    say(peaksLine(peaks.output));
  } else {
    const detail = `docker run ended with ${started.code}: ${started.output.trim()}`;
    requirement('the app smoke container started', false, detail);
    smoke = { passed: false, why: `the app smoke container could not be started: ${detail}` };
  }
  await removeNow(name);
  return smoke;
}

/** The smoke container's work, in order: the tree in, the package in, the smoke. Resolves with `{ passed }` (`why` too when the smoke did not run); a step that fails is said as a requirement and ends it. */
async function smokeSteps({ docker, say, requirement, timed, name, tree, limits, file, expect }) {
  const { value: given, took: treeTook } = await timed(() => docker(dockerCommands.treeIn(name), { stdin: { argv: ['git', 'archive', '--format=tar', tree] }, timeoutMs: limits.tree * 1000 }));
  if (given.code !== 0 || given.sourceCode !== 0) return stopped(requirement, 'the tree went into the app smoke container as a tar stream', `docker exec ${given.code}, git archive ${given.sourceCode}: ${given.output.trim()}`, 'the tree could not be put into the app smoke container');
  say(`preflight:deb: the tree went into ${name} as a tar stream (took ${treeTook})`);
  const { value: put, took: putTook } = await timed(() => docker(dockerCommands.putSmokePackage(name), { stdin: { file }, timeoutMs: limits.copy * 1000, quiet: true }));
  if (put.code !== 0) return stopped(requirement, 'the package went into the app smoke container from a file (no mount)', `docker exec ended with ${put.code}: ${put.output.trim()}`, 'the package could not be put into the app smoke container');
  say(`preflight:deb: the package went into ${name} from ${file} (took ${putTook})`);
  if (expect !== undefined && !(await controlChecked({ docker, requirement, name, limits, expect }))) return { passed: false, why: 'the file is not the package this tree and this lane image need' };
  say(`preflight:deb: smoke: dpkg-deb -x the package, Xvfb :99, then node scripts/preflight-app.mjs --app=<unpacked>/opt/AIM, as the user node (bound ${limits.smoke / 60} minutes; its own lines follow)`);
  const { value: ran, took } = await timed(() => docker(dockerCommands.runSmoke(name, limits.smoke), { timeoutMs: (limits.smoke + 120) * 1000 }));
  const judged = smokeVerdict(ran, limits);
  requirement(judged.ok ? `${SMOKE_REQUIREMENT}: ${judged.line}` : SMOKE_REQUIREMENT, judged.ok, judged.problem, took);
  return { passed: judged.ok };
}

/** The package's own control fields, read inside the container: is the file the Debian package aim of this tree's version, built for the architecture of the lane image it would run in? Said as a requirement; resolves with whether it is. */
async function controlChecked({ docker, requirement, name, limits, expect }) {
  const control = await docker(dockerCommands.smokeControl(name), { timeoutMs: limits.quick * 1000, quiet: true });
  const problem = controlProblem(control, expect);
  const text = "the file is the Debian package aim of this tree's version";
  requirement(problem === undefined ? `${text}: ${expect.version}, ${expect.architecture}` : text, problem === undefined, problem ?? '');
  return problem === undefined;
}

/** A requirement of the smoke container that failed before the smoke could run: said, and the step has not passed, with `why` (what could not be done and docker's words). */
function stopped(requirement, text, detail, why) {
  requirement(text, false, detail);
  return { passed: false, why: `${why}: ${detail}` };
}

/** A requirement that failed, and the stage's way of saying that nothing can go on: undefined. */
function failed(requirement, text, detail) {
  requirement(text, false, detail);
  return undefined;
}

/** Copies the package out when `--out` was given. */
function handOut({ say, out, files, built }) {
  if (out === undefined) return;
  const target = files.copyTo(built.file, out);
  say(`preflight:deb: the package is at ${target} (SHA-256 ${built.sha256}; Task 233 archives it from there)`);
}

/** One install container: pulled, started with init and the one added capability, given the package and the script, run, judged, and removed. */
async function installIn({ docker, say, requirement, timed, installScript, names, made, distro, label, limits, version, nodeVersion, buildDangling, file }) {
  const { image } = distro;
  const name = names.install(image);
  say(`preflight:deb: ${image}: docker pull (bound ${limits.pull / 60} minutes), a fresh container with Docker's own init as process 1; it ${CAPABILITY_NOTE}`);
  say(`preflight:deb: ${image}: ${APT_NOTE}`);
  const { value: pulled, took: pullTook } = await timed(() => docker(dockerCommands.pull(image), { timeoutMs: limits.pull * 1000, tail: 6 }));
  if (pulled.code !== 0) return requirement(`${image}: pulled`, false, `docker pull ended with ${pulled.code}${pulled.timedOut ? ' (timed out)' : ''}: ${pulled.output.trim().split('\n').slice(-3).join(' | ')}`, pullTook);
  say(`preflight:deb: ${image}: pulled (took ${pullTook})`);
  const digest = await docker(dockerCommands.digest(image), { timeoutMs: limits.quick * 1000, quiet: true });
  say(`preflight:deb: ${image}: image digest ${digest.output.trim() || 'not reported'}`);
  const started = await docker(dockerCommands.startInstall({ name, label, image, seconds: limits.install + limits.copy + limits.quick }), { timeoutMs: limits.quick * 1000 });
  made.push(name);
  if (started.code !== 0) return requirement(`${image}: a fresh container started`, false, started.output.trim());
  const putPackage = await docker(dockerCommands.putPackage(name), { stdin: { file }, timeoutMs: limits.copy * 1000, quiet: true });
  const putScript = await docker(dockerCommands.putScript(name), { stdin: { text: installScript }, timeoutMs: limits.quick * 1000, quiet: true });
  if (putPackage.code !== 0 || putScript.code !== 0) return requirement(`${image}: the package and the test script were handed over (no mount)`, false, `${putPackage.output.trim()} ${putScript.output.trim()}`);
  const { value: ran, took: ranTook } = await timed(() => docker(dockerCommands.runInstall(name, { version, dropCapability: distro.dropCapability }), { timeoutMs: limits.install * 1000, tail: 0 }));
  say(`preflight:deb: [${image}] the install test ran (took ${ranTook})`);
  const steps = parseSteps(ran.output);
  const results = installRequirementsFor(steps, { distro: image, osPattern: distro.osPattern, version, nodeVersion, buildDangling, dropCapability: distro.dropCapability });
  for (const one of results) requirement(`[${image}] ${one.text}`, one.ok, one.detail);
  if (ran.timedOut) requirement(`[${image}] the install test ended inside its ${limits.install / 60} minutes`, false, 'the time-out ended it');
  return undefined;
}

// ── The real thing ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The host's file operations of the stage. */
export const realFiles = {
  makeFolder: () => mkdtempSync(path.join(tmpdir(), 'aim-deb-')),
  remove: (folder) => rmSync(folder, { recursive: true, force: true }),
  isFile: (file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  },
  size: (file) => {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  },
  async sha256(file) {
    const hash = createHash('sha256');
    await pipeline(createReadStream(file), hash);
    return hash.digest('hex');
  },
  copyTo(file, folder) {
    mkdirSync(folder, { recursive: true });
    const target = path.join(path.resolve(folder), path.basename(file));
    copyFileSync(file, target);
    return target;
  },
};

/** The most of a command's output kept in memory when only its tail is wanted: past this much, the oldest half goes. */
const KEEP_LIMIT = 4_000_000;

/**
 * The real `exec`: starts the command through the repository's runner (`start`: no shell, one environment), pipes what `stdin` says into it, echoes its output as it comes (not with `quiet`), keeps it (all of it, or
 * the last `tail` lines when `tail` is a positive number) and ends it when its bound passes. Resolves with `{ code, output, timedOut, sourceCode }`; a command that could not start ends with code 1.
 */
export function realExec({ start, write = (text) => process.stdout.write(text) }) {
  return ({ argv, stdin, stdoutFile, timeoutMs, quiet = false, tail = 0 }) => new Promise((resolve) => {
    const [file, ...args] = argv;
    const child = start(file, args, { stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    const state = { text: '', timedOut: false };
    const timer = setTimeout(() => {
      state.timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    const take = (chunk) => {
      const text = chunk.toString('utf8');
      if (!quiet) write(text);
      state.text += text;
      if (tail > 0 && state.text.length > KEEP_LIMIT) state.text = state.text.slice(-KEEP_LIMIT / 2);
    };
    child.stderr.on('data', take);
    if (stdoutFile === undefined) child.stdout.on('data', take);
    // The file is complete when the pipeline has ended, which can be after the child's 'close': the result waits for it.
    const written = stdoutFile === undefined ? Promise.resolve() : pipeline(child.stdout, createWriteStream(stdoutFile)).catch(() => undefined);
    const source = stdin === undefined ? { code: 0 } : feed(child, stdin, start);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: 1, output: `${argv[0]} could not start: ${error.message}`, timedOut: state.timedOut, sourceCode: 1 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const output = tail > 0 ? state.text.trimEnd().split('\n').slice(-tail).join('\n') : state.text;
      void written.then(() => resolve({ code: code ?? 1, output, timedOut: state.timedOut, sourceCode: source.code ?? 0 }));
    });
  });
}

/**
 * Connects `stdin` (`{ argv }`, `{ file }` or `{ text }`) to the child's standard input. Resolves nothing: returns `{ code }`, which holds the exit code of a source command once it has ended (a source that
 * fails ends the child, which would otherwise wait for more input).
 */
function feed(child, stdin, start) {
  const source = { code: 0 };
  child.stdin.on('error', () => undefined);
  if (stdin.text !== undefined) {
    child.stdin.end(stdin.text);
  } else if (stdin.file === undefined) {
    const [file, ...args] = stdin.argv;
    const producer = start(file, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    const ended = (code) => {
      source.code = code;
      if (code !== 0) child.kill('SIGKILL');
    };
    producer.stdout.pipe(child.stdin);
    producer.on('close', (code) => ended(code ?? 1));
    producer.on('error', () => ended(1));
  } else {
    pipeline(createReadStream(stdin.file), child.stdin).catch(() => undefined);
  }
  return source;
}

/** What the command line says. */
const USAGE = 'usage: corepack pnpm preflight:deb [--out=<folder>]   or, on a package that exists, only its app smoke: corepack pnpm preflight:deb --smoke=<a .deb file>';

/** The command line: `--out=<folder>` or `--smoke=<file>`, never both and never one twice; `smoke` is made an absolute path (the package is read from where the caller stands) and must be an existing file named `.deb` (`isFile` says). Throws a sentence: the command ends with exit 2. */
export function parseArguments(argv, isFile) {
  const unknown = argv.find((arg) => !arg.startsWith('--out=') && !arg.startsWith('--smoke='));
  if (unknown !== undefined) throw new Error(`unknown argument '${unknown}'; ${USAGE}`);
  const out = argv.find((arg) => arg.startsWith('--out='))?.slice('--out='.length);
  const smokes = argv.filter((arg) => arg.startsWith('--smoke='));
  if (smokes.length > 1) throw new Error(`--smoke is given twice; ${USAGE}`);
  if (smokes.length === 0) return { out, smoke: undefined };
  const given = smokes[0].slice('--smoke='.length);
  if (given === '') throw new Error(`--smoke needs the path of a .deb file: --smoke=<file>; ${USAGE}`);
  if (out !== undefined) throw new Error(`--smoke runs only the app smoke on a package that exists and copies nothing out: it cannot be given with --out; ${USAGE}`);
  const smoke = path.resolve(given);
  if (!isFile(smoke)) throw new Error(`--smoke names a file that exists: ${smoke} is not a file; ${USAGE}`);
  if (!smoke.endsWith('.deb')) throw new Error(`--smoke names a Debian package: ${smoke} does not end in .deb; ${USAGE}`);
  return { out: undefined, smoke };
}

/**
 * Everything `main` gathers before its first docker command, apart from the signal handlers: the tree the next commit would hold (`workingTree`), the release's version and the install script as that tree has
 * them (`git show <tree>:<file>`, so LF line ends whatever this checkout's own conversion is), the version of the Node the desktop app bundles for linux-x64 (the tools manifest's `node` entry: it is not one of
 * its `tools`), the `--out` folder, a random id, the names of every container the run can make and the gate's label. A function of its own so that a test runs it on the real repository, without docker.
 * `runSync` is scripts/run.mjs's.
 */
export function stageInputs({ root = ROOT, runSync, argv = [], env = {}, manifest = undefined, randomId = () => randomBytes(4).toString('hex'), isFile = (file) => realFiles.isFile(file) }) {
  const { out, smoke } = parseArguments(argv, isFile);
  const tree = workingTree(runSync, root);
  const readTreeFile = (at, file) => {
    const shown = runSync('git', ['show', `${at}:${file}`]);
    if (shown.status !== 0) throw new Error(`git show ${at}:${file} failed: ${shown.stderr || shown.error?.message}`);
    return shown.stdout;
  };
  const version = JSON.parse(readTreeFile(tree, 'package.json')).version;
  const id = randomId();
  const names = containerNames(id);
  if (smoke !== undefined) {
    // The smoke alone needs the package's version to be a release's, and nothing of the install tests: neither their script nor the Node of the tools manifest.
    if (!isReleaseVersion(version)) throw new Error(`the release's version is MAJOR.MINOR.PATCH: ${JSON.stringify(version)} (from the tested tree's package.json) is not; ${USAGE}`);
    return { tree, version, readTreeFile, out: undefined, smoke, id, names, allNames: [names.smoke], label: env.AIM_GATE_LABEL };
  }
  const node = nodeOf(manifest ?? loadManifest(), 'linux-x64');
  if (node?.version === undefined) throw new Error('the tools manifest has no Node for linux-x64 (platforms["linux-x64"].node): the install test cannot say what the bundled Node must answer');
  const nodeVersion = node.version;
  const allNames = [names.build, names.smoke, ...DISTROS.map((distro) => names.install(distro.image))];
  return { tree, version, nodeVersion, installScript: readTreeFile(tree, INSTALL_SCRIPT), readTreeFile, out, smoke: undefined, id, names, allNames, label: env.AIM_GATE_LABEL };
}

function main() {
  const { start, run, runSync } = runner(ROOT, process.env);
  let inputs;
  try {
    inputs = stageInputs({ runSync, argv: process.argv.slice(2), env: process.env });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  const { tree, version, nodeVersion, id, out, smoke, label, readTreeFile, allNames } = inputs;
  const removeAllSync = () => {
    for (const name of allNames) runSync('docker', dockerCommands.remove(name), { stdio: 'ignore' });
  };
  removeOnSignal({ proc: process, remove: removeAllSync, exit: (code) => process.exit(code) });
  const log = (line) => console.log(line);
  // The smoke alone asks docker only whether the lane image is there: it builds nothing and pulls nothing.
  const stage = smoke === undefined
    ? runDebStage({ exec: realExec({ start }), ensureImage: () => ensureLaneImage({ runner: { run, runSync }, tree }), tree, version, nodeVersion, id, label, out, log, files: realFiles, readTreeFile })
    : runSmokeAlone({ exec: realExec({ start }), ensureImage: () => laneImageHere({ runner: { runSync }, tree }), tree, version, id, label, smokeFile: smoke, log, files: realFiles });
  void stage
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      return { ok: false };
    })
    .finally(removeAllSync)
    .then((result) => {
      process.exitCode = exitCodeOf(result);
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
