#!/usr/bin/env node
// preflight:linux-app — the Linux desktop app, built unpacked and started in a container (design 6.10, Task 232):
//
//   corepack pnpm preflight:linux-app
//   corepack pnpm preflight:linux-app --app=<the unpacked Linux app's folder>     (only the app smoke below, on an app that exists: no build, no network)
//
// `preflight:linux` runs it last, after the Docker lane's two passes; it runs alone too. The Linux app has no package for now (the .deb is gone, and its AppImage is not built yet), so this stage builds the
// UNPACKED app and starts it. Three steps, every container named `aim-linuxapp-...`, labelled for the gate (`aim-gate=<label>` when AIM_GATE_LABEL is set, so that the gate removes it when it stops or
// times out), bounded, and removed on success, on failure and on a signal. Nothing is mounted from the workspace (on Jenkins the agent is itself a container beside the Docker daemon, so a bind mount of a
// workspace path does not exist on the daemon's side) and no volume is left (`--rm`, and `docker rm -f -v`). The tree goes in as a tar stream, as the lane's does.
//
//   Build     in the lane image (scripts/lane-image.mjs: Electron's zip is a layer of it, so nothing is downloaded), as its unprivileged user: `build:desktop --target=linux --arch=x64 --dir` WITHOUT `--fetch`.
//   Hand over the unpacked app is made a tar in the build container, its SHA-256 read there, the tar copied to this machine's temporary folder (`docker exec <build> cat <file>` into a file: not a mount) and its
//             SHA-256 compared; the build container goes as soon as the tar is out.
//   App smoke in a fresh container of the lane image with the options of SMOKE_OPTIONS (no network, the unprivileged user, the repository's seccomp profile, every capability dropped, nothing mounted): the tar
//             extracted from that file, a virtual display, and `node scripts/preflight-app.mjs --app=<the extracted folder>`. It passes only on exit 0 with the line `preflight:app PASSED`.
//
// `--app=<folder>` runs only the third step on a folder that exists (a Linux machine's `build:desktop --target=linux --dir` output): the folder is tarred on this machine and goes in the same way. One line per
// requirement, then a verdict line. What this does not prove is printed at the end and written in docs/testing.md.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import console from 'node:console';
import path from 'node:path';
import process from 'node:process';
import { pipeline } from 'node:stream/promises';
import { clearTimeout, setTimeout } from 'node:timers';
import { pathToFileURL } from 'node:url';
import { ensureLaneImage, laneImageHere } from './lane-image.mjs';
import { removeOnSignal } from './lane-run.mjs';
import { runner } from './run.mjs';
import { workingTree } from './working-tree.mjs';

const ROOT = path.join(import.meta.dirname, '..');

/** The bounds of the stage, in seconds, in one table: each is a ceiling that kills what it bounds, none a measurement (the first real run, the Linux gate on ecfe8de0, was green after 23.7 minutes in all; each step's own time is in its line). */
export const LIMITS = { build: 30 * 60, tree: 10 * 60, copy: 10 * 60, smoke: 20 * 60, quick: 120 };
/** Where the build container keeps the fetched tools (the lane image's own architecture), and where the app is built. */
const TOOLS_FOLDER = '/opt/aim-tools/linux-x64';
const WORKSPACE = '/w';
/** The unpacked app in the build container (below the workspace), and the tar the stage makes of it (in the build user's home: not a folder every user may write). */
const UNPACKED = 'dist/desktop/linux-unpacked';
const BUILT_TAR = '/home/node/aim-linux-app.tar';

/** The seccomp profile of the smoke container, the repository's own file, as the checkout that runs the stage has it (the docker client reads it, so on Jenkins it is the agent's path). */
export const PROFILE = path.join(ROOT, 'scripts', 'seccomp-userns-test-container.json');

/** The folder the smoke container holds the app in (in the node user's home, the container's own, never a mount), and the folder of the app itself. */
const SMOKE_FOLDER = '/home/node/aim-smoke';
const SMOKE_APP = `${SMOKE_FOLDER}/app`;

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
 * What runs in the smoke container as its unprivileged user: a virtual display waited for with xdpyinfo for ten seconds at most, and the app smoke on the extracted app (not installed: the files are the user's own,
 * so chrome-sandbox is not set-uid and Chromium takes the user-namespace route). The script's exit code is the smoke's (the display is ended by the trap).
 */
