// Tests for the docker side of the real-tool lane (scripts/lane-run.mjs, Task 171): the container's script, how the JUnit report comes
// back on stdout, and the run with a runner of its own (no docker). The real run is `corepack pnpm preflight:lane` and Jenkins.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { setImmediate } from 'node:timers';
import { LANE_HOOK_TIMEOUT_MS } from './lane-suites.mjs';
import { BEGIN, DOCKER_FAILED, END, extractReport, inContainer, removeOnSignal, ReportFilter, REPORT, runContainer, runLane } from './lane-run.mjs';

const XML = '<testsuites><testsuite name="a"><testcase classname="a.ts" name="x &gt; y"></testcase></testsuite></testsuites>\n';
const block = (xml) => `\n${BEGIN}${Buffer.from(xml).toString('base64')}\n${END}\n`;

/**
 * A `start` for runContainer: `git archive` is a child that emits the tree and exits 0; `docker run` is a child whose stdout, exit code
 * and stdin behaviour the test scripts. Returns what was started so a test can look at the argv.
 */
function fakeStart({ stdout = '', code = 0, stdinError = false, archiveCode = 0, exitFirst = false }) {
  const started = [];
  const start = (cmd, args) => {
    const child = new EventEmitter();
    child.kill = () => {
      child.killed = true;
    };
    if (cmd === 'git') {
      child.stdout = new PassThrough();
      setImmediate(() => {
        child.stdout.end('TAR');
        child.emit('exit', archiveCode);
      });
    } else {
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      setImmediate(() => {
        if (stdinError) child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        if (exitFirst) {
          // As on a loaded Linux box: the process has exited while its last output is still in the pipe. Only 'close' comes after it.
          const cut = Math.floor(stdout.length / 2);
          child.stdout.write(stdout.slice(0, cut));
          child.emit('exit', code);
          setImmediate(() => {
            child.stdout.write(stdout.slice(cut));
            child.stdout.end();
            setImmediate(() => child.emit('close', code));
          });
          return;
        }
        child.stdout.write(stdout);
        child.stdout.end();
        setImmediate(() => {
          child.emit('exit', code);
          child.emit('close', code);
        });
      });
    }
    started.push({ cmd, args, child });
    return child;
  };
  return { start, started };
}

describe('the container script', () => {
  const script = inContainer(['a.test.ts', 'b.test.ts']);

  it('asks the tools before any suite, runs exactly the suites it is given, and prints the report whatever the suites did', () => {
    assert.ok(script.indexOf('assert-lane-tools.mjs') < script.indexOf('vitest run'));
    assert.ok(script.includes('vitest run --project worker a.test.ts b.test.ts --passWithNoTests=false'));
    assert.ok(script.includes(`--outputFile.junit=${REPORT}`));
    // a hook builds its fixtures with real programs: the suites' own 180 s bound, not vitest's 10 s default
    assert.ok(script.includes(`--hookTimeout=${LANE_HOOK_TIMEOUT_MS}`));
    // the markers are quoted (an unquoted <<< is a shell redirection) and the exit code is the suites'
    assert.ok(script.includes(`echo '${BEGIN}'`) && script.includes(`echo '${END}'`));
    assert.ok(script.indexOf('code=$?') < script.indexOf('base64'));
    assert.ok(script.trimEnd().endsWith('exit $code'));
  });
});

describe('the report block', () => {
  it('comes back as the text that was sent, and is undefined when the block is missing, damaged or empty', () => {
    assert.equal(extractReport(`vitest output\n${block(XML)}`), XML);
    assert.equal(extractReport('vitest output only'), undefined);
    assert.equal(extractReport(`${BEGIN}abc`), undefined);
    assert.equal(extractReport(`${END}${BEGIN}`), undefined);
    assert.equal(extractReport(`${BEGIN}\n${END}`), undefined);
  });

  it('is not echoed to the build log, whichever way the chunks fall, and everything else is', () => {
    const text = `before\n${block(XML)}`;
    for (const size of [1, 7, BEGIN.length, 40, text.length]) {
      let echoed = '';
      const filter = new ReportFilter((s) => {
        echoed += s;
      });
      for (let i = 0; i < text.length; i += size) filter.push(text.slice(i, i + size));
      filter.finish();
      assert.equal(echoed.trimEnd(), 'before', `chunks of ${size}`);
      assert.equal(extractReport(filter.text), XML, `chunks of ${size}`);
    }
  });

  it('echoes the whole output when there is no block, also text that ends like the start of a marker', () => {
    let echoed = '';
    const filter = new ReportFilter((s) => {
      echoed += s;
    });
    filter.push('tests failed <<<AIM-LANE');
    filter.finish();
    assert.equal(echoed, 'tests failed <<<AIM-LANE');
  });
});

