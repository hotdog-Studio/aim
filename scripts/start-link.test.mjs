// The parent link, the parent-death watch and the log file: a parent that owns the supervisor (the desktop app) stops it with the
// line "stop" on its standard input, or by closing that input, and a supervisor that dies leaves no worker and no web behind.
//
// The first block runs on both machines: the gate (`underParentLink`), the stop line reader, the stop's code and the steps the supervisor says, the children's
// stdio and environment and the log file's rotation, on fake children and a fake clock. The second block runs the REAL supervisor (start.mjs) over a fake tree
// of real processes (a worker that keeps the lock and serves `POST /shutdown`, a web) on both machines: the stop line, the end of the input, a closed input
// WITHOUT the variable, the log file (the supervisor's lines and a child's, the rotation at the start) and a closed output pipe. The third block is POSIX only:
// a supervisor ended with SIGKILL leaves no worker and no web, with the real worker and the real `web-entry.mjs`.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  HANDLE_KILL_BOUND_MS,
  LOG_KEEP,
  STOP_BOUND_MARGIN_MS,
  LOG_MAX_BYTES,
  PARENT_LINK_ENV,
  PARENT_STOP,
  PARENT_WATCH_ENV,
  WEB_ENDED_EXIT,
  bufferStopSignals,
  childEnv,
  childSpawnOptions,
  childStdio,
  createOutput,
  createSupervisor,
  defaultCommands,
  endByHandleFirst,
  exitedWithin,
  guardOutputStreams,
  openLogFile,
  parentWatchOf,
  rotateLogFile,
  stopCodeOf,
  underParentLink,
  watchParentLines,
} from './start.mjs';
import { ANNOUNCE_SOURCE, goneWithin, knownAlive, readyPid, readyPort, stillOurs } from './test-processes.mjs';

// The waits below have no deadline of their own: the runner's timeout of the case that calls one ends the case. A wait that is still going when its case has timed out ends when the
// file's cases are over (it would otherwise keep this file's process running for ever).
const fileOver = new globalThis.AbortController();
after(() => fileOver.abort());

const { fetch } = globalThis;