export const SMOKE_SCRIPT = [
  'set -eu',
  `app=${SMOKE_APP}`,
  'export DISPLAY=:99',
  `Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >${SMOKE_FOLDER}/xvfb.log 2>&1 &`,
  'display=$!',
  "trap 'kill \"$display\" 2>/dev/null || true' EXIT",
  'tries=0',
  'until xdpyinfo >/dev/null 2>&1; do',
  '  tries=$((tries + 1))',
  '  if [ "$tries" -ge 50 ] || ! kill -0 "$display" 2>/dev/null; then',
  "    echo 'preflight:linux-app: the virtual display did not come up:'",
  `    cat ${SMOKE_FOLDER}/xvfb.log`,
  '    exit 1',
  '  fi',
  '  sleep 0.2',
  'done',
  "echo 'preflight:linux-app: the virtual display :99 is up'",
  'node scripts/preflight-app.mjs --app="$app"',
].join('\n');

/** What this stage does not prove, said in its output and in docs/testing.md. */
export const NOT_PROVEN = [
  'an INSTALLED app (the .deb, its installs in debian:12 and ubuntu:24.04 and the AppArmor route Ubuntu 24.04 gave Chromium\'s sandbox are gone with the package: the smoke starts the unpacked app as an unprivileged user in a container, where the files are not root-owned, chrome-sandbox is not set-uid and the sandbox takes the user-namespace route)',
  'the AppImage (Sprint 20\'s: nothing here builds, runs or proves it)',
  'the menu entry and notifications on a real desktop',
  'a real desktop session and a session bus (the smoke runs on a virtual display with no bus)',
  'anything on arm64 (this stage builds the x64 app; the unpacked arm64 app is built on the arm64 machine and started there with --app)',
];

/** The exit code of a stage that ran nothing (a lane image that is not for x64): not 0, which says the app was built and started, and not 1, which says it was not and should have been (the convention of automake's tests). */
export const SKIPPED_EXIT = 77;

/** The exit code of a stage's result: 0 passed, 1 failed, SKIPPED_EXIT skipped. */
export const exitCodeOf = (result) => {
  if (result.skipped === true) return SKIPPED_EXIT;
  return result.ok ? 0 : 1;
};

/** The names of the containers of a run: `aim-linuxapp-<what>-<id>`. */
export const containerNames = (id) => ({ build: `aim-linuxapp-build-${id}`, smoke: `aim-linuxapp-smoke-${id}` });

/** `--label aim-gate=<label>` when the gate gave one. */
export const labelArgs = (label) => (label === undefined || label === '' ? [] : ['--label', `aim-gate=${label}`]);

/** Docker's commands of the stage, as argument lists (without `docker`): one place that builds each, so that a test reads them in the order the stage issues them. */
export const dockerCommands = {
  inspectArchitecture: (tag) => ['image', 'inspect', '--format', '{{.Architecture}}', tag],
  startBuild: ({ name, label, tag, seconds }) => ['run', '-d', '--rm', '--name', name, ...labelArgs(label), '--user', 'node', tag, 'sleep', String(seconds)],
  treeIn: (name) => ['exec', '-i', name, 'sh', '-c', `cd ${WORKSPACE} && tar -xf -`],
  build: (name) => ['exec', '-w', WORKSPACE, '-e', `AIM_BUNDLED_TOOLS_DIR=${TOOLS_FOLDER}`, name, 'timeout', '--kill-after=60', String(LIMITS.build), 'corepack', 'pnpm', 'build:desktop', '--target=linux', '--arch=x64', '--dir'],
  pack: (name) => ['exec', '-w', WORKSPACE, name, 'tar', '-cf', BUILT_TAR, '-C', UNPACKED, '.'],
  checksum: (name) => ['exec', name, 'sha256sum', BUILT_TAR],
  copyOut: (name) => ['exec', name, 'cat', BUILT_TAR],
  remove: (name) => ['rm', '-f', '-v', name],
  startSmoke: ({ name, label, tag, seconds, profile }) => ['run', '-d', '--rm', '--pull', 'never', '--name', name, ...labelArgs(label), ...SMOKE_OPTIONS(profile), tag, 'sleep', String(seconds)],
  putSmokeApp: (name) => ['exec', '-i', name, 'sh', '-c', `mkdir -p ${SMOKE_APP} && tar -xf - -C ${SMOKE_APP}`],
  runSmoke: (name, bound = LIMITS.smoke) => ['exec', '-w', WORKSPACE, name, 'timeout', '--kill-after=60', String(bound), 'sh', '-c', SMOKE_SCRIPT],
  smokePeaks: (name) => ['exec', name, 'sh', '-c', 'for f in memory.peak memory.max pids.peak pids.max; do if [ -r "/sys/fs/cgroup/$f" ]; then echo "$f $(cat "/sys/fs/cgroup/$f")"; else echo "$f none"; fi; done'],
};

