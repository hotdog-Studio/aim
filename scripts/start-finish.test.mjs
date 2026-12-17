// A stop that waits for the file in flight (D154): the worker says it is finishing (a message on the channel the supervisor opened to it), the supervisor counts its
// kill bounds from the worker's last sign of life instead of from the stop, passes the report on as the status line `finishing`, and takes the parent's line `stop now`
// (Quit now). On fake children and a fake clock; the real supervisor over real processes is in scripts/start-finish-real.test.mjs. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers';
import { describe, it } from 'node:test';
import {
  FINISHING_MIN_GAP_MS,
  PARENT_GONE_QUIT_MS,
  PARENT_STOP,
  STOP_BOUND_MARGIN_MS,
  childSpawnOptions,
  childStdio,
  createSupervisor,
  finishingOf,
  requestWorkerStop,
  statusLine,
  watchParentLines,
} from './start.mjs';

const KILL_AFTER = 38_000;
const BOUND = KILL_AFTER + STOP_BOUND_MARGIN_MS;
const PLATFORMS = ['linux', 'win32'];
const REPORT = { type: 'finishing', file: 'CLIP0001.MP4', bytesDone: 2000, bytesTotal: 8000, files: 1 };

/** A supervisor on fake children and a fake clock. The worker is a fake that can send messages like the real one's channel. */
function world({ platform = 'linux', link = true, quitFails = false, quitNotUp = 0 } = {}) {
  let clock = 0;
  const timers = [];
  const children = [];
  const lines = [];
  const stopLines = [];
  const statuses = [];
  const exits = [];
  const hardExits = [];
  const quitAsks = [];
  const stopAsks = [];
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
    stopBoundMs: link ? BOUND : undefined,
    killAfterMs: KILL_AFTER,
    backoffMs: 1000,
    backoffMaxMs: 30_000,
    stableMs: 60_000,
    platform,
    link,
    askWorkerToStop: () => {
      stopAsks.push(clock);
      return Promise.resolve();
    },
    askWorkerToQuitNow: () => {
      quitAsks.push(clock);
      if (quitNotUp > 0 && quitAsks.length <= quitNotUp) return Promise.reject(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8001'), { code: 'ECONNREFUSED' }));
      return quitFails ? Promise.reject(new Error('the worker answered 500')) : Promise.resolve();
    },
    stopLog: (line) => stopLines.push(line),
    ...(link ? { status: (object) => statuses.push(object) } : {}),
  });
  supervisor.start(['worker'], [['web']]);
  const advance = (ms) => {
    const end = clock + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= end).toSorted((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      clock = due.at;
      due.fn();
    }
    clock = end;
  };
  return { supervisor, children, lines, stopLines, statuses, exits, hardExits, quitAsks, stopAsks, advance, worker: () => children[0], web: () => children[1], now: () => clock };
}

describe('the worker gets a channel to the supervisor, nobody else does', () => {
  it('childStdio adds ipc as the fourth entry only when asked, whatever else it says', () => {
    assert.deepEqual(childStdio({ link: true, watch: true, logFd: 5, ipc: true }), ['pipe', 5, 5, 'ipc']);
    assert.deepEqual(childStdio({ link: false, watch: false, ipc: true }), ['inherit', 'inherit', 'inherit', 'ipc']);
    assert.deepEqual(childStdio({ link: true, watch: true, logFd: 5 }), ['pipe', 5, 5]);
  });

  for (const watch of [true, false]) {
    it(`the options of the worker's spawn have the channel (watch ${watch}); the web's and the door's do not`, () => {
      const options = (role) => childSpawnOptions({ cwd: 'x', link: true, watch, logFd: 5, role, env: {} });
      assert.equal(options('worker').stdio.at(-1), 'ipc');
      assert.equal(options('worker').stdio.length, 4);
      assert.equal(options('web').stdio.length, 3);
      assert.equal(options('door').stdio.length, 3);
    });
  }
});

