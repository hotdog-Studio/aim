// Tests for the docker side of the real-tool lane (scripts/lane-run.mjs, Task 171): the container's script, how the JUnit report comes
// back on stdout, and the run with a runner of its own (no docker). The real run is `corepack pnpm preflight:lane` and Jenkins.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { EventEmitter } from 'node:events';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { setImmediate } from 'node:timers';
import { LANE_HOOK_TIMEOUT_MS } from './lane-suites.mjs';
import { BEGIN, BEGIN_BUNDLED, DOCKER_FAILED, END, END_BUNDLED, extractReport, inContainer, passCodes, removeOnSignal, ReportFilter, REPORT, REPORT_BUNDLED, runContainer, runLane } from './lane-run.mjs';

const XML = '<testsuites><testsuite name="a"><testcase classname="a.ts" name="x &gt; y"></testcase></testsuite></testsuites>\n';
const block = (xml) => `\n${BEGIN}${Buffer.from(xml).toString('base64')}\n${END}\n`;
const bundledBlock = (xml) => `\n${BEGIN_BUNDLED}${Buffer.from(xml).toString('base64')}\n${END_BUNDLED}\n`;
const passes = (first, bundled) => `<<<AIM-LANE-PASSES first=${first} bundled=${bundled}>>>\n`;
/** What a container that ran both passes prints: each pass's report and the line that gives both exit codes. */
const twoPasses = (xml = XML, other = XML, codes = [0, 0]) => `first pass output\n${block(xml)}second pass output\n${bundledBlock(other)}${passes(...codes)}`;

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
  const lines = script.split('\n');

  it('asks the tools before any suite, runs exactly the suites it is given, and prints the report whatever the suites did', () => {
    assert.ok(script.indexOf('assert-lane-tools.mjs') < script.indexOf('vitest run'));
    assert.ok(script.includes('vitest run --project worker a.test.ts b.test.ts --passWithNoTests=false'));
    assert.ok(script.includes(`--outputFile.junit=${REPORT}`));
    // a hook builds its fixtures with real programs: the suites' own 180 s bound, not vitest's 10 s default
    assert.ok(script.includes(`--hookTimeout=${LANE_HOOK_TIMEOUT_MS}`));
    // the markers are quoted (an unquoted <<< is a shell redirection) and the exit code is the suites'
    assert.ok(script.includes(`echo '${BEGIN}'`) && script.includes(`echo '${END}'`));
    assert.ok(script.indexOf('code=$?') < script.indexOf('base64'));
  });

  it('runs the second pass after the first one\'s report: the lane\'s Linux mode, on the tools fetched into the image, whatever the first pass did, and prints its own report apart', () => {
    assert.equal(REPORT_BUNDLED, 'results/vitest-lane-bundled/test-results.xml');
    const second = 'AIM_BUNDLED_TOOLS_DIR=/opt/aim-tools/linux-$(node -p process.arch) node scripts/preflight-lane-native.mjs';
    assert.ok(lines.includes(second), 'the second pass is preflight:lane:native with the image\'s folder for its own architecture');
    assert.ok(script.indexOf(`echo '${END}'`) < script.indexOf(second), 'after the first pass\'s report went out');
    assert.ok(script.indexOf('code=$?') < script.indexOf(second));
    assert.ok(script.indexOf(second) < script.indexOf('bundled=$?') && script.indexOf('bundled=$?') < script.indexOf(`echo '${BEGIN_BUNDLED}'`));
    assert.ok(script.includes(`if [ -f ${REPORT_BUNDLED} ]; then echo; echo '${BEGIN_BUNDLED}'; base64 -w0 ${REPORT_BUNDLED}; echo; echo '${END_BUNDLED}'; fi`));
    assert.ok(!script.includes('AIM_REAL_TOOL_LANE'), 'the first pass runs as it always did; the second pass sets its own environment inside the stage');
  });

  it('gives the two exit codes on one line that says which pass is which, and ends with the first pass\'s code when it failed, else the second\'s', () => {
    assert.ok(script.includes('echo "<<<AIM-LANE-PASSES first=$code bundled=$bundled>>>"'));
    assert.ok(script.indexOf('bundled=$?') < script.indexOf('AIM-LANE-PASSES'));
    assert.deepEqual(lines.slice(-2), ['if [ $code -ne 0 ]; then exit $code; fi', 'exit $bundled']);
  });

  it('still stops at once when a tool of the image does not answer (the first pass\'s assert): no suite, no second pass', () => {
    assert.ok(lines.includes('node scripts/assert-lane-tools.mjs || exit 1'));
    assert.ok(script.indexOf('assert-lane-tools.mjs') < script.indexOf('vitest run'));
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

  it('keeps the second pass\'s report apart: its own markers, and the first pass\'s extractReport does not take it', () => {
    const other = '<testsuites><testsuite name="b"></testsuite></testsuites>\n';
    const output = twoPasses(XML, other);
    assert.equal(extractReport(output), XML);
    assert.equal(extractReport(output, BEGIN_BUNDLED, END_BUNDLED), other);
    assert.equal(extractReport(`only the first\n${block(XML)}`, BEGIN_BUNDLED, END_BUNDLED), undefined);
    assert.equal(extractReport(bundledBlock(other)), undefined);
  });

  it('reads the two exit codes of a container that ran both passes, and nothing from one that did not get so far', () => {
    assert.deepEqual(passCodes(twoPasses(XML, XML, [0, 1])), { first: 0, bundled: 1 });
    assert.deepEqual(passCodes(twoPasses(XML, XML, [3, 0])), { first: 3, bundled: 0 });
    assert.equal(passCodes('assert-lane-tools: 2 of 18 tools failed'), undefined);
    assert.equal(passCodes('<<<AIM-LANE-PASSES first=x bundled=0>>>'), undefined);
  });

  it('echoes the text between the two reports (the second pass\'s own log) and hides both reports, whichever way the chunks fall', () => {
    const text = twoPasses();
    for (const size of [1, 7, BEGIN.length, BEGIN_BUNDLED.length, 40, text.length]) {
      let echoed = '';
      const filter = new ReportFilter((part) => {
        echoed += part;
      });
      for (let i = 0; i < text.length; i += size) filter.push(text.slice(i, i + size));
      filter.finish();
      assert.equal(echoed.replaceAll('\n', ' ').replaceAll(/ +/g, ' ').trim(), `first pass output second pass output ${passes(0, 0).trim()}`, `chunks of ${size}`);
      assert.equal(extractReport(filter.text), XML, `chunks of ${size}`);
      assert.equal(extractReport(filter.text, BEGIN_BUNDLED, END_BUNDLED), XML, `chunks of ${size}`);
    }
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

  it('labels the container with the gate\'s label when it is run by one, so a gate that stops or times out can remove it', async () => {
    const fake = fakeStart({ stdout: '', code: 0 });
    await runContainer({ start: fake.start, tag: 'aim-lane-test:abc', tree: 'TREE', name: 'run-1', suites: ['s.test.ts'], gateLabel: 'abc12345-77', write: () => undefined });
    const docker = fake.started[1].args;
    assert.deepEqual(docker.slice(0, 9), ['run', '--rm', '-i', '--name', 'run-1', '--label', 'aim-gate=abc12345-77', '--user', 'node']);
    assert.equal(docker[9], 'aim-lane-test:abc');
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

  let bundled;
  before(async () => {
    bundled = await mkdtemp(join(tmpdir(), 'aim-lane-results-bundled-'));
  });
  after(async () => {
    await rm(bundled, { recursive: true, force: true });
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
      resultsBundled: bundled,
      check: (file) => {
        checks.push(file);
        return Promise.resolve(typeof extra.checkCode === 'function' ? extra.checkCode(file) : (extra.checkCode ?? 0));
      },
      write: () => undefined,
    });
    return done.then((code) => ({ code, ensured: ensured.length, checks }));
  };
  const seenErrors = async (work) => {
    const lines = [];
    const error = console.error;
    console.error = (line) => lines.push(String(line));
    try {
      return { ...(await work()), lines };
    } finally {
      console.error = error;
    }
  };

  it('writes both passes\' reports apart, has each judged, and ends with the judgement when both passes passed', async () => {
    const other = '<testsuites><testsuite name="second"></testsuite></testsuites>\n';
    const out = await lane([{ stdout: twoPasses(XML, other), code: 0 }]);
    assert.equal(out.code, 0);
    assert.deepEqual(out.checks, [join(results, 'test-results.xml'), join(bundled, 'test-results.xml')]);
    assert.equal(await readFile(join(results, 'test-results.xml'), 'utf8'), XML);
    assert.equal(await readFile(join(bundled, 'test-results.xml'), 'utf8'), other);
    const failing = await lane([{ stdout: twoPasses(), code: 0 }], { checkCode: 1 });
    assert.equal(failing.code, 1);
  });

  it('says which pass failed its skip check, and judges both (the second\'s failure is not hidden by the first\'s)', async () => {
    const second = await seenErrors(() => lane([{ stdout: twoPasses(), code: 0 }], { checkCode: (file) => (file.startsWith(bundled) ? 1 : 0) }));
    assert.equal(second.code, 1);
    assert.equal(second.checks.length, 2);
    assert.match(second.lines.join('\n'), /second pass \(the tools fetched into the image\).*skipped a case/s);
    assert.doesNotMatch(second.lines.join('\n'), /first pass/);
    const both = await seenErrors(() => lane([{ stdout: twoPasses(), code: 0 }], { checkCode: 2 }));
    assert.equal(both.code, 2);
    assert.match(both.lines.join('\n'), /first pass \(the image's own tools, found on PATH\).*second pass/s);
  });

  it('ends with the failing pass\'s code and keeps both reports, without judging the skips, and says which pass it was', async () => {
    const first = await seenErrors(() => lane([{ stdout: twoPasses(XML, XML, [1, 0]), code: 1 }]));
    assert.equal(first.code, 1);
    assert.deepEqual(first.checks, []);
    assert.equal(await readFile(join(results, 'test-results.xml'), 'utf8'), XML);
    assert.equal(await readFile(join(bundled, 'test-results.xml'), 'utf8'), XML);
    assert.match(first.lines.join('\n'), /first pass \(the image's own tools, found on PATH\) failed with exit 1/);
    assert.doesNotMatch(first.lines.join('\n'), /second pass .* failed/);
    const second = await seenErrors(() => lane([{ stdout: twoPasses(XML, XML, [0, 1]), code: 1 }]));
    assert.equal(second.code, 1);
    assert.match(second.lines.join('\n'), /second pass \(the tools fetched into the image\) failed with exit 1/);
    assert.doesNotMatch(second.lines.join('\n'), /first pass .* failed/);
    const both = await seenErrors(() => lane([{ stdout: twoPasses(XML, XML, [3, 4]), code: 3 }]));
    assert.equal(both.code, 3);
    assert.match(both.lines.join('\n'), /first pass .* failed with exit 3[\s\S]*second pass .* failed with exit 4/);
  });

  it('says so when the container ended without giving the passes\' codes (the first pass\'s tool check stopped it, or the image has no folder of fetched tools)', async () => {
    const out = await seenErrors(() => lane([{ stdout: 'assert-lane-tools: 2 of 18 tools failed\n', code: 1 }]));
    assert.equal(out.code, 1);
    assert.match(out.lines.join('\n'), /the container ended with exit 1 before the passes reported: the first pass's tool check failed, or the container died/);
  });

  it('fails a run that ended 0 without a report from either pass, naming the pass, and never leaves the last run’s reports to pass for this one', async () => {
    await writeFile(join(results, 'test-results.xml'), 'STALE');
    await writeFile(join(bundled, 'test-results.xml'), 'STALE');
    const none = await seenErrors(() => lane([{ stdout: 'tests passed\n', code: 0 }]));
    assert.equal(none.code, 1);
    assert.deepEqual(none.checks, []);
    await assert.rejects(readFile(join(results, 'test-results.xml'), 'utf8'), { code: 'ENOENT' });
    await assert.rejects(readFile(join(bundled, 'test-results.xml'), 'utf8'), { code: 'ENOENT' });
    assert.match(none.lines.join('\n'), /the first pass sent no JUnit report/);
    const onlyFirst = await seenErrors(() => lane([{ stdout: `${block(XML)}${passes(0, 0)}`, code: 0 }]));
    assert.equal(onlyFirst.code, 1);
    assert.deepEqual(onlyFirst.checks, []);
    assert.match(onlyFirst.lines.join('\n'), /the second pass sent no JUnit report/);
  });

  it('checks the image again and runs once more when docker itself could not run the container', async () => {
    const out = await lane([
      { stdout: 'Unable to find image\n', code: DOCKER_FAILED },
      { stdout: twoPasses(), code: 0 },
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