describe('the supervisor under a parent (both machines)', () => {
  it('is under a parent when AIM_PARENT_LINK is exactly stdin, on every platform; the old variable means nothing', () => {
    assert.equal(PARENT_LINK_ENV, 'AIM_PARENT_LINK');
    assert.equal(underParentLink({ AIM_PARENT_LINK: 'stdin' }), true);
    assert.equal(underParentLink({}), false);
    for (const value of ['', '1', 'STDIN', 'stdin ', 'pipe']) assert.equal(underParentLink({ AIM_PARENT_LINK: value }), false, JSON.stringify(value));
    assert.equal(underParentLink({ AIM_HELPER_ENTRY: '1' }), false, 'AIM_HELPER_ENTRY is gone, with no alias');
  });

  it("counts the parent's stop as SIGTERM's (143), and the signals as before", () => {
    assert.equal(stopCodeOf(PARENT_STOP), 143);
    assert.equal(stopCodeOf('SIGTERM'), 143);
    assert.equal(stopCodeOf('SIGINT'), 130);
  });

  it('the line "stop" is a stop, once, wherever the chunks split it; other lines are not', () => {
    const input = new PassThrough();
    const reasons = [];
    watchParentLines(input, { onStop: (reason) => reasons.push(reason) });
    input.write('hello\nst');
    assert.deepEqual(reasons, []);
    input.write('op\r\nstop\n');
    input.end();
    assert.deepEqual(reasons, ['the line "stop" on stdin']);
  });

  it('stdin closing is a stop (the parent is gone), and so is a stdin that fails', async () => {
    const closed = new PassThrough();
    const reasons = [];
    watchParentLines(closed, { onStop: (reason) => reasons.push(reason) });
    closed.end('stopping soon\n');
    await new Promise((resolve) => closed.on('end', resolve));
    assert.deepEqual(reasons, ['stdin closed: the parent is gone']);

    const broken = new PassThrough();
    const said = [];
    watchParentLines(broken, { onStop: (reason) => said.push(reason) });
    broken.emit('error', new Error('EPIPE'));
    assert.deepEqual(said, ['stdin failed (EPIPE): the parent is gone']);
  });

  it('a stop line that comes before the supervisor exists is held and handed over, as a signal is', () => {
    const sources = new Map();
    const stops = bufferStopSignals(['SIGINT', PARENT_STOP], (name, fn) => sources.set(name, fn), stopCodeOf);
    sources.get(PARENT_STOP)();
    const forwarded = [];
    assert.deepEqual(stops.attach((signal, code) => forwarded.push([signal, code])), { signal: PARENT_STOP, code: 143 });
    sources.get(PARENT_STOP)();
    assert.deepEqual(forwarded, [[PARENT_STOP, 143]]);
  });

  const STOP_BOUND_MS = 38_000 + STOP_BOUND_MARGIN_MS;

  /** A supervisor on fake children and a fake clock; `stopLines` collects what `stopLog` is told. */
  function world({ withStopLog = true, platform = 'win32', stopBoundMs, link = false } = {}) {
    let clock = 0;
    const timers = [];
    const children = [];
    const lines = [];
    const stopLines = [];
    const exits = [];
    const hardExits = [];
    const supervisor = createSupervisor({
      spawnChild: (argv, role) => {
        const child = Object.assign(new EventEmitter(), { argv, role, signals: [] });
        child.kill = (signal) => child.signals.push(signal);
        children.push(child);
        return child;
      },
      now: () => clock,
      setTimer: (fn, ms) => {
        const timer = { at: clock + ms, fn, live: true };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => {
        if (timer) timer.live = false;
      },
      log: (line) => lines.push(line),
      exit: (code) => exits.push(code),
      hardExit: (code) => hardExits.push(code),
      stopBoundMs,
      link,
      killAfterMs: 38_000,
      backoffMs: 1000,
      backoffMaxMs: 30_000,
      stableMs: 60_000,
      platform,
      askWorkerToStop: () => Promise.resolve(),
      ...(withStopLog ? { stopLog: (line) => stopLines.push(line) } : {}),
    });
    supervisor.start(['worker'], [['web']]);
    const advance = (ms) => {
      clock += ms;
      for (const timer of timers.filter((t) => t.live && t.at <= clock)) {
        timer.live = false;
        timer.fn();
      }
    };
    return { supervisor, children, lines, stopLines, exits, hardExits, advance };
  }

  it('starts the worker and the web with no console window of their own: windowsHide in the options the supervisor passes (a detached supervisor has no console to give them)', () => {
    const options = childSpawnOptions({ cwd: 'C:\\app', link: true, watch: false, logFd: 7, env: { A: '1' } });
    assert.deepEqual(options, { cwd: 'C:\\app', stdio: ['ignore', 7, 7], env: { A: '1' }, windowsHide: true });
    assert.equal(childSpawnOptions({ cwd: 'x', link: false, watch: true, env: {} }).windowsHide, true, 'a console run is the same: only a child with no stdio of its own is given no window');
  });

  it('its own bound: under a parent link, a stop whose children never end ends the supervisor itself, after the kill delay and the margin, with one line and exit 1', () => {
    const w = world({ stopBoundMs: STOP_BOUND_MS, link: true });
    w.supervisor.forward(PARENT_STOP, 143);
    w.advance(38_000);
    assert.deepEqual(w.hardExits, [], 'the kill delay is first: the forced end is tried');
    w.advance(STOP_BOUND_MS - 38_000 - 1);
    assert.deepEqual(w.hardExits, []);
    w.advance(1);
    assert.deepEqual(w.hardExits, [1]);
    assert.deepEqual(w.exits, [], 'the bound does not let the helper\'s job go: it ends what is left when the supervisor ends');
    assert.equal(w.stopLines.at(-1), `start: stop: the supervisor's own bound (${STOP_BOUND_MS} ms) ran out with 2 child(ren) still running: ending now, exit 1`);
  });

  it('its bound is armed by the first stop only, on every platform, and is gone when the last child has ended', () => {
    for (const platform of ['win32', 'linux']) {
      const w = world({ platform, stopBoundMs: STOP_BOUND_MS, link: true });
      w.advance(STOP_BOUND_MS * 2);
      assert.deepEqual(w.hardExits, [], `${platform}: nothing is bound before a stop`);
      w.supervisor.forward(PARENT_STOP, 143);
      w.children[0].emit('exit', 0, null);
      w.children[1].emit('exit', 0, null);
      assert.equal(w.exits.length, 1, platform);
      w.advance(STOP_BOUND_MS * 2);
      assert.deepEqual(w.hardExits, [], `${platform}: an orderly end disarms it`);
    }
  });

  it('has no bound without the parent link (a container or a console run is stopped by its own signal, as before)', () => {
    const w = world({ stopBoundMs: STOP_BOUND_MS });
    w.supervisor.forward('SIGTERM', 143);
    w.advance(10 * STOP_BOUND_MS);
    assert.deepEqual(w.hardExits, []);
  });

  it('the bound stands after the kill delay of 38 s and before the 90 s the app\'s own `--quit` waits', () => {
    assert.ok(STOP_BOUND_MARGIN_MS > 0 && 38_000 + STOP_BOUND_MARGIN_MS < 90_000);
  });

  it("says each step of a stop with the time since it began: the request, its answer, each child's end, the exit code", async () => {
    const w = world();
    w.supervisor.forward(PARENT_STOP, 143);
    await Promise.resolve();
    w.advance(1200);
    w.children[0].emit('exit', 0, null);
    assert.deepEqual(w.children[1].signals, ['SIGTERM'], 'the web is ended once the worker is down');
    w.advance(300);
    w.children[1].emit('exit', 1, null);
    assert.deepEqual(w.exits, [0]);
    assert.deepEqual(w.stopLines, [
      `start: stop: ${PARENT_STOP} received; asking the worker to stop (POST /shutdown)`,
      'start: stop: the worker took the stop request (0 ms)',
      'start: stop: the worker exited with 0 (1200 ms)',
      'start: stop: the web exited with 1 (1500 ms)',
      "start: stop: every child has ended (1500 ms); letting the helper's job go, exit 0",
    ]);
    assert.deepEqual(w.lines, [], 'nothing else is said');
  });

  it('says when the kill delay runs out and what it ends', () => {
    const w = world();
    w.supervisor.forward(PARENT_STOP, 143);
    w.advance(38_000);
    assert.ok(w.stopLines.includes('start: stop: the kill delay (38000 ms) ran out: ending 2 child(ren) by force'), w.stopLines.join('\n'));
    assert.deepEqual(w.children.map((c) => c.signals.at(-1)), ['SIGKILL', 'SIGKILL']);
  });

  it("a stop from the parent off Windows ends the fake tree in order and counts as SIGTERM's: both children are told SIGTERM, a web that exits 143 is clean, the supervisor exits 0", () => {
    const w = world({ platform: 'linux' });
    w.supervisor.forward(PARENT_STOP, 143);
    assert.deepEqual(w.children.map((c) => c.signals), [['SIGTERM'], ['SIGTERM']]);
    w.children[0].emit('exit', 0, null);
    assert.deepEqual(w.exits, []);
    w.children[1].emit('exit', 143, null);
    assert.deepEqual(w.exits, [0]);
    assert.deepEqual(w.stopLines, ['start: stop: the worker exited with 0 (0 ms)', 'start: stop: the web exited with 143 (0 ms)']);
  });

  for (const platform of ['linux', 'win32']) {
    it(`${platform}: a stop that arrives while the web waits to be restarted after a crash is one orderly stop, and the restart never happens`, async () => {
      const w = world({ platform });
      w.children[1].emit('exit', 1, null);
      assert.match(w.lines.at(-1), /restarting in 1000 ms/);
      w.supervisor.forward(PARENT_STOP, 143);
      await Promise.resolve();
      w.advance(5000);
      assert.equal(w.children.length, 2, 'no second web was started');
      w.children[0].emit('exit', 0, null);
      assert.deepEqual(w.exits, [0], 'one exit, once the worker is down');
      assert.equal(w.stopLines.filter((line) => line.includes('every child has ended') || line.includes('the worker exited')).length, platform === 'win32' ? 2 : 1);
    });
  }

  it("the children's stdio: a pipe for standard input when the supervisor watches, none under the link without a watch (a child must not read the stop line), inherited otherwise; the log file for output", () => {
    assert.deepEqual(childStdio(), ['inherit', 'inherit', 'inherit']);
    assert.deepEqual(childStdio({ link: true }), ['ignore', 2, 2], "Windows under a parent: the supervisor's stdin is the parent's pipe; its stdout carries the status lines, so a child's output goes to its stderr");
    assert.deepEqual(childStdio({ watch: true }), ['pipe', 'inherit', 'inherit']);
    assert.deepEqual(childStdio({ link: true, watch: true }), ['pipe', 2, 2], "a pipe of its own, not the parent's");
    assert.deepEqual(childStdio({ link: true, watch: true, logFd: 7 }), ['pipe', 7, 7]);
    assert.deepEqual(childStdio({ logFd: 9 }), ['inherit', 9, 9]);
    assert.deepEqual(childStdio({ link: true, watch: true, door: true }), ['pipe', 'pipe', 2], "the door's standard output is its report: a pipe the supervisor reads");
    assert.deepEqual(childStdio({ link: true, door: true, logFd: 7 }), ['pipe', 'pipe', 7], 'Windows too: the door ends itself when its input ends');
  });

  it('the parent-death watch is on everywhere but Windows, where the job ends the children', () => {
    assert.equal(parentWatchOf('linux'), true);
    assert.equal(parentWatchOf('darwin'), true);
    assert.equal(parentWatchOf('win32'), false);
  });

  it("a watched child gets AIM_PARENT_WATCH=1; an unwatched one never has it, whatever the supervisor's own environment says", () => {
    assert.equal(PARENT_WATCH_ENV, 'AIM_PARENT_WATCH');
    assert.equal(childEnv({ role: 'worker', env: {}, watch: true }).AIM_PARENT_WATCH, '1');
    assert.equal(childEnv({ role: 'web', env: { AIM_PARENT_WATCH: '1' }, watch: false }).AIM_PARENT_WATCH, undefined);
    assert.equal('AIM_PARENT_WATCH' in childEnv({ role: 'worker', env: { AIM_PARENT_WATCH: '1' } }), false);
  });

  for (const platform of ['win32', 'linux']) {
    it(`${platform}: the web is started as web-entry.mjs beside start.mjs, one command line everywhere`, () => {
      const dir = join(tmpdir(), 'aim-folder');
      const [worker, web] = defaultCommands(dir, 'node-binary');
      assert.deepEqual(worker, ['node-binary', join(dir, 'worker', 'dist', 'main.mjs')]);
      assert.deepEqual(web, ['node-binary', join(dir, 'web-entry.mjs')]);
    });
  }

  /** A child as `endByHandleFirst` sees it: its handle's kill, its exit state, and the order of what was done to it. */
  function endable({ exitsOnKill }) {
    const steps = [];
    const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null });
    child.kill = (signal) => {
      steps.push(`kill ${signal}`);
      if (exitsOnKill) {
        child.signalCode = signal;
        child.emit('exit', null, signal);
      }
      return true;
    };
    return { child, steps };
  }

  it('under a parent on Windows the web is ended through its own handle first (no process created during a shutdown); the tree killer runs only if it is still there after the bound', async () => {
    const quick = endable({ exitsOnKill: true });
    await endByHandleFirst(quick.child, 'SIGTERM', { platform: 'win32', waitExit: (ms) => exitedWithin(quick.child, ms), end: () => quick.steps.push('tree') });
    assert.deepEqual(quick.steps, ['kill SIGTERM']);

    const stuck = endable({ exitsOnKill: false });
    const lines = [];
    const bounds = [];
    await endByHandleFirst(stuck.child, 'SIGTERM', {
      platform: 'win32',
      waitExit: (ms) => {
        bounds.push(ms);
        return Promise.resolve(false);
      },
      end: (child, signal, platform) => stuck.steps.push(`tree ${child.pid} ${signal} ${platform}`),
      log: (line) => lines.push(line),
    });
    assert.deepEqual(stuck.steps, ['kill SIGTERM', 'tree 4242 SIGTERM win32']);
    assert.deepEqual(bounds, [HANDLE_KILL_BOUND_MS]);
    assert.deepEqual(lines, [`start: stop: pid 4242 was still running ${HANDLE_KILL_BOUND_MS} ms after it was ended by its handle; ending its tree`]);

    const gone = endable({ exitsOnKill: true });
    gone.child.exitCode = 0;
    await endByHandleFirst(gone.child, 'SIGTERM', { platform: 'win32', waitExit: () => Promise.resolve(true), end: () => gone.steps.push('tree') });
    assert.deepEqual(gone.steps, [], "a child that has exited is left alone: its pid may be a stranger's");
  });

  it('exitedWithin: true at the exit, false when the bound runs out first, true at once for a child that has exited', async () => {
    const timers = [];
    const fakeTimer = (fn, ms) => {
      const timer = { fn, ms, live: true };
      timers.push(timer);
      return timer;
    };
    const cancel = (timer) => {
      timer.live = false;
    };
    const exits = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    const soon = exitedWithin(exits, 3000, fakeTimer, cancel);
    exits.emit('exit', 0, null);
    assert.equal(await soon, true);
    assert.equal(timers[0].live, false, 'the bound is cleared');

    const stays = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    const late = exitedWithin(stays, 3000, fakeTimer, cancel);
    timers[1].fn();
    assert.equal(await late, false);
    assert.equal(stays.listenerCount('exit'), 0, 'no listener is left behind');

    assert.equal(await exitedWithin(Object.assign(new EventEmitter(), { exitCode: 1, signalCode: null }), 3000, fakeTimer, cancel), true);
  });

  for (const platform of ['win32', 'linux']) {
    it(`${platform}: without a stopLog (a native start, the Linux image) a stop says nothing new`, () => {
      const w = world({ withStopLog: false, platform });
      w.supervisor.forward('SIGINT', 130);
      w.children[0].emit('exit', 0, null);
      w.children[1].emit('exit', 0, null);
      assert.deepEqual(w.exits, [0]);
      assert.deepEqual(w.lines, []);
      assert.deepEqual(w.stopLines, []);
    });
  }
});