const seconds = (ms) => Math.round(ms / 1000);

/** A time taken as a phrase for a line (information only: nothing asserts it): `2.5 s` below a minute, `2 min 5 s` above. */
export function formatElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'an unknown time';
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)} min ${total % 60} s`;
}

/**
 * The stage. `exec({ argv, stdin, stdoutFile, timeoutMs, tail })` runs one command and resolves with `{ code, output, timedOut, sourceCode }` (`realExec` below, or a fake in the tests); `stdin` is
 * `{ argv }` (the command whose output is piped in), `{ file }` or `{ text }`. `files` holds the host's file operations (a temporary folder, a hash, a removal), also a seam.
 * Resolves with `{ ok, lines }`: every line the stage printed (it also hands each to `log` as it goes). Every container made is removed at the end, whatever happened.
 */
export async function runLinuxAppStage({ exec, ensureImage, tree, profile = PROFILE, id, label, log, files, limits = LIMITS, clock = () => Date.now() }) {
  const { printed, say, names, made, problems, state, docker, timed, requirement, removeNow, removeAll } = stageKit({ exec, id, log, files, limits, clock });
  try {
    const tag = await ensureImage();
    const { value: arch, took: checked } = await timed(() => docker(dockerCommands.inspectArchitecture(tag), { timeoutMs: limits.quick * 1000, quiet: true }));
    const read = architectureOf(arch);
    if (read.name === undefined) {
      // A read that did not succeed says nothing about the image: skipping on it would let the gate pass with no Linux app built (the skip's exit code is returned as 0 by `preflight:linux`).
      requirement("the lane image's architecture could be read", false, read.problem);
    } else if (read.name === 'amd64') {
      say(`preflight:linux-app: the lane image ${tag} is for amd64 (took ${checked})`);
      say(`preflight:linux-app: the unpacked Linux app of this tree, built in ${tag}`);
      state.temp = files.makeFolder();
      const built = await buildAndHandOver({ docker, say, requirement, timed, removeNow, names, made, tag, tree, label, limits, files, temp: state.temp });
      if (built !== undefined) await smokeIn({ docker, say, requirement, timed, removeNow, names, made, tag, tree, label, limits, source: { file: built.file }, profile });
    } else {
      skipStage(say, read.name);
      return { ok: true, skipped: true, lines: printed };
    }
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
  // A step and the time it took, for the end of its line (the gate's log holds the times of every run).
  const timed = async (step) => {
    const from = clock();
    const value = await step();
    return { value, took: formatElapsed(clock() - from) };
  };
  const requirement = (text, ok, detail = '', took = undefined) => {
    const why = detail === '' ? '' : ': ' + detail;
    const after = took === undefined ? '' : ` (took ${took})`;
    say(ok ? `preflight:linux-app: ok    ${text}${after}` : `preflight:linux-app: FAIL  ${text}${why}${after}`);
    if (!ok) problems.push(text);
  };
  // One container, as soon as it is no longer needed (the `finally` below still removes whatever is left, on every way out).
  const removeNow = async (name) => {
    await docker(dockerCommands.remove(name), { timeoutMs: limits.quick * 1000, quiet: true });
    made.splice(made.indexOf(name), 1);
    say(`preflight:linux-app: removed ${name}`);
  };
  const removeAll = async () => {
    for (const name of made.toReversed()) await docker(dockerCommands.remove(name), { timeoutMs: limits.quick * 1000, quiet: true }); // NOSONAR S9382: one container after the other, each on its own bound
    if (made.length > 0) say(`preflight:linux-app: removed ${made.length} container(s): ${made.join(', ')}`);
    if (state.temp !== undefined) files.remove(state.temp);
  };
  return { printed, say, names, made, problems, state, docker, timed, requirement, removeNow, removeAll };
}

/**
 * The app smoke alone (`--app=<folder>`): runs ONLY the smoke step on an unpacked app that already exists, with no build and no network. The lane image must be on this machine (`ensureImage` throws when it is
 * not) and the folder must be one (`stageInputs` judged that before, and ends the command with exit 2). The folder is the caller's: it is read (tarred), and never copied, changed or removed. Its verdict line names itself
 * as the smoke alone. It runs on a lane image of any architecture, which it says (the app must be built for it: the smoke fails when it is not).
 */
export async function runSmokeAlone({ exec, ensureImage, tree, profile = PROFILE, id, label, appFolder, log, files, limits = LIMITS, clock = () => Date.now() }) {
  const { printed, say, names, made, problems, docker, timed, requirement, removeNow, removeAll } = stageKit({ exec, id, log, files, limits, clock });
  try {
    const tag = await ensureImage();
    const { value: arch, took: checked } = await timed(() => docker(dockerCommands.inspectArchitecture(tag), { timeoutMs: limits.quick * 1000, quiet: true }));
    say(`preflight:linux-app: the lane image ${tag} is for ${architectureOf(arch).name ?? 'an unknown architecture'} (took ${checked})`);
    say(`preflight:linux-app: the app smoke alone, on ${appFolder}: no build and no network (the lane image ${tag} is on this machine)`);
    await smokeIn({ docker, say, requirement, timed, removeNow, names, made, tag, tree, label, limits, source: { argv: ['tar', '-cf', '-', '-C', appFolder, '.'] }, profile });
  } catch (error) {
    requirement('the stage ran to its end', false, error instanceof Error ? error.message : String(error));
  } finally {
    await removeAll();
  }
  for (const line of verdict(problems, appFolder)) say(line);
  return { ok: problems.length === 0, lines: printed };
}

/**
 * The architecture the lane image's `docker image inspect` named: `{ name }` only when the read succeeded (exit 0, within its bound) and its LAST non-empty line is a well-formed name (docker's client can print a
 * warning of its own before the answer; the stderr is in the same text); otherwise `{ problem }`, a phrase that says what the read was.
 */
export function architectureOf({ code, output, timedOut }) {
  const said = output.trim();
  if (timedOut) return { problem: `docker image inspect was ended by its bound: ${said || 'no output'}` };
  if (code !== 0) return { problem: `docker image inspect ended with exit ${code}: ${said || 'no output'}` };
  const last = said.split(/\r?\n/).map((line) => line.trim()).findLast((line) => line !== '');
  if (last === undefined || !/^[a-z0-9_]+$/.test(last)) return { problem: `its answer is not an architecture name: ${said || 'no output'}` };
  return { name: last };
}

/** The two lines of a stage that ran nothing because the lane image is not for x64. */
function skipStage(say, named = 'of an unknown architecture') {
  say(`preflight:linux-app: not run: the lane image is ${named}, and this stage builds the x64 app (the unpacked arm64 app is built on the arm64 machine, and started there with --app)`);
  say(`preflight:linux-app SKIPPED (the lane image is ${named}, not amd64: nothing was built or started)`);
}

/** The lines that end the output: what was not proven, and the verdict. */
function verdict(problems, aloneOn = undefined) {
  const scope = aloneOn === undefined ? '' : `the app smoke alone, on ${aloneOn}`;
  const failures = `FAILED (${scope === '' ? '' : scope + '; '}${problems.length} requirement(s) not met: ${problems.join('; ')})`;
  const passed = scope === '' ? 'PASSED' : `PASSED (${scope})`;
  return [`preflight:linux-app: not proven by this stage: ${NOT_PROVEN.join('; ')}`, `preflight:linux-app ${problems.length === 0 ? passed : failures}`];
}

/**
 * The build container: started, given the tree, builds the unpacked app, makes a tar of it, takes the tar's SHA-256, and hands the tar to this machine's temporary folder, where its SHA-256 is compared. The
 * container goes as soon as the tar is out. Resolves with `{ file, sha256 }`, or undefined when a step failed (said as a requirement).
 */
async function buildAndHandOver({ docker, say, requirement, timed, removeNow, names, made, tag, tree, label, limits, files, temp }) {
  const name = names.build;
  const sleep = limits.tree + limits.build + limits.copy + 3 * limits.quick;
  const started = await docker(dockerCommands.startBuild({ name, label, tag, seconds: sleep }), { timeoutMs: limits.quick * 1000 });
  made.push(name);
  if (started.code !== 0) return failed(requirement, 'the build container started', `docker run ended with ${started.code}: ${started.output.trim()}`);
  say(`preflight:linux-app: build container ${name} started (its own end is ${seconds(sleep * 1000)} s away, whatever happens here)`);
  const { value: given, took: treeTook } = await timed(() => docker(dockerCommands.treeIn(name), { stdin: { argv: ['git', 'archive', '--format=tar', tree] }, timeoutMs: limits.tree * 1000 }));
  if (given.code !== 0 || given.sourceCode !== 0) return failed(requirement, 'the tree went into the build container as a tar stream', `docker exec ${given.code}, git archive ${given.sourceCode}: ${given.output.trim()}`);
  say(`preflight:linux-app: the tree went into ${name} as a tar stream (took ${treeTook})`);
  say(`preflight:linux-app: build: corepack pnpm build:desktop --target=linux --arch=x64 --dir (no --fetch; bound ${limits.build / 60} minutes)`);
  const { value: build, took: buildTook } = await timed(() => docker(dockerCommands.build(name), { timeoutMs: (limits.build + 120) * 1000, tail: 40 }));
  requirement(`build:desktop --target=linux --arch=x64 --dir without --fetch makes the unpacked app (exit ${build.code}${build.timedOut ? ', timed out' : ''})`, build.code === 0 && !build.timedOut, build.output.trim().split('\n').slice(-12).join(' | '), buildTook);
  if (build.code !== 0) return undefined;
  const out = await handOver({ docker, requirement, timed, name, limits, files, temp });
  // The big one (the build's whole tree) goes now that the tar is out and its checksum has been compared: the smoke needs only the file.
  await removeNow(name);
  return out;
}

/** The unpacked app packed as a tar in the container, its SHA-256 read there, the tar copied to this machine's temporary folder and its SHA-256 compared. Resolves with `{ file, sha256 }`, or undefined when it did not arrive intact. */
async function handOver({ docker, requirement, timed, name, limits, files, temp }) {
  const { value: packed, took: packTook } = await timed(() => docker(dockerCommands.pack(name), { timeoutMs: limits.copy * 1000, quiet: true }));
  requirement(`the unpacked app was packed as a tar in the build container (exit ${packed.code})`, packed.code === 0, packed.output.trim(), packTook);
  if (packed.code !== 0) return undefined;
  const sums = await docker(dockerCommands.checksum(name), { timeoutMs: limits.quick * 1000, quiet: true });
  const file = path.join(temp, 'linux-unpacked.tar');
  const inside = sums.output.split(' ')[0];
  const { value: copy, took: copyTook } = await timed(async () => {
    const copied = await docker(dockerCommands.copyOut(name), { stdoutFile: file, timeoutMs: limits.copy * 1000, quiet: true });
    return { copied, here: copied.code === 0 ? await files.sha256(file) : '' };
  });
  const { copied, here } = copy;
  requirement(`the unpacked app left the build container intact: ${files.size(file)} bytes, SHA-256 ${here}`, copied.code === 0 && sums.code === 0 && here === inside, `the container says ${inside}, the copy is ${here} (docker exec cat ended ${copied.code})`, copyTook);
  return here === inside && copied.code === 0 ? { file, sha256: here } : undefined;
}

/** The text of the smoke's requirement: the line of the step, whatever it was told. */
const SMOKE_REQUIREMENT = 'the app smoke (preflight:app) on the unpacked app';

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
  const head = "preflight:linux-app: the smoke container's peaks (information only, nothing asserts them): ";
  if (!values.has('memory.peak') && !values.has('pids.peak')) return head + 'the cgroup files could not be read';
  const memory = peakPhrase({ what: 'memory', file: 'memory.peak', needs: 'cgroup v2 and kernel 5.19', value: values.get('memory.peak'), limit: values.get('memory.max'), show: gib });
  const pids = peakPhrase({ what: 'processes', file: 'pids.peak', needs: 'cgroup v2 and kernel 6.1', value: values.get('pids.peak'), limit: values.get('pids.max'), show: (n) => n });
  return head + memory + ', ' + pids;
}

/**
 * The app smoke: a fresh container of the lane image with the options of `SMOKE_OPTIONS` and nothing mounted, the tree in as a tar stream (as the build container gets it), the app in as a tar from `source`
 * (`{ file }`, the host's temporary file, or `{ argv }`, a command whose output is the tar), then `SMOKE_SCRIPT` as the container's unprivileged user. Said as one requirement; its own lines pass through to the
 * output as they come. The container is removed whatever happened (and the stage's `finally` removes it again if this throws). A smoke that could not run at all (its container, the tree or the app) is
 * said as a requirement of its own, with docker's words, so that a red app and a harness that failed are not said alike.
 */
async function smokeIn({ docker, say, requirement, timed, removeNow, names, made, tag, tree, label, limits, source, profile }) {
  const name = names.smoke;
  const sleep = limits.tree + limits.copy + limits.smoke + 120 + 2 * limits.quick;
  const started = await docker(dockerCommands.startSmoke({ name, label, tag, seconds: sleep, profile }), { timeoutMs: limits.quick * 1000 });
  made.push(name);
  if (started.code === 0) {
    say(`preflight:linux-app: app smoke container ${name} started with ${SMOKE_OPTIONS(profile).join(' ')} (its own end is ${seconds(sleep * 1000)} s away, whatever happens here)`);
    if (await smokeSteps({ docker, say, requirement, timed, name, tree, limits, source })) {
      const peaks = await docker(dockerCommands.smokePeaks(name), { timeoutMs: limits.quick * 1000, quiet: true });
      say(peaksLine(peaks.output));
    }
  } else {
    requirement('the app smoke container started', false, `docker run ended with ${started.code}: ${started.output.trim()}`);
  }
  await removeNow(name);
}

/** The smoke container's work, in order: the tree in, the app in, the smoke. A step that fails is said as a requirement and ends it. Resolves with whether the smoke itself ran (the peaks are read only then). */
async function smokeSteps({ docker, say, requirement, timed, name, tree, limits, source }) {
  const { value: given, took: treeTook } = await timed(() => docker(dockerCommands.treeIn(name), { stdin: { argv: ['git', 'archive', '--format=tar', tree] }, timeoutMs: limits.tree * 1000 }));
  if (given.code !== 0 || given.sourceCode !== 0) {
    requirement('the tree went into the app smoke container as a tar stream', false, `docker exec ${given.code}, git archive ${given.sourceCode}: ${given.output.trim()}`);
    return false;
  }
  say(`preflight:linux-app: the tree went into ${name} as a tar stream (took ${treeTook})`);
  const { value: put, took: putTook } = await timed(() => docker(dockerCommands.putSmokeApp(name), { stdin: source, timeoutMs: limits.copy * 1000, quiet: true }));
  if (put.code !== 0 || put.sourceCode !== 0) {
    requirement('the unpacked app went into the app smoke container as a tar (no mount)', false, `docker exec ended with ${put.code}, the tar's source with ${put.sourceCode}: ${put.output.trim()}`);
    return false;
  }
  say(`preflight:linux-app: the unpacked app went into ${name} from ${source.file ?? source.argv.join(' ')} (took ${putTook})`);
  say(`preflight:linux-app: smoke: Xvfb :99, then node scripts/preflight-app.mjs --app=${SMOKE_APP}, as the user node (bound ${limits.smoke / 60} minutes; its own lines follow)`);
  const { value: ran, took } = await timed(() => docker(dockerCommands.runSmoke(name, limits.smoke), { timeoutMs: (limits.smoke + 120) * 1000 }));
  const judged = smokeVerdict(ran, limits);
  requirement(judged.ok ? `${SMOKE_REQUIREMENT}: ${judged.line}` : SMOKE_REQUIREMENT, judged.ok, judged.problem, took);
  return true;
}

