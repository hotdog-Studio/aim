#!/usr/bin/env node
// The real-tool lane (Task 171, D25, SC-01): the worker's suites that run against real binaries (scripts/lane-suites.mjs: rclone, restic,
// ascmhl, the transforms' tools, ffmpeg, the Immich CLI against a fake Immich server) in the cached lane image
// (scripts/lane-image.mjs), as the unprivileged `node` user. Jenkins' "Run Real-Tool Tests" stage runs this on every push; locally it is
// `corepack pnpm preflight:lane` (`preflight:linux` runs the same suites too, among everything else).
//
// What makes it a gate and not a skip (R534): scripts/assert-lane-tools.mjs asks every tool for its pinned version before a suite starts,
// so a missing tool is a red run; then the suites run; then scripts/junit-skips.mjs --lane fails the run when a suite skipped a case
// that is not on the owner's-files list or ran no case at all. The tree goes in as `git archive` of the tree the next commit would hold (tracked changes and new files, like preflight:loop; on
// Jenkins that is HEAD), the JUnit report comes back with `docker cp` (no bind mount: the Jenkins agent is a container on the host's
// Docker, DooD) into results/vitest-lane/test-results.xml, and the container is removed whatever happened.
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { ensureLaneImage } from './lane-image.mjs';
import { LANE_SUITES } from './lane-suites.mjs';
import { runner } from './run.mjs';
import { workingTree } from './working-tree.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const RESULTS = 'results/vitest-lane';
const REPORT = `${RESULTS}/test-results.xml`;
const { start, run, runSync } = runner(ROOT, process.env);
const NAME = `aim-lane-run-${randomBytes(4).toString('hex')}`;

// In /w (the lane image's workspace, with its dependencies installed): extract the tree, ask the tools, run the suites. The explicit
// --passWithNoTests=false: a suite list that matched nothing must fail the run (vitest reads the root config's value only).
const IN_CONTAINER = [
  'set -eu',
  'cd /w',
  'tar -xf -',
  'node scripts/assert-lane-tools.mjs',
  `pnpm exec vitest run --project worker ${LANE_SUITES.join(' ')} --passWithNoTests=false --reporter=default --reporter=junit --outputFile.junit=${REPORT}`,
].join(' && ');

/** Removes the run's container (also one that is still running); never throws. */
const removeContainer = () => runSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });

/** The container's exit code once it ends, the tree on its stdin. */
function runContainer(tag, tree) {
  return new Promise((resolve) => {
    const archive = start('git', ['archive', '--format=tar', tree], { stdio: ['ignore', 'pipe', 'inherit'] });
    const docker = start('docker', ['run', '-i', '--name', NAME, '--user', 'node', tag, 'sh', '-c', IN_CONTAINER], {
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    archive.stdout.pipe(docker.stdin);
    archive.on('exit', (code) => {
      if (code !== 0) {
        console.error(`git archive exited with ${code}`);
        docker.kill();
      }
    });
    docker.on('error', (err) => {
      console.error(`docker could not start: ${err.message}`);
      resolve(1);
    });
    docker.on('exit', (code) => resolve(code ?? 1));
  });
}

async function lane() {
  const tree = workingTree(runSync, ROOT);
  const tag = await ensureLaneImage({ runner: { run, runSync }, tree });
  const results = path.join(ROOT, RESULTS);
  rmSync(results, { recursive: true, force: true }); // a report of an earlier run must not pass for this one's
  mkdirSync(results, { recursive: true });
  const code = await runContainer(tag, tree);
  // The report comes back also after a failure: Jenkins publishes it either way.
  const copied = runSync('docker', ['cp', `${NAME}:/w/${REPORT}`, path.join(results, 'test-results.xml')], { stdio: 'inherit' });
  if (code !== 0) return code;
  if (copied.status !== 0) {
    console.error('preflight:lane: the suites ended 0 but left no JUnit report');
    return 1;
  }
  return run(process.execPath, [path.join(ROOT, 'scripts', 'junit-skips.mjs'), '--lane', path.join(results, 'test-results.xml')]).then((r) => r.code);
}

// A stop (Jenkins' abort sends SIGTERM) removes the container first: it is not --rm, so it would stay behind.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    removeContainer();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

const code = await lane()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  })
  .finally(removeContainer);
console.log(code === 0 ? 'preflight:lane PASSED' : `preflight:lane FAILED with exit ${code}`);
process.exitCode = code;
