#!/usr/bin/env node
// The Linux loop-image suite (apps/worker/src/sources/block.loop.test.ts, Task 59, R191): exFAT,
// FAT32, NTFS and HFS+ loop images (and an ext4 one the source must refuse) through the worker's real lsblk → blkid → mount -o ro path. That needs
// root, loop devices and mount, so it runs as root in a privileged throwaway container
// (`docker run --rm --privileged -v /dev:/dev`); under Docker Desktop that reaches only its Linux VM.
// Never run the suite on a real host outside one. The image (aim-loop-test: node:24-bookworm-slim
// with util-linux, e2fsprogs, exfatprogs, dosfstools, ntfs-3g, hfsprogs and perl) is built once and comes from Docker's
// cache after that; pnpm installs from a store kept in the aim-loop-cache volume. The tree goes in
// as the next commit would hold it (tracked changes and new files, .gitignore honoured), so a suite
// being written runs before it is committed. The JUnit report lands in
// results/vitest-loop/test-results.xml (CLI reporter flags: the CI config's path is results/vitest/)
// and is chowned back to this user. Every loop device the run attached is detached at the end, also
// after a failure or a signal (the container's other processes are killed, and gone, before the
// scan, so nothing attaches another after it; the kill runs only from PID 1 of the container's own
// PID namespace): those whose image sits under this run's own TMPDIR, never another's. The suite
// runs only where AIM_LOOP_CONTAINER, which only this script sets, says it is in that container,
// and a suite that is not found fails the run rather than passing with no tests.
//
// A kernel without the exfat or ntfs3 driver (Docker Desktop's WSL2 kernel has neither) cannot
// mount those images: AIM_LOOP_SKIP opts them out for that machine, loudly (R191). On CI (CI,
// JENKINS_URL or BUILD_ID set) it is refused before any container starts. HFS+ is also left out,
// with a line naming what is missing, when the kernel has no hfsplus driver or the image no
// mkfs.hfsplus (Task 153, SC-10: test/helpers/loop.ts hfsplusSkipReason).
//
//   corepack pnpm preflight:loop
//   AIM_LOOP_SKIP=exfat,ntfs corepack pnpm preflight:loop
//
// Jenkins 'Run Loop Tests' runs this script when the global AIM_ALLOW_LOOP is 1.
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { runner } from './run.mjs';

const ROOT = path.join(import.meta.dirname, '..');
// Every command runs from the repo root with this process's environment.
const { start, runSync } = runner(ROOT, process.env);
const IMAGE = 'aim-loop-test';
const CACHE_VOLUME = 'aim-loop-cache';
const SUITE = 'apps/worker/src/sources/block.loop.test.ts';
const RESULTS = 'results/vitest-loop';
const RUN_ID = randomBytes(4).toString('hex');
/** The container's TMPDIR: the suite's images live under it, which is how the clean-up knows its own. */
const RUN_TMP = `/tmp/aim-loop-${RUN_ID}`;
const SKIP = (process.env.AIM_LOOP_SKIP ?? '').trim();
/** The CI markers set here: Jenkins sets JENKINS_URL and BUILD_ID, the Jenkinsfile CI. */
const CI_MARKERS = ['CI', 'JENKINS_URL', 'BUILD_ID'].filter((name) => (process.env[name] ?? '') !== '');

const DOCKERFILE = [
  'FROM node:24-bookworm-slim',
  // losetup, lsblk, blkid, findmnt, mount and blockdev; the mkfs tools (e2fsprogs: mkfs.ext4 and debugfs for the dirty-journal
  // image; hfsprogs: mkfs.hfsplus, which Debian keeps in non-free: this test image only); Perl for exiftool-vendored (fixture cards)
  "RUN sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \\",
  ' && apt-get update -qq \\',
  ' && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends util-linux e2fsprogs exfatprogs dosfstools ntfs-3g hfsprogs perl >/dev/null \\',
  ' && rm -rf /var/lib/apt/lists/*',
  '',
].join('\n');