/** A requirement that failed, and the stage's way of saying that nothing can go on: undefined. */
function failed(requirement, text, detail) {
  requirement(text, false, detail);
  return undefined;
}

// ── The real thing ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The host's file operations of the stage. */
export const realFiles = {
  makeFolder: () => mkdtempSync(path.join(tmpdir(), 'aim-linuxapp-')),
  remove: (folder) => rmSync(folder, { recursive: true, force: true }),
  isFolder: (folder) => {
    try {
      return statSync(folder).isDirectory();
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
};

/**
 * `files` with every temporary folder it makes also recorded in `folders`, so that the clean-up of a signal (which cannot reach the stage's own state) removes the folder, and the app's tar of hundreds of
 * megabytes in it, as it removes the containers.
 */
export function trackingFiles(files, folders) {
  return {
    ...files,
    makeFolder: () => {
      const folder = files.makeFolder();
      folders.push(folder);
      return folder;
    },
  };
}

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
const USAGE = 'usage: corepack pnpm preflight:linux-app   or, on an unpacked Linux app that exists, only its app smoke: corepack pnpm preflight:linux-app --app=<the unpacked app\'s folder>';

/** The command line: nothing, or `--app=<folder>` once; the folder is made an absolute path (it is read from where the caller stands) and must exist (`isFolder` says). Throws a sentence: the command ends with exit 2. */
export function parseArguments(argv, isFolder) {
  const unknown = argv.find((arg) => !arg.startsWith('--app='));
  if (unknown !== undefined) throw new Error(`unknown argument '${unknown}'; ${USAGE}`);
  if (argv.length > 1) throw new Error(`--app is given twice; ${USAGE}`);
  if (argv.length === 0) return { app: undefined };
  const given = argv[0].slice('--app='.length);
  if (given === '') throw new Error(`--app needs the folder of an unpacked Linux app: --app=<folder>; ${USAGE}`);
  const app = path.resolve(given);
  if (!isFolder(app)) throw new Error(`--app names a folder that exists: ${app} is not a folder; ${USAGE}`);
  return { app };
}

/**
 * Everything `main` gathers before its first docker command, apart from the signal handlers: the tree the next commit would hold (`workingTree`), the unpacked app's folder when `--app` gave one, a random id, the
 * names of every container the run can make and the gate's label. A function of its own so that a test runs it on the real repository, without docker. `runSync` is scripts/run.mjs's.
 */
export function stageInputs({ root = ROOT, runSync, argv = [], env = {}, randomId = () => randomBytes(4).toString('hex'), isFolder = (folder) => realFiles.isFolder(folder) }) {
  const { app } = parseArguments(argv, isFolder);
  const tree = workingTree(runSync, root);
  const id = randomId();
  const names = containerNames(id);
  return { tree, app, id, names, allNames: app === undefined ? [names.build, names.smoke] : [names.smoke], label: env.AIM_GATE_LABEL };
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
  const { tree, id, app, label, allNames } = inputs;
  const folders = [];
  const files = trackingFiles(realFiles, folders);
  const removeAllSync = () => {
    for (const name of allNames) runSync('docker', dockerCommands.remove(name), { stdio: 'ignore' });
    for (const folder of folders) realFiles.remove(folder);
  };
  removeOnSignal({ proc: process, remove: removeAllSync, exit: (code) => process.exit(code) });
  const log = (line) => console.log(line);
  // The smoke alone asks docker only whether the lane image is there: it builds nothing and pulls nothing.
  const stage = app === undefined
    ? runLinuxAppStage({ exec: realExec({ start }), ensureImage: () => ensureLaneImage({ runner: { run, runSync }, tree }), tree, id, label, log, files })
    : runSmokeAlone({ exec: realExec({ start }), ensureImage: () => laneImageHere({ runner: { runSync }, tree }), tree, id, label, appFolder: app, log, files });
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