describe('finishingOf: what the supervisor takes of a message from the worker', () => {
  it('is the report, rebuilt member by member', () => {
    assert.deepEqual(finishingOf({ ...REPORT, extra: 'x' }), { file: 'CLIP0001.MP4', bytesDone: 2000, bytesTotal: 8000, files: 1 });
  });

  it('is nothing for a report of no file in flight (files 0): only a file being finished is a sign of life', () => {
    assert.equal(finishingOf({ type: 'finishing', file: '', bytesDone: 0, bytesTotal: null, files: 0 }), undefined);
    assert.equal(finishingOf({ ...REPORT, files: 0 }), undefined);
  });

  it('is nothing for anything else: another type, a member of the wrong kind, a number that is not a count', () => {
    for (const bad of [
      undefined,
      null,
      'finishing',
      7,
      { type: 'other' },
      { ...REPORT, type: 'stopping' },
      { ...REPORT, file: 3 },
      { ...REPORT, bytesDone: -1 },
      { ...REPORT, bytesDone: 1.5 },
      { ...REPORT, bytesDone: Number.NaN },
      { ...REPORT, bytesTotal: 'many' },
      { ...REPORT, bytesTotal: undefined },
      { ...REPORT, files: -1 },
      { ...REPORT, files: Number.POSITIVE_INFINITY },
    ]) {
      assert.equal(finishingOf(bad), undefined, JSON.stringify(bad));
    }
  });

  it('keeps the file name short: at most 255 characters', () => {
    assert.equal(finishingOf({ ...REPORT, file: 'x'.repeat(1000) }).file.length, 255);
  });
});

for (const platform of PLATFORMS) {
  describe(`${platform}: the kill bounds count from the worker's last sign of life`, () => {
    it('a worker that gives no sign is ended as before: killed 38 s after the stop, the supervisor 43 s after it', () => {
      const w = world({ platform });
      w.supervisor.forward(PARENT_STOP, 143);
      w.advance(KILL_AFTER - 1);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), []);
      w.advance(1);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), ['SIGKILL']);
      w.advance(STOP_BOUND_MARGIN_MS - 1);
      assert.deepEqual(w.hardExits, []);
      w.advance(1);
      assert.deepEqual(w.hardExits, [1]);
    });

    it('a worker that keeps saying it is finishing is not killed, however long it takes: 38 s after its LAST sign, it is', () => {
      const w = world({ platform });
      w.supervisor.forward(PARENT_STOP, 143);
      for (let minute = 0; minute < 60; minute += 1) {
        w.advance(30_000);
        w.worker().emit('message', REPORT);
      }
      assert.equal(w.now(), 30 * 60_000);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), [], 'half an hour on, alive and finishing: never ended');
      assert.deepEqual(w.hardExits, []);
      w.advance(KILL_AFTER - 1);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), []);
      w.advance(1);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), ['SIGKILL'], 'the worker fell silent: ended 38 s after its last sign');
      w.advance(STOP_BOUND_MARGIN_MS);
      assert.deepEqual(w.hardExits, [1], "and the supervisor's own bound counts from there too");
    });

    it('a message that is not a finishing report is no sign of life', () => {
      const w = world({ platform });
      w.supervisor.forward(PARENT_STOP, 143);
      w.advance(30_000);
      for (const message of [undefined, 'alive', { type: 'other' }, { ...REPORT, bytesDone: -5 }]) w.worker().emit('message', message);
      w.advance(8000);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), ['SIGKILL'], 'killed 38 s after the stop');
    });

    it('reports of no file in flight (files 0) are no sign of life: a worker hung in a step with no file is still killed 38 s after the stop', () => {
      const w = world({ platform });
      w.supervisor.forward(PARENT_STOP, 143);
      for (let second = 0; second < KILL_AFTER / 1000 - 1; second += 1) {
        w.advance(1000);
        w.worker().emit('message', { type: 'finishing', file: '', bytesDone: 0, bytesTotal: null, files: 0 });
      }
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), []);
      w.advance(1000);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), ['SIGKILL'], 'one report a second for 37 s did not move the kill');
      w.advance(STOP_BOUND_MARGIN_MS);
      assert.deepEqual(w.hardExits, [1]);
    });

    it('a sign after the worker was ended by force changes nothing', () => {
      const w = world({ platform });
      w.supervisor.forward(PARENT_STOP, 143);
      w.advance(KILL_AFTER);
      w.worker().emit('message', REPORT);
      w.advance(STOP_BOUND_MARGIN_MS);
      assert.deepEqual(w.hardExits, [1]);
      assert.equal(w.worker().signals.filter((s) => s === 'SIGKILL').length, 1);
    });

    it('a worker that finishes and exits ends the supervisor in order: no bound is left behind', () => {
      const w = world({ platform });
      w.supervisor.forward(PARENT_STOP, 143);
      w.advance(10_000);
      w.worker().emit('message', REPORT);
      w.worker().emit('exit', 0, null);
      w.web().emit('exit', 0, null);
      assert.deepEqual(w.exits.length, 1);
      w.advance(BOUND * 3);
      assert.deepEqual(w.hardExits, []);
    });
  });
}