const IN_CONTAINER = [
  'set -eu',
  // True while a process other than PID 1 (this shell) is alive in the container; a zombie has
  // closed its files. Builtins only, so the check forks nothing it would then count.
  'others_alive() {',
  '  for proc in /proc/[0-9]*; do',
  '    [ "${proc#/proc/}" = 1 ] && continue',
  '    state=',
  '    while read -r key value rest; do',
  '      if [ "$key" = State: ]; then state=$value; break; fi',
  '    done 2>/dev/null < "$proc/status"',
  '    [ -n "$state" ] && [ "$state" != Z ] && return 0',
  '  done',
  '  return 1',
  '}',
  // Runs on every exit: no signal cuts it short. After a signal the suite is still running in the
  // background, so PID 1 first kills every other process in the container (dash needs the `--`,
  // or it reads -1 as an option) and waits, at most 10 s, until none is left: SIGKILL lands
  // asynchronously, and a losetup inside its ioctl binds before it dies. Only then does the scan
  // run, so nothing attaches a loop after it. kill -1 as root is safe only from PID 1 of a fresh
  // PID namespace, which this script's docker run makes this shell: anywhere else (a --pid=host or
  // --init added to it) the trap says so loudly, kills nothing and only scans. A loop device whose
  // image is under this run's TMPDIR is this run's: its mounts go lazily (a mounted loop would only
  // get AUTOCLEAR), then it.
  'detach_own() {',
  "  trap '' INT TERM",
  '  set +e',
  '  if [ "$$" = 1 ]; then',
  '    kill -s KILL -- -1 2>/dev/null',
  '    tries=0',
  '    while others_alive && [ "$tries" -lt 100 ]; do sleep 0.1; tries=$((tries + 1)); done',
  '  else',
  '    echo "!!! preflight:loop: this shell is PID $$, not PID 1 of a PID namespace of its own (--pid=host or --init on the docker run?), so the clean-up kills no process: kill -1 as root is safe only from there. The loops of this run are still detached below, but one that a process left running holds stays bound until that process ends, and one it attaches after the scan stays attached." >&2',
  '  fi',
  '  losetup --list --noheadings --output NAME,BACK-FILE | while read -r dev file; do',
  '    case "$file" in "$TMPDIR"/*)',
  '      findmnt --raw --noheadings --source "$dev" --output TARGET | while read -r target; do umount -l "$target"; done',
  '      losetup --detach "$dev" && echo "preflight:loop: detached $dev, which the suite left attached ($file)" ;;',
  '    esac',
  '  done',
  '  [ -z "${HOST_UID:-}" ] || chown -R "$HOST_UID:$HOST_GID" /w/results/vitest-loop',
  '}',
  'trap detach_own EXIT',
  "trap 'exit 130' INT",
  "trap 'exit 143' TERM",
  'mkdir -p "$TMPDIR" /w && cd /w && tar -xf -',
  'corepack enable && corepack prepare --activate',
  'CYPRESS_INSTALL_BINARY=0 pnpm install --frozen-lockfile',
  // In the background, so a signal reaches the traps while the suite runs. A SUITE that has moved must
  // fail the run, not pass having tested nothing: the explicit flag says so even if the root config
  // ever sets passWithNoTests again.
  `pnpm exec vitest run --project worker ${SUITE} --passWithNoTests=false --reporter=default --reporter=junit --outputFile.junit=${RESULTS}/test-results.xml &`,
  'wait $!',
].join('\n');

