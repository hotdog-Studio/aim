#!/usr/bin/env node
// Linux parity run for the Jenkins stages that a Windows checkout cannot prove (the real-tool suites among them: scripts/preflight-lane.mjs is the
// Jenkins gate that runs just those, in a cached image):
// pipes `git archive HEAD` (the COMMITTED tree, never the working copy) into a
// node:24-bookworm-slim container, installs with the frozen lockfile, then runs
// lint, typecheck, the scripts' node:test specs, the coverage suite and the native smoke (preflight:native: the build folder started
// and stopped, Task 191) as the unprivileged `node` user so the POSIX-only tests (chmod 000, symlink creation,
// 0o600 token mode, start.mjs signal forwarding) and exiftool-vendored's Perl
// binary actually execute. Nothing is mounted from the
// host, so the host's node_modules and SQLite files are never touched.
//
//   corepack pnpm preflight:linux            # uses node:24-bookworm-slim
//   PREFLIGHT_IMAGE=node:24-bookworm corepack pnpm preflight:linux
import console from 'node:console';
import path from 'node:path';
import process from 'node:process';
import { ascmhlVersion, toolSteps } from './lane-tools.mjs';
import { runner } from './run.mjs';

const image = process.env.PREFLIGHT_IMAGE ?? 'node:24-bookworm-slim';

// Both children start through run.mjs's `start`, like every other runner's commands: a bare command name
// in a literal spawn call is Sonar's S4036 (SW-A-19).
const { start } = runner(path.join(import.meta.dirname, '..'), process.env);

// The tools are installed by scripts/lane-tools.mjs's steps, the same ones the cached lane image of Jenkins' "Run Real-Tool Tests" stage
// bakes in (scripts/lane-image.mjs): rclone, restic, dnglab and the Immich CLI at the releases the repo's Dockerfile pins, the ASC MHL
// reference tool from the hashed scripts/ascmhl-requirements.txt (R506), ffmpeg, libheif, Hugin, enfuse and enblend from Debian, and the
// toolchain node-gyp falls back to when better-sqlite3's prebuilt download fails (R554). They run in /w, where the archive put the
// Dockerfile and the requirements file; a pin that is not there fails the run.
// CYPRESS_INSTALL_BINARY=0: no component tests run here, so skip the binary download (typecheck only needs the npm package's types).
const ascmhlPin = ascmhlVersion();
if (ascmhlPin === undefined) {
  console.error('scripts/ascmhl-requirements.txt has no `ascmhl==<version>` pin');
  process.exit(1);
}
const inContainer = [
  'set -eu',
  'mkdir -p /w && cd /w && tar -xf -',
  ...toolSteps(ascmhlPin),
  'corepack enable && corepack prepare --activate',
  'CYPRESS_INSTALL_BINARY=0 pnpm install --frozen-lockfile',
  'pnpm lint',
  'pnpm -r --if-present typecheck',
  'chown -R node:node /w',
  'su node -c "cd /w && HOME=/home/node pnpm test:scripts"',
  'su node -c "cd /w && HOME=/home/node pnpm test:ci"',
  // The native smoke (Task 191): builds the runnable folder in here from the archived tree and runs AIM from it, so the build folder and the
  // stop route are proven on Linux too. It needs no display, no Docker and no Windows helper; the unprivileged user runs it.
  'su node -c "cd /w && HOME=/home/node pnpm preflight:native"',
].join(' && ');

const archive = start('git', ['archive', '--format=tar', 'HEAD'], { stdio: ['ignore', 'pipe', 'inherit'] });
// scripts/sdd/gate.mjs sets AIM_GATE_LABEL so it can remove this container when it stops or times out a gate.
const gateLabel = process.env.AIM_GATE_LABEL ? ['--label', `aim-gate=${process.env.AIM_GATE_LABEL}`] : [];
const docker = start('docker', ['run', '--rm', '-i', ...gateLabel, image, 'sh', '-c', inContainer], {
  stdio: ['pipe', 'inherit', 'inherit'],
});

archive.stdout.pipe(docker.stdin);
archive.on('exit', (code) => {
  if (code !== 0) {
    console.error(`git archive exited with ${code}`);
    docker.kill();
    process.exitCode = 1;
  }
});
docker.on('error', (err) => {
  console.error(`docker could not start: ${err.message}`);
  process.exitCode = 1;
});
docker.on('exit', (code) => {
  console.log(
    code === 0
      ? `preflight:linux PASSED (${image})`
      : `preflight:linux FAILED with exit ${code} (${image})`,
  );
  process.exitCode = code ?? 1;
});