describe('without the parent link (the Docker image): signs of life count too, and nothing is said to a parent', () => {
  it('the kill delay restarts at each report, and there is no bound of the supervisor to restart', () => {
    const w = world({ link: false });
    w.supervisor.forward('SIGTERM', 143);
    w.advance(37_000);
    w.worker().emit('message', REPORT);
    w.advance(37_000);
    assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), []);
    w.advance(1000);
    assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), ['SIGKILL']);
    assert.deepEqual(w.hardExits, []);
    assert.deepEqual(w.statuses, []);
  });
});

describe('the status line finishing', () => {
  it('passes the report on after the stopping line, with its file, bytes and count, and the type finishing', () => {
    const w = world();
    w.supervisor.forward('SIGTERM', 143);
    w.worker().emit('message', REPORT);
    assert.deepEqual(w.statuses, [{ type: 'stopping' }, { type: 'finishing', file: 'CLIP0001.MP4', bytesDone: 2000, bytesTotal: 8000, files: 1 }]);
    assert.equal(statusLine(w.statuses[1]), '@aim {"type":"finishing","file":"CLIP0001.MP4","bytesDone":2000,"bytesTotal":8000,"files":1}\n');
  });

  it("a stop the parent asked for says no stopping line, only the reports", () => {
    const w = world();
    w.supervisor.forward(PARENT_STOP, 143);
    w.worker().emit('message', REPORT);
    assert.deepEqual(w.statuses.map((s) => s.type), ['finishing']);
  });

  it('a worker that began its own stop (the route) is told as stopping before its first report; the supervisor has not stopped, so no bound is armed', () => {
    const w = world();
    w.worker().emit('message', REPORT);
    assert.deepEqual(w.statuses.map((s) => s.type), ['stopping', 'finishing']);
    w.advance(BOUND * 3);
    assert.deepEqual(w.hardExits, []);
    assert.deepEqual(w.worker().signals, []);
  });

  it(`at most twice a second: a report within ${FINISHING_MIN_GAP_MS} ms of the last one passed on is dropped`, () => {
    const w = world();
    w.supervisor.forward(PARENT_STOP, 143);
    w.worker().emit('message', REPORT);
    w.advance(FINISHING_MIN_GAP_MS - 1);
    w.worker().emit('message', { ...REPORT, bytesDone: 3000 });
    assert.equal(w.statuses.length, 1);
    w.advance(1);
    w.worker().emit('message', { ...REPORT, bytesDone: 4000 });
    assert.deepEqual(w.statuses.map((s) => s.bytesDone), [2000, 4000]);
    assert.ok(FINISHING_MIN_GAP_MS <= 500, 'twice a second means a gap of half a second at most');
  });

  it('a report that is dropped still counts as a sign of life', () => {
    const w = world();
    w.supervisor.forward(PARENT_STOP, 143);
    w.worker().emit('message', REPORT);
    w.advance(100);
    w.worker().emit('message', REPORT);
    w.advance(KILL_AFTER - 1);
    assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), [], 'counted from the second report, 100 ms after the first');
    w.advance(1);
    assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), ['SIGKILL']);
  });

  it('the line names a file with no bytes known', () => {
    const w = world();
    w.supervisor.forward(PARENT_STOP, 143);
    w.worker().emit('message', { type: 'finishing', file: 'CLIP0002.MP4', bytesDone: 0, bytesTotal: null, files: 1 });
    assert.deepEqual(w.statuses, [{ type: 'finishing', file: 'CLIP0002.MP4', bytesDone: 0, bytesTotal: null, files: 1 }]);
  });

  it('a report of no file in flight (files 0) says nothing on the status line', () => {
    const w = world();
    w.supervisor.forward(PARENT_STOP, 143);
    w.worker().emit('message', { type: 'finishing', file: '', bytesDone: 0, bytesTotal: null, files: 0 });
    assert.deepEqual(w.statuses, []);
  });
});

