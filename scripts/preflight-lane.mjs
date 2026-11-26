#!/usr/bin/env node
// The real-tool lane (Task 171, D25, SC-01): the worker's suites that run against real binaries (scripts/lane-suites.mjs: rclone, restic,
// ascmhl, the transforms' tools, ffmpeg, the Immich CLI against a fake Immich server) in the cached lane image
// (scripts/lane-image.mjs), as the unprivileged `node` user. Jenkins' "Run Real-Tool Tests" stage runs this on every push; locally it is
// `corepack pnpm preflight:lane` (`preflight:linux` runs it too, after its own steps, so the gate's Linux half proves both passes).
//
// It runs the suites TWICE in the one container (scripts/lane-run.mjs; Task 230d, design 6.10): the first pass on the image's own tools, found on PATH, and the second on the tools
// `tools:fetch` put into the image (/opt/aim-tools/linux-<arch>: the floor check, the worker's resolver asked with PATH empty, then the same suites on the fetched copies:
// `preflight:lane:native` in its Linux mode). Each pass has its own report (results/vitest-lane and results/vitest-lane-bundled) and a failure says which pass it was.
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
import { removeOnSignal, runLane } from './lane-run.mjs';
import { runner } from './run.mjs';
import { workingTree } from './working-tree.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const { start, run, runSync } = runner(ROOT, process.env);
const NAME = `aim-lane-run-${randomBytes(4).toString('hex')}`;

/** Removes the run's container (also one that is still running); never throws. */
const removeContainer = () => runSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });

removeOnSignal({ proc: process, remove: removeContainer, exit: (code) => process.exit(code) });

async function lane() {
  const tree = workingTree(runSync, ROOT);
  return await runLane({
    ensureImage: () => ensureLaneImage({ runner: { run, runSync }, tree }),
    start,
    tree,
    name: NAME,
    results: path.join(ROOT, 'results', 'vitest-lane'),
    resultsBundled: path.join(ROOT, 'results', 'vitest-lane-bundled'),
    gateLabel: process.env.AIM_GATE_LABEL,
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