/** `git` in the repo root with `env` laid over this process's; its trimmed stdout. Throws when it fails. */
function git(args, env = {}) {
  const res = runSync('git', args, { env });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.error?.message}`);
  return res.stdout.trim();
}

/**
 * The tree the next commit would hold: tracked changes and new files, .gitignore and the clean
 * filters applied. It is written through a throwaway copy of the index, so the real index, the
 * working tree and the refs stay as they are (only loose objects are added).
 */
function workingTree() {
  const index = path.join(os.tmpdir(), `aim-loop-index-${RUN_ID}`);
  const real = path.resolve(ROOT, git(['rev-parse', '--git-path', 'index']));
  if (existsSync(real)) copyFileSync(real, index);
  try {
    const env = { GIT_INDEX_FILE: index };
    git(['add', '--all'], env);
    return git(['write-tree'], env);
  } finally {
    rmSync(index, { force: true });
  }
}

/**
 * Where the Docker daemon finds `dir` of this checkout: the path itself, except inside a container
 * that talks to the host's daemon (the Jenkins agent), where scripts/ci-host-path.sh maps it.
 */
function daemonPath(dir) {
  if (process.platform === 'win32') return dir;
  const res = runSync('bash', ['scripts/ci-host-path.sh'], { stdio: ['ignore', 'pipe', 'inherit'] });
  if (res.status !== 0) throw new Error(`scripts/ci-host-path.sh failed with exit ${res.status}`);
  return path.posix.join(res.stdout.trim(), path.relative(ROOT, dir).split(path.sep).join('/'));
}

/** Runs a command from the repo root, its output on the terminal and `input` on its stdin; resolves with its exit code. */
function exitCode(command, args, input) {
  return new Promise((resolve) => {
    const child = start(command, args, { stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('error', (err) => {
      console.error(`${command} could not start: ${err.message}`);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 1));
    child.stdin.end(input);
  });
}

function containerArgs(results) {
  const owner = process.getuid === undefined ? [] : ['-e', `HOST_UID=${process.getuid()}`, '-e', `HOST_GID=${process.getgid()}`];
  const skip = SKIP === '' ? [] : ['-e', `AIM_LOOP_SKIP=${SKIP}`];
  return [
    'run', '--rm', '-i', '--privileged',
    '-v', '/dev:/dev', // loop devices that losetup creates after the start appear in the container
    '-v', `${CACHE_VOLUME}:/cache`,
    '-v', `${results}:/w/${RESULTS}`,
    '-e', 'AIM_ALLOW_LOOP=1',
    // The suite's licence to run: never on a host, where its worker would empty /media/aim.
    '-e', `AIM_LOOP_CONTAINER=${RUN_ID}`,
    '-e', `TMPDIR=${RUN_TMP}`,
    '-e', 'COREPACK_HOME=/cache/corepack',
    '-e', 'npm_config_store_dir=/cache/pnpm-store',
    '-e', 'npm_config_cache=/cache/npm',
    '-e', 'npm_config_update_notifier=false',
    ...owner,
    ...skip,
    IMAGE, 'sh', '-c', IN_CONTAINER,
  ];
}

/** The suite on `tree` in the container; resolves with the container's exit code. */
function runSuite(tree, results) {
  return new Promise((resolve) => {
    const archive = start('git', ['archive', '--format=tar', tree], { stdio: ['ignore', 'pipe', 'inherit'] });
    const docker = start('docker', containerArgs(results), { stdio: ['pipe', 'inherit', 'inherit'] });
    archive.stdout.pipe(docker.stdin);
    // A terminal's Ctrl+C reaches docker itself, which hands it to the container's traps; a signal
    // sent to this process alone is passed on (on POSIX: on Windows, kill() would end docker at once
    // and leave the container running). Either way this process waits for the container to end.
    const forward = (signal) => {
      if (process.platform !== 'win32') docker.kill(signal);
    };
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);
    archive.on('exit', (code) => {
      if (code !== 0) console.error(`git archive exited with ${code}`);
    });
    docker.on('error', (err) => {
      console.error(`docker could not start: ${err.message}`);
      resolve(1);
    });
    docker.on('exit', (code) => resolve(code ?? 1));
  });
}

function warnSkip() {
  const line = '!'.repeat(96);
  console.warn(
    [
      line,
      `!!! AIM_LOOP_SKIP=${SKIP}: this run does NOT cover ${SKIP.replaceAll(',', ' or ')} images.`,
      '!!! Only for a machine whose kernel lacks those drivers (R191); never set it on CI.',
      line,
    ].join('\n'),
  );
}

async function preflight() {
  if (SKIP !== '' && CI_MARKERS.length > 0) {
    // CI runs every filesystem: a kernel there without a driver is a failure, not a skip (R191).
    console.error(`AIM_LOOP_SKIP=${SKIP} is refused on CI (${CI_MARKERS.join(', ')} set): CI covers every filesystem.`);
    return 2;
  }
  if (SKIP !== '') warnSkip();
  const built = await exitCode('docker', ['build', '-t', IMAGE, '-'], DOCKERFILE);
  if (built !== 0) return built;
  const tree = workingTree();
  const results = path.join(ROOT, RESULTS);
  mkdirSync(results, { recursive: true });
  // A report left by an earlier run must not pass for this one's.
  rmSync(path.join(results, 'test-results.xml'), { force: true });
  return runSuite(tree, daemonPath(results));
}

const code = await preflight().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  return 1;
});
if (code === 0 && SKIP !== '') {
  console.log(`preflight:loop PASSED WITHOUT ${SKIP} (AIM_LOOP_SKIP)`);
  warnSkip();
} else {
  console.log(code === 0 ? 'preflight:loop PASSED' : `preflight:loop FAILED with exit ${code}`);
}
process.exitCode = code;