describe('the supervisor\'s output: the log file and a closed pipe (both machines)', () => {
  let dir;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-log-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** A file of `bytes` bytes holding `text` repeated. */
  const fileOf = (name, bytes, text = 'x') => writeFile(join(dir, name), text.repeat(bytes));
  const contentOf = (name) => readFileSync(join(dir, name), 'utf8');

  it('the cap is 5 MiB and three old files are kept', () => {
    assert.equal(LOG_MAX_BYTES, 5 * 1024 * 1024);
    assert.equal(LOG_KEEP, 3);
  });

  it('a file at the cap, a small one and a missing one are not rotated', async () => {
    await fileOf('a.log', 10);
    assert.equal(rotateLogFile(join(dir, 'a.log'), { maxBytes: 10 }), false, 'exactly at the cap is not over it');
    assert.equal(rotateLogFile(join(dir, 'a.log'), { maxBytes: 100 }), false);
    assert.equal(rotateLogFile(join(dir, 'missing.log'), { maxBytes: 1 }), false);
    assert.deepEqual(await readdir(dir), ['a.log']);
  });

  it('a file over the cap becomes <name>.1, the older ones move up, and the third old one is dropped', async () => {
    const file = join(dir, 'aim.log');
    await writeFile(file, 'newest-over-the-cap');
    await writeFile(`${file}.1`, 'one');
    await writeFile(`${file}.2`, 'two');
    await writeFile(`${file}.3`, 'three');
    assert.equal(rotateLogFile(file, { maxBytes: 5 }), true);
    assert.deepEqual((await readdir(dir)).sort(), ['aim.log.1', 'aim.log.2', 'aim.log.3']);
    assert.equal(contentOf('aim.log.1'), 'newest-over-the-cap');
    assert.equal(contentOf('aim.log.2'), 'one');
    assert.equal(contentOf('aim.log.3'), 'two');
  });

  it('keeps at most three old files over many rotations, the newest in .1', async () => {
    const file = join(dir, 'aim.log');
    for (let n = 1; n <= 6; n += 1) {
      await writeFile(file, `run ${n} `.repeat(4)); // NOSONAR S9382: each rotation needs the last one's files
      assert.equal(rotateLogFile(file, { maxBytes: 5 }), true);
    }
    assert.deepEqual((await readdir(dir)).sort(), ['aim.log.1', 'aim.log.2', 'aim.log.3']);
    assert.match(contentOf('aim.log.1'), /^run 6 /);
    assert.match(contentOf('aim.log.3'), /^run 4 /);
  });

  it('opens the file for appending, makes its folder, and rotates a file over the real cap first', async () => {
    const file = join(dir, 'deep', 'er', 'aim.log');
    const first = openLogFile(file);
    assert.equal(first.warning, undefined);
    assert.ok(existsSync(file));
    assert.ok(Number.isInteger(first.fd));

    const big = join(dir, 'big.log');
    await fileOf('big.log', LOG_MAX_BYTES + 1);
    const { fd, warning } = openLogFile(big);
    assert.equal(warning, undefined);
    assert.ok(fd > 0);
    assert.equal(statSync(`${big}.1`).size, LOG_MAX_BYTES + 1, 'the old content moved');
    assert.equal(statSync(big).size, 0, 'the new file is empty');
  });

  it('creates the log file readable by its owner only (0o600), for append', () => {
    const asked = [];
    const { fd } = openLogFile(join(dir, 'private.log'), {
      open: (file, flags, mode) => {
        asked.push([flags, mode]);
        return openSync(file, flags, mode);
      },
    });
    assert.ok(Number.isInteger(fd));
    assert.deepEqual(asked, [['a', 0o600]]);
  });

  it('createOutput writes lines to the file when there is one, else to stderr; a failed write never throws', async () => {
    const { fd } = openLogFile(join(dir, 'aim.log'));
    createOutput({ fd }).line('to the file');
    createOutput({ fd }).write('and without a newline');
    assert.equal(contentOf('aim.log'), 'to the file\nand without a newline');

    const seen = [];
    createOutput({ stderr: { write: (text) => seen.push(text) } }).line('to stderr');
    assert.deepEqual(seen, ['to stderr\n']);

    const throwing = createOutput({
      stderr: {
        write: () => {
          throw new Error('EPIPE');
        },
      },
    });
    assert.doesNotThrow(() => throwing.line('into a closed pipe'));
    assert.doesNotThrow(() => createOutput({ fd: 99_999 }).line('into a bad descriptor'));
  });

  it('a failed stream is said once where logging still works: the file, else the other stream', async () => {
    const { fd } = openLogFile(join(dir, 'aim.log'));
    createOutput({ fd }).noteFailure('stderr', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    assert.match(contentOf('aim.log'), /^start: stderr failed \(EPIPE\); what is written to it is dropped from now on\n$/);

    const out = [];
    const err = [];
    const output = createOutput({ stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } });
    output.noteFailure('stderr', new Error('closed'));
    output.noteFailure('stdout', new Error('closed too'));
    assert.deepEqual(out, ['start: stderr failed (closed); what is written to it is dropped from now on\n']);
    assert.deepEqual(err, ['start: stdout failed (closed too); what is written to it is dropped from now on\n']);
  });

  it('an error on stdout or stderr is swallowed, and told once per stream: it is no uncaught exception', () => {
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const told = [];
    guardOutputStreams({ stdout, stderr }, (name, error) => told.push([name, error.code]));
    assert.doesNotThrow(() => {
      stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      stdout.emit('error', Object.assign(new Error('stream destroyed'), { code: 'ERR_STREAM_DESTROYED' }));
      stdout.emit('error', new Error('anything else'));
    });
    assert.deepEqual(told, [['stderr', 'EPIPE'], ['stdout', 'ERR_STREAM_DESTROYED']]);
  });
});

