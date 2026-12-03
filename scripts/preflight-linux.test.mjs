// Tests for the Docker lane and the Linux app stage that follow scripts/preflight-linux.mjs (Task 230d, design 6.10; Task 231): the gate's Linux half is the container's own steps, then
// `corepack pnpm preflight:lane` (the real-tool suites in the lane image, two passes), then `corepack pnpm preflight:linux-app` (the unpacked Linux app: built in the lane image and started in a
// container), so "the real-tool suites pass on the fetched Linux tools" and "the Linux app starts" are part of `preflight:linux`. The docker side is proven by the gate; here the
// verdict logic and what the script wires are. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { finishLinux } from './preflight-linux.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const IMAGE = 'node:24-bookworm-slim';

/** `finishLinux` with a lane that ends with `lane` and an app stage that ends with `app`, recording whether each ran; resolves with what happened. */
async function finish(code, lane = 0, app = 0) {
  const lines = [];
  const ran = { lane: 0, app: 0 };
  const exit = await finishLinux({
    code,
    image: IMAGE,
    runLane: () => {
      ran.lane += 1;
      return Promise.resolve(lane);
    },
    runApp: () => {
      ran.app += 1;
      return Promise.resolve(app);
    },
    log: (line) => lines.push(line),
  });
  return { exit, ran, lines };
}

describe('the Docker lane and the Linux app stage after the Linux half\'s own steps', () => {
  it('runs the lane when the container passed, then the Linux app stage when the lane passed, and the verdict is the last one\'s', async () => {
    const passed = await finish(0, 0, 0);
    assert.equal(passed.exit, 0);
    assert.deepEqual(passed.ran, { lane: 1, app: 1 });
    assert.match(passed.lines.join('\n'), /its own steps passed .*the Docker lane runs next, both passes/);
    assert.match(passed.lines.join('\n'), /the Docker lane's two passes passed; the Linux app stage \(corepack pnpm preflight:linux-app\) runs last/);
    assert.match(passed.lines.at(-1), /^preflight:linux PASSED \(node:24-bookworm-slim, the Docker lane's two passes, and the Linux app stage\)$/);
    const failed = await finish(0, 1);
    assert.equal(failed.exit, 1);
    assert.match(failed.lines.at(-1), /^preflight:linux FAILED: the Docker lane \(corepack pnpm preflight:lane\) ended with exit 1$/);
    const noApp = await finish(0, 0, 1);
    assert.equal(noApp.exit, 1);
    assert.match(noApp.lines.at(-1), /^preflight:linux FAILED: the Linux app stage \(corepack pnpm preflight:linux-app\) ended with exit 1$/);
  });

  it('says a Linux app stage that was SKIPPED (exit 77: it ran nothing) was skipped, and never that the stage passed: the verdict is not PASSED, and the exit code is the lane\'s (0)', async () => {
    const skipped = await finish(0, 0, 77);
    assert.equal(skipped.exit, 0, 'a skip is not a failure of the gate');
    assert.deepEqual(skipped.ran, { lane: 1, app: 1 });
    const last = skipped.lines.at(-1);
    assert.match(last, /^preflight:linux ended WITHOUT the Linux app stage: preflight:linux-app was SKIPPED \(exit 77: this lane image is not for x64, so nothing was built or started\)/);
    assert.ok(!/PASSED|passed/.test(last), last);
    assert.ok(!skipped.lines.some((line) => /^preflight:linux PASSED/.test(line)));
  });

  it('does not run the Linux app stage when the lane failed, and neither when the container\'s own steps failed, and says what it always said', async () => {
    const laneRed = await finish(0, 3, 0);
    assert.deepEqual(laneRed.ran, { lane: 1, app: 0 });
    for (const code of [1, 2, 137, null]) {
      const out = await finish(code);
      assert.deepEqual(out.ran, { lane: 0, app: 0 }, String(code));
      assert.equal(out.exit, code ?? 1);
      assert.deepEqual(out.lines, [`preflight:linux FAILED with exit ${code} (${IMAGE})`]);
    }
  });

  it('carries the lane\'s own exit code up (a first-pass failure and a second-pass one are both a red gate), and the Linux app stage\'s', async () => {
    for (const lane of [1, 2, 3, 125]) assert.equal((await finish(0, lane)).exit, lane);
    for (const app of [1, 2, 130]) assert.equal((await finish(0, 0, app)).exit, app);
  });
});

describe('what the script wires', () => {
  const text = readFileSync(path.join(ROOT, 'scripts', 'preflight-linux.mjs'), 'utf8');

  it('starts the lane (scripts/preflight-lane.mjs, by Node\'s own path) when the container has exited, and starts nothing when it is only imported', () => {
    assert.match(text, /run\(process\.execPath, \[path\.join\(ROOT, 'scripts', 'preflight-lane\.mjs'\)\]\)/);
    assert.ok(text.indexOf("docker.on('exit'") < text.indexOf("'preflight-lane.mjs'"), 'after the container has exited');
    assert.match(text, /if \(process\.argv\[1\] && import\.meta\.url === pathToFileURL\(process\.argv\[1\]\)\.href\) main\(\);/);
  });

  it('starts the Linux app stage (scripts/preflight-linux-app.mjs, by Node\'s own path) last, as a step of its own that the lane\'s result decides', () => {
    assert.match(text, /run\(process\.execPath, \[path\.join\(ROOT, 'scripts', 'preflight-linux-app\.mjs'\)\]\)/);
    assert.ok(text.indexOf("'preflight-lane.mjs'") < text.indexOf("'preflight-linux-app.mjs'"), 'after the lane');
    assert.match(text, /finishLinux\(\{ code, image, runLane, runApp, log:/);
    assert.doesNotMatch(text, /preflight-deb|preflight:deb/);
  });

  it('keeps the container labelled for the gate, and hands the label on to the lane\'s own container', () => {
    assert.match(text, /--label.*aim-gate=/);
    const lane = readFileSync(path.join(ROOT, 'scripts', 'preflight-lane.mjs'), 'utf8');
    assert.match(lane, /gateLabel: process\.env\.AIM_GATE_LABEL/);
    assert.match(lane, /resultsBundled: path\.join\(ROOT, 'results', 'vitest-lane-bundled'\)/);
    const app = readFileSync(path.join(ROOT, 'scripts', 'preflight-linux-app.mjs'), 'utf8');
    assert.match(app, /label: env\.AIM_GATE_LABEL/, 'and to the Linux app stage\'s containers (stageInputs reads it from the environment it is given: the process\'s)');
    assert.match(app, /stageInputs\(\{ runSync, argv: process\.argv\.slice\(2\), env: process\.env \}\)/);
    assert.match(app, /\.\.\.labelArgs\(label\)/);
  });
});