describe('Quit now', () => {
  for (const platform of PLATFORMS) {
    it(`${platform}: asks the worker once, and counts the bounds from then: later signs of life do not extend them`, async () => {
      const w = world({ platform });
      w.supervisor.forward(PARENT_STOP, 143);
      w.advance(20_000);
      w.worker().emit('message', REPORT);
      w.supervisor.quitNow();
      w.supervisor.quitNow();
      await Promise.resolve();
      assert.deepEqual(w.quitAsks, [20_000], 'once, whatever the number of lines');
      w.advance(30_000);
      w.worker().emit('message', REPORT);
      w.advance(KILL_AFTER - 30_000 - 1);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), []);
      w.advance(1);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), ['SIGKILL'], '38 s after Quit now, the old bound, whatever the worker says');
      w.advance(STOP_BOUND_MARGIN_MS);
      assert.deepEqual(w.hardExits, [1]);
    });
  }

  it('is a stop when none was asked before: the children are stopped as for the parent’s stop, then the worker is told to quit now', async () => {
    const w = world();
    w.supervisor.quitNow();
    await Promise.resolve();
    assert.deepEqual(w.worker().signals, ['SIGTERM']);
    assert.deepEqual(w.web().signals, ['SIGTERM']);
    assert.deepEqual(w.quitAsks, [0]);
    assert.deepEqual(w.statuses, [], 'the parent asked for it: no stopping line');
    w.worker().emit('exit', 0, null);
    w.web().emit('exit', 143, 'SIGTERM');
    assert.deepEqual(w.exits, [0]);
  });

  it('a worker that is not running is not asked', () => {
    const w = world();
    w.supervisor.forward(PARENT_STOP, 143);
    w.worker().emit('exit', 0, null);
    w.supervisor.quitNow();
    assert.deepEqual(w.quitAsks, []);
  });

  it('a worker that is not listening yet is asked again, as the orderly stop asks it: every 200 ms until it answers, then never again', async () => {
    const w = world({ quitNotUp: 3 });
    w.supervisor.quitNow();
    for (let round = 0; round < 8; round += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      w.advance(200);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(w.quitAsks, [0, 200, 400, 600], 'refused three times, answered the fourth');
    assert.ok(w.lines.every((line) => !line.includes('could not tell')), w.lines.join('\n'));
    assert.ok(w.stopLines.some((line) => line.includes('the worker took Quit now')), w.stopLines.join('\n'));
  });

  it('a worker that never listens is asked for as long as the orderly stop asks (10 s) and then left to its bounds: killed 38 s after Quit now', async () => {
    const w = world({ quitNotUp: Number.POSITIVE_INFINITY });
    w.supervisor.quitNow();
    for (let round = 0; round < 60; round += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      w.advance(200);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(w.quitAsks.at(-1) <= 10_000, true, 'no ask after the 10 s');
    assert.equal(w.quitAsks.length > 40, true, 'asked every 200 ms until then');
    assert.ok(w.lines.some((line) => line.includes('could not tell the worker to quit now')), w.lines.join('\n'));
    w.advance(KILL_AFTER - 12_000);
    assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), ['SIGKILL']);
  });

  it('a refused ask is said in the log and the bounds still hold', async () => {
    const w = world({ quitFails: true });
    w.supervisor.quitNow();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(w.lines.some((line) => line.includes('could not tell the worker to quit now (the worker answered 500)')), w.lines.join('\n'));
    w.advance(KILL_AFTER);
    assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), ['SIGKILL']);
  });
});