// ---- the real supervisor over a fake tree of real processes (both machines) ----

const START = join(import.meta.dirname, 'start.mjs');
const WEB_ENTRY = join(import.meta.dirname, 'web-entry.mjs');
const WORKER_MAIN = join(import.meta.dirname, '..', 'apps', 'worker', 'src', 'main.ts');
const WINDOWS = process.platform === 'win32';
const SKIP_ON_WINDOWS = WINDOWS ? 'POSIX only: the parent-death watch is the pipe; Windows has the job (scripts/start-job.test.mjs)' : false;

// The stand-in worker: the lock, the token and the route of the real one. Writes `<marker>.ready` once it listens, and `<marker>.env` with what it was given.
// On `POST /shutdown` with the token it answers 202, writes `<marker>.stopping`, removes the lock and exits 0; a SIGTERM (POSIX) does the same.
// `<marker>.started` is written first thing (with its pid); with FAKE_TOKEN_DELAY_MS the lock, the token and the listening come that many ms later (a worker still starting up).
const FAKE_WORKER = `
import http from 'node:http';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
${ANNOUNCE_SOURCE}
const [cfg, marker] = process.argv.slice(2);
const token = 'fake-token';
// The test closes the supervisor's output pipes: a stand-in that inherited one must not die of the write error.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
const stop = () => {
  writeFileSync(marker + '.stopping', '1');
  rmSync(join(cfg, 'aim.lock'), { force: true });
  process.exit(0);
};
process.on('SIGTERM', stop);
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/shutdown' && req.headers.authorization === 'Bearer ' + token) {
    res.statusCode = 202;
    res.end('{"stopping":true}', () => setImmediate(stop));
  } else {
    res.statusCode = 401;
    res.end();
  }
});
console.log('the stand-in worker says hello');
writeFileSync(marker + '.env', JSON.stringify({ AIM_PARENT_WATCH: process.env.AIM_PARENT_WATCH ?? null }));
announce(marker + '.started', String(process.pid));
const up = () => {
  writeFileSync(join(cfg, 'aim.lock'), JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
  writeFileSync(join(cfg, 'worker.token'), token);
  server.listen(Number(new URL(process.env.AIM_WORKER_URL).port), '127.0.0.1', () => announce(marker + '.ready', String(process.pid)));
};
const delay = Number(process.env.FAKE_TOKEN_DELAY_MS ?? 0);
if (delay > 0) setTimeout(up, delay);
else up();
setInterval(() => existsSync(cfg) || process.exit(0), 50);
`;

