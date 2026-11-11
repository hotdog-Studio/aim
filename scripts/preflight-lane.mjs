#!/usr/bin/env node
// The real-tool lane (Task 171, D25, SC-01): the worker's suites that run against real binaries (scripts/lane-suites.mjs: rclone, restic,
// ascmhl, the transforms' tools, ffmpeg, the Immich CLI against a fake Immich server) in the cached lane image
// (scripts/lane-image.mjs), as the unprivileged `node` user. Jenkins' "Run Real-Tool Tests" stage runs this on every push; locally it is
// `corepack pnpm preflight:lane` (`preflight:linux` runs the same suites too, among everything else).
//
// What makes it a gate and not a skip (R534): scripts/assert-lane-tools.mjs asks every tool for its pinned version before a suite starts,
// so a missing tool is a red run; then the suites run; then scripts/junit-skips.mjs --lane fails the run when a suite skipped a case
// that is not on the owner's-files list or ran no case at all. The tree goes in as `git archive` of the tree the next commit would hold
// (tracked changes and new files, like preflight:loop; on Jenkins that is HEAD), the JUnit report comes back on the container's stdout
// (scripts/lane-run.mjs; no bind mount, since the Jenkins agent is a container on the host's Docker, DooD) into
// results/vitest-lane/test-results.xml, and the container is gone whatever happened (`--rm`, and `docker rm -f` on a signal).
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { ensureLaneImage } from './lane-image.mjs';
import { runLane } from './lane-run.mjs';
import { runner } from './run.mjs';
import { workingTree } from './working-tree.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const { start, run, runSync } = runner(ROOT, process.env);
const NAME = `aim-lane-run-${randomBytes(4).toString('hex')}`;

/** Removes the run's container (also one that is still running); never throws. */
const removeContainer = () => runSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });

// A stop (Jenkins' abort sends SIGTERM) removes the container first: `docker run` would otherwise leave it running.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    removeContainer();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

async function lane() {
  const tree = workingTree(runSync, ROOT);
  return runLane({
    ensureImage: () => ensureLaneImage({ runner: { run, runSync }, tree }),
    start,
    tree,
    name: NAME,
    results: path.join(ROOT, 'results', 'vitest-lane'),
    check: async (file) => (await run(process.execPath, [path.join(ROOT, 'scripts', 'junit-skips.mjs'), '--lane', file])).code,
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
