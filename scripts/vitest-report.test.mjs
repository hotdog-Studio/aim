// Where vitest writes its JUnit report, with `CI` set and not (vitest.config.ts). Jenkins sets CI=true and publishes
// results/vitest/test-results.xml; the real-tool lanes (scripts/preflight-lane-native.mjs, scripts/lane-run.mjs, scripts/preflight-loop.mjs) name
// their own file on the command line and read it back. A config that names the report as the REPORTER's own option beats the command line's
// `--outputFile.junit=`: on Jenkins the native lane's report went to the default path (and overwrote the unit stage's) and the lane found none
// of its own. These cases start the real vitest on one tiny test file of the core project, in each state, and look at the files.
// A run starts a process: it has the runner's own 120 s bound, and nothing here is asserted about how long it took.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';

const ROOT = path.join(import.meta.dirname, '..');
const VITEST = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const TEST_FILE = 'packages/core/src/version.test.ts';
/** What Jenkins publishes (the Jenkinsfile's `junit testResults:`), as the config names it. */
const DEFAULT_REPORT = path.join(ROOT, 'results', 'vitest', 'test-results.xml');
const BOUND = { timeout: 120_000 };

/** The default report as it is now: its bytes and time, or undefined when there is none. */
function stateOf(file) {
  return existsSync(file) ? { bytes: readFileSync(file), mtimeMs: statSync(file).mtimeMs } : undefined;
}

/** One vitest run of the tiny file: `ci` is the value of CI (undefined: not set at all), `args` follow the file. */
function runVitest(ci, args) {
  const env = { ...process.env };
  delete env.CI;
  if (ci !== undefined) env.CI = ci;
  const run = spawnSync(process.execPath, [VITEST, 'run', '--project', 'core', TEST_FILE, ...args], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(run.status, 0, `vitest ended ${run.status}\n${run.stdout}\n${run.stderr}`);
}

describe('where the JUnit report lands', () => {
  let scratch;
  let before; // the default report as it was before the case, put back after it
  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), 'aim-vitest-report-'));
    before = stateOf(DEFAULT_REPORT);
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
    if (before === undefined) rmSync(DEFAULT_REPORT, { force: true });
    else writeFileSync(DEFAULT_REPORT, before.bytes);
  });

  it('with CI unset and no option writes no report at all', BOUND, () => {
    runVitest(undefined, []);
    assert.deepEqual(stateOf(DEFAULT_REPORT)?.mtimeMs, before?.mtimeMs);
  });

  it('with CI unset and the option writes the file the option names and nothing at the default path', BOUND, () => {
    const mine = path.join(scratch, 'mine.xml');
    runVitest(undefined, ['--reporter=default', '--reporter=junit', `--outputFile.junit=${mine}`]);
    assert.match(readFileSync(mine, 'utf8'), /<testsuites/);
    assert.deepEqual(stateOf(DEFAULT_REPORT)?.mtimeMs, before?.mtimeMs);
  });

  it('with CI=true and no option writes the report Jenkins publishes', BOUND, () => {
    rmSync(DEFAULT_REPORT, { force: true });
    runVitest('true', []);
    assert.match(readFileSync(DEFAULT_REPORT, 'utf8'), /<testsuites/);
  });

  it('with CI=true and the option writes the file the option names and nothing at the default path', BOUND, () => {
    rmSync(DEFAULT_REPORT, { force: true });
    const mine = path.join(scratch, 'mine.xml');
    runVitest('true', ['--reporter=default', '--reporter=junit', `--outputFile.junit=${mine}`]);
    assert.match(readFileSync(mine, 'utf8'), /<testsuites/);
    assert.equal(existsSync(DEFAULT_REPORT), false, 'the lane report overwrote the unit stage\'s path');
  });
});
