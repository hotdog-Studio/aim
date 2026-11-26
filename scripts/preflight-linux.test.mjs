// Tests for the Docker lane that follows scripts/preflight-linux.mjs (Task 230d, design 6.10): the gate's Linux half is the container's own steps and then
// `corepack pnpm preflight:lane` (the real-tool suites in the lane image, two passes), so "the real-tool suites pass on the fetched Linux tools" is part of
// `preflight:linux`. The docker side is proven by the gate; here the verdict logic and what the script wires are. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { finishLinux } from './preflight-linux.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const IMAGE = 'node:24-bookworm-slim';

/** `finishLinux` with a lane that ends with `lane` and records whether it ran; resolves with what happened. */
async function finish(code, lane = 0) {
  const lines = [];
  let ran = 0;
  const exit = await finishLinux({
    code,
    image: IMAGE,
    runLane: () => {
      ran += 1;
      return Promise.resolve(lane);
    },
    log: (line) => lines.push(line),
  });
  return { exit, ran, lines };
}

describe('the Docker lane after the Linux half\'s own steps', () => {
  it('runs the lane when the container passed, and the verdict is the lane\'s', async () => {
    const passed = await finish(0, 0);
    assert.equal(passed.exit, 0);
    assert.equal(passed.ran, 1);
    assert.match(passed.lines.join('\n'), /its own steps passed .*the Docker lane runs next, both passes/);
    assert.match(passed.lines.at(-1), /^preflight:linux PASSED \(node:24-bookworm-slim, and the Docker lane's two passes\)$/);
    const failed = await finish(0, 1);
    assert.equal(failed.exit, 1);
    assert.match(failed.lines.at(-1), /^preflight:linux FAILED: the Docker lane \(corepack pnpm preflight:lane\) ended with exit 1$/);
  });

  it('does not run the lane when the container\'s own steps failed, and says what it always said', async () => {
    for (const code of [1, 2, 137, null]) {
      const out = await finish(code);
      assert.equal(out.ran, 0, String(code));
      assert.equal(out.exit, code ?? 1);
      assert.deepEqual(out.lines, [`preflight:linux FAILED with exit ${code} (${IMAGE})`]);
    }
  });

  it('carries the lane\'s own exit code up (a first-pass failure and a second-pass one are both a red gate)', async () => {
    for (const lane of [1, 2, 3, 125]) assert.equal((await finish(0, lane)).exit, lane);
  });
});

describe('what the script wires', () => {
  const text = readFileSync(path.join(ROOT, 'scripts', 'preflight-linux.mjs'), 'utf8');

  it('starts the lane (scripts/preflight-lane.mjs, by Node\'s own path) when the container has exited, and starts nothing when it is only imported', () => {
    assert.match(text, /run\(process\.execPath, \[path\.join\(ROOT, 'scripts', 'preflight-lane\.mjs'\)\]\)/);
    assert.ok(text.indexOf("docker.on('exit'") < text.indexOf("'preflight-lane.mjs'"), 'after the container has exited');
    assert.match(text, /if \(process\.argv\[1\] && import\.meta\.url === pathToFileURL\(process\.argv\[1\]\)\.href\) main\(\);/);
  });

  it('keeps the container labelled for the gate, and hands the label on to the lane\'s own container', () => {
    assert.match(text, /--label.*aim-gate=/);
    const lane = readFileSync(path.join(ROOT, 'scripts', 'preflight-lane.mjs'), 'utf8');
    assert.match(lane, /gateLabel: process\.env\.AIM_GATE_LABEL/);
    assert.match(lane, /resultsBundled: path\.join\(ROOT, 'results', 'vitest-lane-bundled'\)/);
  });

  it('gives the Linux half the room for both: 75 minutes by default, 45 for the container\'s own steps as before and 30 for the lane', () => {
    const gate = readFileSync(path.join(ROOT, 'scripts', 'sdd', 'gate.mjs'), 'utf8');
    assert.match(gate, /linux: limit\('linux', 75\)/);
    assert.match(gate, /defaults: prepare 15, linux 75, preflight 60 minutes/);
  });
});