describe('runContainer', () => {
  const run = (over) => {
    const fake = fakeStart(over);
    const seen = [];
    return runContainer({ start: fake.start, tag: 'aim-lane-test:abc', tree: 'TREE', name: 'run-1', suites: ['s.test.ts'], write: (s) => seen.push(s) }).then((r) => ({ ...r, fake, seen }));
  };

  it('starts git archive of the tree and a `docker run --rm` of the image as node, whose stdin is the archive', async () => {
    const out = await run({ stdout: 'hello\n', code: 0 });
    const [git, docker] = out.fake.started;
    assert.deepEqual(git.args, ['archive', '--format=tar', 'TREE']);
    assert.deepEqual(docker.args.slice(0, 7), ['run', '--rm', '-i', '--name', 'run-1', '--user', 'node']);
    assert.equal(docker.args[7], 'aim-lane-test:abc');
    assert.equal(docker.args[10], inContainer(['s.test.ts']));
    assert.deepEqual({ code: out.code, output: out.output }, { code: 0, output: 'hello\n' });
    assert.equal(out.seen.join(''), 'hello\n');
  });

  it('passes the container’s exit code on, and does not throw when the container died before reading the archive (EPIPE)', async () => {
    const out = await run({ stdout: 'no such image\n', code: 125, stdinError: true });
    assert.equal(out.code, 125);
  });

  it('waits for the end of the container’s output, not for its exit: the report block is read whole when the process exits first', async () => {
    const out = await run({ stdout: `tests done\n${block(XML)}`, code: 0, exitFirst: true });
    assert.equal(out.code, 0);
    assert.equal(extractReport(out.output), XML);
    assert.equal(out.seen.join('').trimEnd(), 'tests done');
  });

  it('kills docker when git archive fails', async () => {
    const out = await run({ code: 0, archiveCode: 128 });
    assert.equal(out.fake.started[1].child.killed, true);
  });
});

describe('removeOnSignal', () => {
  it('removes the container before the process ends with 128 plus the signal, for an interrupt and for a terminate', () => {
    const proc = new EventEmitter();
    const events = [];
    removeOnSignal({ proc, remove: () => events.push('remove'), exit: (code) => events.push(`exit ${code}`) });
    proc.emit('SIGINT');
    proc.emit('SIGTERM');
    assert.deepEqual(events, ['remove', 'exit 130', 'remove', 'exit 143']);
    assert.equal(proc.listenerCount('SIGHUP'), 0);
  });
});

describe('runLane', () => {
  let results;
  before(async () => {
    results = await mkdtemp(join(tmpdir(), 'aim-lane-results-'));
  });
  after(async () => {
    await rm(results, { recursive: true, force: true });
  });

  const lane = (runs, extra = {}) => {
    const queue = [...runs];
    const ensured = [];
    const checks = [];
    const start = (cmd, args) => (cmd === 'git' ? fakeStart({}).start(cmd, args) : fakeStart(queue.shift()).start(cmd, args));
    const done = runLane({
      ensureImage: () => {
        ensured.push(1);
        return Promise.resolve('aim-lane-test:abc');
      },
      start,
      tree: 'TREE',
      name: 'run-1',
      results,
      check: (file) => {
        checks.push(file);
        return Promise.resolve(extra.checkCode ?? 0);
      },
      write: () => undefined,
    });
    return done.then((code) => ({ code, ensured: ensured.length, checks }));
  };

  it('writes the report, has it judged, and ends with the judgement when the suites passed', async () => {
    const out = await lane([{ stdout: block(XML), code: 0 }]);
    assert.equal(out.code, 0);
    assert.deepEqual(out.checks, [join(results, 'test-results.xml')]);
    assert.equal(await readFile(join(results, 'test-results.xml'), 'utf8'), XML);
    const failing = await lane([{ stdout: block(XML), code: 0 }], { checkCode: 1 });
    assert.equal(failing.code, 1);
  });

  it('ends with the suites’ code and keeps the report, without judging the skips, when they failed', async () => {
    const out = await lane([{ stdout: block(XML), code: 1 }]);
    assert.equal(out.code, 1);
    assert.deepEqual(out.checks, []);
    assert.equal(await readFile(join(results, 'test-results.xml'), 'utf8'), XML);
  });

  it('fails a run that ended 0 without a report, and never leaves the last run’s report to pass for this one', async () => {
    await writeFile(join(results, 'test-results.xml'), 'STALE');
    const out = await lane([{ stdout: 'tests passed\n', code: 0 }]);
    assert.equal(out.code, 1);
    assert.deepEqual(out.checks, []);
    await assert.rejects(readFile(join(results, 'test-results.xml'), 'utf8'), { code: 'ENOENT' });
  });

  it('checks the image again and runs once more when docker itself could not run the container', async () => {
    const out = await lane([
      { stdout: 'Unable to find image\n', code: DOCKER_FAILED },
      { stdout: block(XML), code: 0 },
    ]);
    assert.equal(out.code, 0);
    assert.equal(out.ensured, 2);
    const twice = await lane([
      { stdout: '', code: DOCKER_FAILED },
      { stdout: '', code: DOCKER_FAILED },
    ]);
    assert.equal(twice.code, DOCKER_FAILED);
  });
});