describe('the line "stop now" of the parent', () => {
  it('is Quit now, and a stop if none came before: onStop once, then onQuitNow', () => {
    const input = new PassThrough();
    const seen = [];
    watchParentLines(input, { onStop: (reason) => seen.push(['stop', reason]), onQuitNow: () => seen.push(['now']), onLine: (text) => seen.push(['line', text]) });
    input.write('stop no');
    input.write('w\r\n');
    assert.deepEqual(seen, [['stop', 'the line "stop now" on stdin'], ['now']]);
  });

  it('after the line "stop" it is still heard, each time it comes, and it never reaches onLine', () => {
    const input = new PassThrough();
    const seen = [];
    watchParentLines(input, { onStop: () => seen.push('stop'), onQuitNow: () => seen.push('now'), onLine: (text) => seen.push(`line:${text}`) });
    input.write('stop\nlan on\nstop now\nstop now\n');
    assert.deepEqual(seen, ['stop', 'now', 'now']);
  });

  it('without a handler for it, it is still a stop', () => {
    const input = new PassThrough();
    const seen = [];
    watchParentLines(input, { onStop: (reason) => seen.push(reason) });
    input.write('stop now\n');
    assert.deepEqual(seen, ['the line "stop now" on stdin']);
  });

  it('the end of the input after it is nothing new', () => {
    const input = new PassThrough();
    const seen = [];
    watchParentLines(input, { onStop: () => seen.push('stop'), onQuitNow: () => seen.push('now') });
    input.write('stop now\n');
    input.end();
    assert.deepEqual(seen, ['stop', 'now']);
  });
});

describe('requestWorkerStop with now: the route is asked with the body { "now": true }', () => {
  const seam = (calls) => ({
    platform: 'linux',
    env: { AIM_CONFIG_DIR: '/c', AIM_WORKER_URL: 'http://127.0.0.1:8123' },
    readFile: () => Promise.resolve('token\n'),
    fetchFn: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve({ status: 202 });
    },
  });

  it('with now it posts the JSON body with its content type', async () => {
    const calls = [];
    await requestWorkerStop({ ...seam(calls), now: true });
    assert.equal(calls[0].url, 'http://127.0.0.1:8123/shutdown');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.body, '{"now":true}');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer token');
  });

  it('without it the request is as it always was: no body, no content type', async () => {
    const calls = [];
    await requestWorkerStop(seam(calls));
    assert.equal(calls[0].init.body, undefined);
    assert.deepEqual(Object.keys(calls[0].init.headers), ['Authorization']);
  });
});

