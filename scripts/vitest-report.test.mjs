// Where vitest writes its JUnit report, with `CI` set and not (vitest.config.ts). Jenkins sets CI=true and publishes
// results/vitest/test-results.xml; the real-tool lanes (scripts/preflight-lane-native.mjs, scripts/lane-run.mjs, scripts/preflight-loop.mjs) name
// their own file on the command line and read it back. A config that names the report as the REPORTER's own option beats the command line's
// `--outputFile.junit=`: on Jenkins the native lane's report went to the default path (and overwrote the unit stage's) and the lane found none
// of its own. These cases start the real vitest on one tiny test file of the core project, in each state, and look at the files.
// A run starts a process: it has the runner's own 120 s bound and a limit of its own under it (below), and nothing here is asserted about how long it took.
// Two of the cases must write or remove the real default path (results/vitest/test-results.xml): each puts back what was there, but a hard kill of the test
// could leave the published file deleted or replaced. On Jenkins `test:scripts` runs before `test:ci`, which writes it again.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
/**
 * A run's own limit, in ms. The runner's `timeout` above cannot end a SYNCHRONOUS child: `spawnSync` blocks the event loop its timer runs on, so a vitest that
 * hangs would hold `test:scripts` until the stage's bound. The call carries a limit of its own, under the runner's, and `SIGKILL` (a hung program may ignore a gentler signal).
 */
const RUN_LIMIT_MS = 100_000;

/** Runs `node <args>` in the repository with its own time limit; fails, saying so, when the limit ended it (status null) or it ended with anything but 0. */
function runNode(args, env, limitMs = RUN_LIMIT_MS) {
  const run = spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: 'utf8', timeout: limitMs, killSignal: 'SIGKILL' });
  assert.notEqual(run.status, null, `the run was ended by its own time limit of ${limitMs} ms (signal ${run.signal ?? 'none'}); it did not finish\n${run.stdout}\n${run.stderr}`);
  assert.equal(run.status, 0, `the run ended ${run.status}\n${run.stdout}\n${run.stderr}`);
}

/** One vitest run of the tiny file: `ci` is the value of CI (undefined: not set at all), `args` follow the file. */
function runVitest(ci, args) {
  const env = { ...process.env };
  delete env.CI;
  if (ci !== undefined) env.CI = ci;
  runNode([VITEST, 'run', '--project', 'core', TEST_FILE, ...args], env);
}

describe('a run of a program under its own time limit', () => {
  it('fails, saying the limit ended it, when the program does not finish (a child that waits a minute, limit 300 ms)', () => {
    assert.throws(() => runNode(['-e', 'setTimeout(() => {}, 60_000)'], process.env, 300), /ended by its own time limit of 300 ms/);
  });

  it('fails with the exit code when the program ends with one', () => {
    assert.throws(() => runNode(['-e', 'process.exit(3)'], process.env), /the run ended 3/);
  });
});

describe('where the JUnit report lands', () => {
  let scratch;
  let before; // the default report's bytes as they were before the case, put back after it (undefined: there was none)
  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), 'aim-vitest-report-'));
    before = existsSync(DEFAULT_REPORT) ? readFileSync(DEFAULT_REPORT) : undefined;
    rmSync(DEFAULT_REPORT, { force: true }); // every case starts with no file there: what is found after it is what the run wrote
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
    if (before === undefined) rmSync(DEFAULT_REPORT, { force: true });
    else writeFileSync(DEFAULT_REPORT, before);
  });

  it('with CI unset and no option writes no report at all', BOUND, () => {
    runVitest(undefined, []);
    assert.equal(existsSync(DEFAULT_REPORT), false, 'a run without CI wrote the default report');
  });

  it('with CI unset and the option writes the file the option names and nothing at the default path', BOUND, () => {
    const mine = path.join(scratch, 'mine.xml');
    runVitest(undefined, ['--reporter=default', '--reporter=junit', `--outputFile.junit=${mine}`]);
    assert.match(readFileSync(mine, 'utf8'), /<testsuites/);
    assert.equal(existsSync(DEFAULT_REPORT), false, 'the option\'s run wrote the default path too');
  });

  it('with CI=true and no option writes the report Jenkins publishes', BOUND, () => {
    runVitest('true', []);
    assert.match(readFileSync(DEFAULT_REPORT, 'utf8'), /<testsuites/);
  });

  it('with CI=true and the option writes the file the option names and nothing at the default path', BOUND, () => {
    const mine = path.join(scratch, 'mine.xml');
    runVitest('true', ['--reporter=default', '--reporter=junit', `--outputFile.junit=${mine}`]);
    assert.match(readFileSync(mine, 'utf8'), /<testsuites/);
    assert.equal(existsSync(DEFAULT_REPORT), false, 'the lane report overwrote the unit stage\'s path');
  });
});