// A web stand-in: counts its starts in `<marker>.log`, writes `<marker>.ready` and `<marker>.env`, exits 143 on SIGTERM as the Next server does, exits 1 once
// `<marker>.die` exists (a web that dies on its own), and ends when its folder is gone.
const FAKE_WEB = `
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname } from 'node:path';
${ANNOUNCE_SOURCE}
const [marker] = process.argv.slice(2);
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
appendFileSync(marker + '.log', process.pid + '\\n');
writeFileSync(marker + '.env', JSON.stringify({ AIM_PARENT_WATCH: process.env.AIM_PARENT_WATCH ?? null }));
process.on('SIGTERM', () => process.exit(143));
console.error('the stand-in web says hello');
// A port only this process holds: the test asks it, not the pid, whether the web is gone (Windows hands a dead pid to the next process).
const server = createServer((socket) => {
  socket.on('error', () => {});
  socket.end();
});
server.on('error', () => {});
server.listen(0, '127.0.0.1', () => {
  announce(marker + '.port', String(server.address().port));
  announce(marker + '.ready', String(process.pid));
});
setInterval(() => {
  if (!existsSync(dirname(marker))) process.exit(0);
  if (existsSync(marker + '.die')) {
    rmSync(marker + '.die');
    process.exit(1);
  }
}, 20);
`;