describe('the parent is gone (its pipe ended): the stop keeps a bound, counted from the end of the pipe', () => {
  /** `watchParentLines` on a stream with a fake clock: what it calls, and when. */
  function watched(options = {}) {
    let clock = 0;
    const timers = [];
    const input = new PassThrough();
    const got = { stops: [], gone: [], bound: [], quits: [] };
    watchParentLines(input, {
      onStop: (reason) => got.stops.push([clock, reason]),
      onQuitNow: () => got.quits.push(clock),
      onGone: () => got.gone.push(clock),
      onGoneBound: () => got.bound.push(clock),
      setTimer: (fn, ms) => {
        const timer = { at: clock + ms, fn, live: true, unref: () => timer };
        timers.push(timer);
        return timer;
      },
      ...options,
    });
    const advance = (ms) => {
      const end = clock + ms;
      for (;;) {
        const due = timers.filter((t) => t.live && t.at <= end).toSorted((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.live = false;
        clock = due.at;
        due.fn();
      }
      clock = end;
    };
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    return { input, got, advance, tick };
  }

  it('an input that ends with no stop before it is a stop and the 30 s start: Quit now comes at 30 s and not before', async () => {
    const w = watched({ goneMs: 30_000 });
    w.input.end();
    await w.tick();
    assert.deepEqual(w.got.stops, [[0, 'stdin closed: the parent is gone']]);
    assert.deepEqual(w.got.gone, [0]);
    w.advance(29_999);
    assert.deepEqual(w.got.bound, []);
    w.advance(1);
    assert.deepEqual(w.got.bound, [30_000]);
    w.advance(60_000);
    assert.deepEqual(w.got.bound, [30_000], 'once');
  });

  it('the line "stop" and then the end of the input: the 30 s count from the end of the input, nobody is left to press Quit now', async () => {
    const w = watched({ goneMs: 30_000 });
    w.input.write('stop\n');
    await w.tick();
    w.advance(100_000);
    assert.deepEqual(w.got.bound, [], 'an orderly stop with the parent there has no limit');
    w.input.end();
    await w.tick();
    assert.deepEqual(w.got.stops.map(([, reason]) => reason), ['the line "stop" on stdin'], 'a stop is not made twice');
    assert.deepEqual(w.got.gone, [100_000]);
    w.advance(29_999);
    assert.deepEqual(w.got.bound, []);
    w.advance(1);
    assert.deepEqual(w.got.bound, [130_000]);
  });

  it('the worker, which keeps the same bound when only its own pipe ends, has the same number (apps/worker/src/timing.ts)', () => {
    const text = readFileSync(join(import.meta.dirname, '..', 'apps', 'worker', 'src', 'timing.ts'), 'utf8');
    assert.equal(Number(/PARENT_GONE_QUIT_MS = ([\d_]+);/.exec(text)?.[1].replaceAll('_', '')), PARENT_GONE_QUIT_MS);
    assert.equal(PARENT_GONE_QUIT_MS, 30_000);
    assert.ok(PARENT_GONE_QUIT_MS < KILL_AFTER && KILL_AFTER < BOUND && BOUND < 60_000, '30 < 38 < 43 < the 60 s the app\'s next start waits');
  });

  it('an input that fails is the same as one that ends', async () => {
    const w = watched({ goneMs: 30_000 });
    w.input.destroy(new Error('read ECONNRESET'));
    await w.tick();
    assert.deepEqual(w.got.stops.map(([, reason]) => reason), ['stdin failed (read ECONNRESET): the parent is gone']);
    w.advance(30_000);
    assert.deepEqual(w.got.bound, [30_000]);
  });

  it('without goneMs the end of the input is a stop and nothing more: no timer, no bound', async () => {
    const w = watched();
    w.input.end();
    await w.tick();
    assert.equal(w.got.stops.length, 1);
    w.advance(10 * 60_000);
    assert.deepEqual(w.got.bound, []);
  });

  it('the line "stop" alone, a signal or a person quitting has no bound of its own', async () => {
    const w = watched({ goneMs: 30_000 });
    w.input.write('stop\n');
    await w.tick();
    w.advance(10 * 60_000);
    assert.deepEqual(w.got.bound, []);
    assert.deepEqual(w.got.gone, []);
  });

  for (const platform of PLATFORMS) {
    it(`${platform}: once the parent is gone the worker's signs of life no longer move the bounds, and Quit now at 30 s does not either: the stop is over 43 s after the pipe ended`, async () => {
      const w = world({ platform });
      w.supervisor.forward(PARENT_STOP, 143);
      w.advance(10_000);
      w.worker().emit('message', REPORT);
      w.supervisor.parentGone();
      for (let t = 0; t < 30_000; t += 1000) {
        w.advance(1000);
        w.worker().emit('message', REPORT);
      }
      w.supervisor.quitNow();
      await Promise.resolve();
      assert.deepEqual(w.quitAsks, [40_000], 'the worker is told to quit now 30 s after the pipe ended');
      w.worker().emit('message', REPORT);
      w.advance(KILL_AFTER - 30_000 - 1);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), [], '38 s after the pipe ended, not before');
      w.advance(1);
      assert.deepEqual(w.worker().signals.filter((s) => s === 'SIGKILL'), ['SIGKILL']);
      w.advance(STOP_BOUND_MARGIN_MS);
      assert.deepEqual(w.hardExits, [1], '43 s after the pipe ended');
      assert.equal(w.now(), 40_000 + BOUND - 30_000);
    });
  }
});