// A preload that records every evaluation of process.stdin (the stream is created by the first one) without evaluating it itself.
const HOOK = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const real = Object.getOwnPropertyDescriptor(process, 'stdin').get;
const marker = join(process.env.HOOK_DIR, 'touched');
Object.defineProperty(process, 'stdin', { configurable: true, get() { appendFileSync(marker, 'x'); return real.call(process); } });
`;

describe('the real supervisor under a parent link, over a fake tree (both machines)', () => {
  let dir;
  let cfg;
  let port;
  /** The supervisors the current test started (see afterEach). */
  const supervisors = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-link-'));
    cfg = join(dir, 'cfg');
    await mkdir(cfg);
    await writeFile(join(dir, 'worker.mjs'), FAKE_WORKER);
    await writeFile(join(dir, 'web.mjs'), FAKE_WEB);
    await writeFile(join(dir, 'hook.mjs'), HOOK);
    port = await freePort();
  });

  // A failing test must not leave a supervisor and its children running: every supervisor still up is killed, and the directory goes, which ends the stand-ins.
  afterEach(async () => {
    const started = supervisors.splice(0);
    for (const { child } of started) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      child.stderr.destroy();
      child.stdout.destroy();
    }
    await Promise.all(started.map(({ exited }) => exited.catch(() => undefined)));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const baseEnv = () => ({ ...process.env, AIM_AUTH: '', AIM_START_KILL_AFTER_MS: '', AIM_CONFIG_DIR: cfg, AIM_WORKER_URL: `http://127.0.0.1:${port}`, AIM_PARENT_WATCH: '1', HOSTNAME: undefined, AIM_PARENT_LINK: undefined, AIM_LOG_FILE: undefined });
  const tree = () => [
    [process.execPath, join(dir, 'worker.mjs'), cfg, join(dir, 'w')],
    [process.execPath, join(dir, 'web.mjs'), join(dir, 'web')],
  ];

  /** Runs start.mjs over the fake tree; `exited` resolves with its code and stderr. The parent's end of its stdin is `child.stdin`. */
  function startSupervisor(env = {}, cmds = tree(), { hook = false } = {}) {
    const preload = hook ? ['--import', pathToFileURL(join(dir, 'hook.mjs')).href] : [];
    const child = spawn(process.execPath, [...preload, START], { env: { ...baseEnv(), ...env, AIM_START_CMDS: JSON.stringify(cmds), HOOK_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let stdout = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    // Whatever the test does to its end of the pipe, the supervisor's stdin is a parent's: an error here is not the test's.
    child.stdin.on('error', () => undefined);
    const exited = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve({ code, signal, stderr, stdout }));
    });
    supervisors.push({ child, exited });
    return { child, exited, stderr: () => stderr, stdout: () => stdout };
  }

  const linked = (env = {}) => startSupervisor({ AIM_PARENT_LINK: 'stdin', ...env });

  // No deadline of its own: the runner's timeout of the case that calls it ends a file that never comes.
  async function waitFor(file) {
    while (!existsSync(file)) await sleep(20, undefined, { signal: fileOver.signal }); // NOSONAR S9382: a poll
  }
  const ready = async () => {
    await waitFor(join(dir, 'w.ready'));
    await waitFor(join(dir, 'web.ready'));
  };

  /** Whether something still listens on the web stand-in's port (a pid cannot say: Windows hands a dead pid to the next process). */
  async function webIsUp() {
    const at = await readyPort(join(dir, 'web.port'));
    return new Promise((resolve) => {
      const socket = connect(at, '127.0.0.1');
      socket.on('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.on('error', () => resolve(false));
    });
  }

  /** The pids of the worker and the web stand-ins, taken while both are running (a pid alone proves nothing on Windows: scripts/test-processes.mjs). */
  async function treePids() {
    const worker = await readyPid(join(dir, 'w.ready'));
    const web = await readyPid(join(dir, 'web.ready'));
    return knownAlive([worker, web]);
  }

  const startsOfWeb = () => (existsSync(join(dir, 'web.log')) ? readFileSync(join(dir, 'web.log'), 'utf8').trim().split('\n').length : 0);

  /** The lines of `text` that hold each piece, in the order of `pieces`: every piece must be found after the one before it. */
  function assertInOrder(text, pieces) {
    let at = -1;
    for (const piece of pieces) {
      const next = text.indexOf(piece, at + 1);
      assert.ok(next > at, `"${piece}" after the line before it:\n${text}`);
      at = next;
    }
  }

  it('the line "stop" on standard input stops the tree in order: the worker is stopped, the web ends, the supervisor says so and exits 0', { timeout: 20_000 }, async () => {
    const sup = linked();
    await ready();
    assert.equal(await webIsUp(), true);
    const pids = await treePids();
    sup.child.stdin.write('stop\n');
    const result = await sup.exited;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(await goneWithin(pids, 5000), [], 'no process of the tree is left');
    // The two children are signalled together off Windows, so their own order is not pinned; the stop comes first and the supervisor's own end last.
    assertInOrder(result.stderr, ['start: stop: the line "stop" on stdin', 'start: stopped, exit 0']);
    assert.match(result.stderr, /start: stop: the worker exited with 0/);
    assert.match(result.stderr, /start: stop: the web (exited with 143|was killed by SIGTERM)/);
    assert.ok(existsSync(join(dir, 'w.stopping')), 'the worker was stopped, not cut');
    assert.equal(existsSync(join(cfg, 'aim.lock')), false, 'the lock is released');
    assert.equal(await webIsUp(), false, 'the web is gone');
    assert.equal(startsOfWeb(), 1, 'and was not started again');
  });

  it('the end of standard input is the same stop: the parent is gone', { timeout: 20_000 }, async () => {
    const sup = linked();
    await ready();
    const pids = await treePids();
    sup.child.stdin.end();
    const result = await sup.exited;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(await goneWithin(pids, 5000), [], 'no process of the tree is left');
    assertInOrder(result.stderr, ['start: stop: stdin closed: the parent is gone', 'start: stopped, exit 0']);
    assert.match(result.stderr, /start: stop: the worker exited with 0/);
    assert.ok(existsSync(join(dir, 'w.stopping')));
    assert.equal(await webIsUp(), false);
  });

  it("a closed standard input WITHOUT AIM_PARENT_LINK stops nothing: a container's stdin is closed from the start", { timeout: 20_000 }, async () => {
    const sup = startSupervisor();
    sup.child.stdin.end();
    await ready();
    assert.equal(sup.child.exitCode, null, 'the supervisor keeps running');
    assert.equal(existsSync(join(dir, 'w.stopping')), false);
    assert.equal(await webIsUp(), true);
    assert.doesNotMatch(sup.stderr(), /stdin|stop:/);
    // The stand-ins end with their folder once the test has ended the supervisor; none is left.
    const pids = await treePids();
    sup.child.kill('SIGKILL');
    await sup.exited;
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    assert.deepEqual(await goneWithin(pids, 5000), [], 'nothing left once the folder is gone');
  });

  it('without AIM_PARENT_LINK the supervisor never evaluates process.stdin (not even by importing node:process); with it, it does', { timeout: 20_000 }, async () => {
    const plain = startSupervisor({}, tree(), { hook: true });
    await ready();
    assert.equal(existsSync(join(dir, 'touched')), false, 'standard input was not touched');
    plain.child.kill('SIGKILL');
    await plain.exited;
  });

  it('with AIM_PARENT_LINK the supervisor evaluates process.stdin to read the stop line', { timeout: 20_000 }, async () => {
    const sup = startSupervisor({ AIM_PARENT_LINK: 'stdin' }, tree(), { hook: true });
    await ready();
    assert.equal(existsSync(join(dir, 'touched')), true);
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
  });

  it('a line "stop" on standard input without the variable is only text: nothing reads it', { timeout: 20_000 }, async () => {
    const sup = startSupervisor();
    await ready();
    sup.child.stdin.write('stop\n');
    sup.child.stdin.end();
    assert.equal(await webIsUp(), true);
    assert.equal(sup.child.exitCode, null);
    assert.equal(existsSync(join(dir, 'w.stopping')), false);
    assert.doesNotMatch(sup.stderr(), /stdin|stop:/);
    sup.child.kill('SIGKILL');
    await sup.exited;
  });

  it('the children get AIM_PARENT_WATCH=1 off Windows (and the pipe it stands for) and never have it on Windows, whatever the supervisor\'s own environment says', { timeout: 20_000 }, async () => {
    const sup = linked();
    await ready();
    const expected = WINDOWS ? null : '1';
    assert.equal(JSON.parse(await readFile(join(dir, 'w.env'), 'utf8')).AIM_PARENT_WATCH, expected, 'the worker');
    assert.equal(JSON.parse(await readFile(join(dir, 'web.env'), 'utf8')).AIM_PARENT_WATCH, expected, 'the web');
    sup.child.stdin.write('stop\n');
    assert.equal((await sup.exited).code, 0);
  });

  describe('a stop that comes before the worker has written its token', () => {
    it('waits for the token and asks the worker, which stops in order: no force, exit 0, no kill delay', { timeout: 30_000 }, async () => {
      const sup = linked({ FAKE_TOKEN_DELAY_MS: '1500' });
      await waitFor(join(dir, 'w.started'));
      // The stand-in web takes its stop handler only once it runs: a stop that beats it kills the web by the signal, which is no clean end.
      await waitFor(join(dir, 'web.ready'));
      sup.child.stdin.write('stop\n');
      const result = await sup.exited;
      assert.equal(result.code, 0, result.stderr);
      assert.ok(existsSync(join(dir, 'w.stopping')), 'the worker was stopped in order, not cut');
      if (WINDOWS) assert.match(result.stderr, /start: stop: the worker took the stop request/);
      assert.doesNotMatch(result.stderr, /the kill delay .* ran out/);
    });

    it('ends a worker that never writes its token by its handle at the short bound (AIM_START_ASK_WAIT_MS), not after the kill delay', { timeout: 30_000 }, async () => {
      const sup = linked({ FAKE_TOKEN_DELAY_MS: '600000', AIM_START_ASK_WAIT_MS: '1500' });
      await waitFor(join(dir, 'w.started'));
      const worker = await readyPid(join(dir, 'w.started'));
      // As above: the stand-in web must have its stop handler before the stop is sent.
      await waitFor(join(dir, 'web.ready'));
      sup.child.stdin.write('stop\n');
      const result = await sup.exited;
      assert.doesNotMatch(result.stderr, /the kill delay .* ran out/);
      if (WINDOWS) {
        assert.equal(result.code, 1, result.stderr);
        assert.match(result.stderr, /start: stop: no worker answered the stop request within 1500 ms .*ending it by its handle/);
        assert.equal(existsSync(join(dir, 'w.stopping')), false, 'it was cut, not asked');
      } else {
        assert.equal(result.code, 0, 'POSIX: the signal reaches a worker at once');
      }
      assert.deepEqual(await goneWithin(knownAlive([worker]), 5000), [], 'the worker is gone');
    });
  });

  it('a stop line is not read by a child: the worker and the web never see the parent\'s pipe', { timeout: 20_000 }, async () => {
    const reader = `
      import { writeFileSync } from 'node:fs';
      ${ANNOUNCE_SOURCE}
      let seen = '';
      process.stdin.setEncoding('utf8').on('data', (chunk) => { seen += chunk; writeFileSync(process.argv[2], seen); });
      process.on('SIGTERM', () => process.exit(0));
      announce(process.argv[2] + '.up', String(process.pid));
      setInterval(() => undefined, 1000);
    `;
    await writeFile(join(dir, 'reader.mjs'), reader);
    // The tree is two readers of their own standard input: one that inherited the parent's pipe could read the line the supervisor reads.
    const sup = startSupervisor({ AIM_PARENT_LINK: 'stdin', AIM_START_KILL_AFTER_MS: '1000' }, [
      [process.execPath, join(dir, 'reader.mjs'), join(dir, 'reads-w')],
      [process.execPath, join(dir, 'reader.mjs'), join(dir, 'reads-web')],
    ]);
    await waitFor(join(dir, 'reads-w.up'));
    await waitFor(join(dir, 'reads-web.up'));
    sup.child.stdin.write('stop\n');
    // The readers end with the stop (on Windows the worker is asked through a route these stand-ins lack, so the kill delay of 1 s ends them): the exit code is not the subject.
    await sup.exited;
    assert.equal(existsSync(join(dir, 'reads-w')), false, 'the worker read nothing');
    assert.equal(existsSync(join(dir, 'reads-web')), false, 'the web read nothing');
  });

  describe('the log file', () => {
    it('gets the supervisor\'s lines and both children\'s output, and the stop that follows a closed pipe is in it; nothing goes to the console', { timeout: 20_000 }, async () => {
      const log = join(dir, 'logs', 'aim.log');
      const sup = linked({ AIM_LOG_FILE: log });
      await ready();
      sup.child.stdin.end();
      const result = await sup.exited;
      assert.equal(result.code, 0, result.stderr);
      const text = readFileSync(log, 'utf8');
      assertInOrder(text, ['the stand-in worker says hello', 'start: stop: stdin closed: the parent is gone', 'start: stopped, exit 0']);
      assert.match(text, /start: stop: the worker exited with 0/);
      assert.ok(text.includes('the stand-in web says hello'), 'the web\'s own output (its stderr) is in the same file');
      assert.equal(result.stderr, '', 'the supervisor wrote its lines to the file only');
      assert.equal(result.stdout, '', 'and so did the children');
    });

    it('the stop line is in the file too, and the file is appended to, not replaced', { timeout: 20_000 }, async () => {
      const log = join(dir, 'aim.log');
      await writeFile(log, 'an earlier run\n');
      const sup = linked({ AIM_LOG_FILE: log });
      await ready();
      sup.child.stdin.write('stop\n');
      assert.equal((await sup.exited).code, 0);
      const text = readFileSync(log, 'utf8');
      assert.ok(text.startsWith('an earlier run\n'));
      assert.ok(text.includes('start: stop: the line "stop" on stdin'));
    });

    it('a file over 5 MiB is rotated to <name>.1 at the start, and the new file holds the new run', { timeout: 20_000 }, async () => {
      const log = join(dir, 'aim.log');
      await writeFile(log, 'x'.repeat(LOG_MAX_BYTES + 1));
      await writeFile(`${log}.1`, 'older');
      const sup = linked({ AIM_LOG_FILE: log });
      await ready();
      sup.child.stdin.write('stop\n');
      assert.equal((await sup.exited).code, 0);
      assert.equal(statSync(`${log}.1`).size, LOG_MAX_BYTES + 1);
      assert.equal(readFileSync(`${log}.2`, 'utf8'), 'older');
      const text = readFileSync(log, 'utf8');
      assert.ok(text.includes('the stand-in worker says hello'), 'the new run is in the new file');
      assert.ok(!text.includes('xxxx'), 'none of the old content is in the new file');
    });

    it('a log file that cannot be opened is one line on the console and the run goes on with its output inherited', { timeout: 20_000 }, async () => {
      // A file where the log's folder should be: the folder cannot be made.
      await writeFile(join(dir, 'a-file'), 'not a folder');
      const sup = linked({ AIM_LOG_FILE: join(dir, 'a-file', 'aim.log') });
      await ready();
      sup.child.stdin.write('stop\n');
      const result = await sup.exited;
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /start: could not open the log file .*a-file.*logging to the console instead/);
      assert.match(result.stderr, /start: stop: the line "stop" on stdin/);
    });
  });

  describe('a closed output pipe', () => {
    it('never ends the supervisor by itself: it writes to a closed stderr and stdout, and when the web dies it stops in order and ends with the code of its own rule, not a crash', { timeout: 20_000 }, async () => {
      const sup = startSupervisor({ AIM_PARENT_LINK: 'stdin' });
      await ready();
      // The parent closes its ends of the supervisor's output: every line the supervisor says from now on meets a closed pipe.
      sup.child.stderr.destroy();
      sup.child.stdout.destroy();
      await sleep(100); // NOSONAR S9382: the pipes are closed on both sides before the web dies
      assert.equal(sup.child.exitCode, null, 'the supervisor is still running');
      // The web dies on its own: under the parent link that ends AIM, in order, with the code of that rule.
      await writeFile(join(dir, 'web.die'), '1');
      const result = await sup.exited;
      assert.deepEqual({ code: result.code, signal: result.signal }, { code: WEB_ENDED_EXIT, signal: null });
      assert.ok(existsSync(join(dir, 'w.stopping')), 'the worker was stopped in order');
      assert.equal(await webIsUp(), false);
      assert.equal(startsOfWeb(), 1, 'and the web was not started again');
    });
  });
});

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ---- a killed supervisor leaves nothing (POSIX) ----

// The web's server stand-in: web-entry.mjs loads the file at web/apps/web/server.js beside it, exactly as it loads Next's.
const SERVER_STUB = `
${ANNOUNCE_SOURCE}
announce(process.env.STUB_READY, String(process.pid));
setInterval(() => undefined, 1000);
`;

describe('a supervisor killed with SIGKILL leaves no worker and no web (POSIX)', { skip: SKIP_ON_WINDOWS }, () => {
  let dir;
  const supervisors = [];
  /** Every process the test knew to be alive, so a failed case still ends them. */
  const known = new Map();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-kill-'));
  });
  afterEach(async () => {
    for (const { child } of supervisors.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    // By identity, not by number: a pid that ended and was given to a stranger is left alone (scripts/test-processes.mjs).
    for (const pid of await stillOurs(new Map(known))) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    known.clear();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  // No deadline of its own: the runner's timeout of the case that calls it ends a condition that never comes true.
  async function waitUntil(check) {
    for (;;) {
      const found = await check(); // NOSONAR S9382: a poll
      if (found) return found;
      await sleep(25, undefined, { signal: fileOver.signal }); // NOSONAR S9382: a poll
    }
  }

  it('the real worker and the real web-entry.mjs end when the supervisor is killed outright: the worker is stopped in order (the lock is released, no dirty marker), the web is gone, and both say so in the log', { timeout: 120_000 }, async () => {
    const cfg = join(dir, 'cfg');
    const folder = join(dir, 'app');
    const log = join(dir, 'aim.log');
    const stub = join(folder, 'web', 'apps', 'web');
    await Promise.all([mkdir(cfg), mkdir(stub, { recursive: true }), mkdir(join(dir, 'fake')), mkdir(join(dir, 'import'))]);
    await copyFile(WEB_ENTRY, join(folder, 'web-entry.mjs'));
    await writeFile(join(stub, 'server.js'), SERVER_STUB);
    const port = await freePort();
    const env = {
      ...process.env,
      AIM_AUTH: '',
      AIM_CONFIG_DIR: cfg,
      AIM_ALLOWED_ROOTS: join(dir, 'import'),
      AIM_FAKE_DEVICES: join(dir, 'fake'),
      AIM_LOG_FILE: log,
      AIM_WORKER_URL: `http://127.0.0.1:${port}`,
      AIM_START_CMDS: JSON.stringify([[process.execPath, WORKER_MAIN], [process.execPath, join(folder, 'web-entry.mjs')]]),
      STUB_READY: join(dir, 'web.ready'),
      HOSTNAME: undefined,
      AIM_PARENT_LINK: undefined,
    };
    const child = spawn(process.execPath, [START], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.resume();
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    supervisors.push({ child, exited });

    const token = await waitUntil(() => readFile(join(cfg, 'worker.token'), 'utf8').then((t) => t.trim() || undefined, () => undefined));
    await waitUntil(() => fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.ok, () => false));
    await waitUntil(() => existsSync(join(dir, 'web.ready')));
    const lock = JSON.parse(await readFile(join(cfg, 'aim.lock'), 'utf8'));
    const webPid = await readyPid(join(dir, 'web.ready'));
    const alive = knownAlive([lock.pid, webPid]);
    for (const [pid, at] of alive) known.set(pid, at);

    child.kill('SIGKILL');
    assert.deepEqual(await exited, { code: null, signal: 'SIGKILL' });
    assert.deepEqual(await goneWithin(alive, 60_000), [], 'no worker and no web is left');

    assert.equal(existsSync(join(cfg, 'aim.lock')), false, 'the worker stopped in order: the lock is released');
    assert.equal(existsSync(join(cfg, '.dirty-shutdown')), false, 'and left no dirty marker');
    assert.match(readFileSync(log, 'utf8'), /stdin end \(the supervisor is gone\) received; shutting down/, 'the worker says why it stopped');
  });
});
