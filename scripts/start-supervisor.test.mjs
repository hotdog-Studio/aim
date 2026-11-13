// Tests for the supervisor's logic (`createSupervisor` in scripts/start.mjs) with fake children, a fake
// monotonic clock and a manual timer queue (R501): no process starts and no case waits, so the web
// restart back-off, its ceiling and the stable-time boundary are pinned to the millisecond and the
// order of a stop against a pending restart is exact. The wiring to real processes and signals is
// in scripts/start.test.mjs. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers';
import { createSupervisor, envMs } from './start.mjs';

const BACKOFF = 1000;
const MAX = 30_000;
const STABLE = 60_000;
const KILL_AFTER = 38_000;
const SIGTERM_CODE = 143;
const WORKER = ['worker'];
const WEB = ['web'];

/** A supervisor on a fake clock; `advance(ms)` runs the timers that fall due, in order. */
function world({ platform = 'linux', askWorkerToStop } = {}) {
  let clock = 0;
  const timers = [];
  const children = [];
  const lines = [];
  const exits = [];
  /** When each stop request to the worker was made. */
  const asked = [];

  const spawnChild = (argv, role) => {
    const child = Object.assign(new EventEmitter(), { argv, role, signals: [] });
    child.kill = (signal) => child.signals.push(signal);
    children.push(child);
    return child;
  };
  const setTimer = (fn, ms) => {
    const timer = { at: clock + ms, fn, live: true };
    timers.push(timer);
    return timer;
  };
  const clearTimer = (timer) => {
    if (timer) timer.live = false;
  };
  const supervisor = createSupervisor({
    spawnChild,
    now: () => clock,
    setTimer,
    clearTimer,
    log: (line) => lines.push(line),
    exit: (code) => exits.push(code),
    killAfterMs: KILL_AFTER,
    backoffMs: BACKOFF,
    backoffMaxMs: MAX,
    stableMs: STABLE,
    platform,
    askWorkerToStop:
      askWorkerToStop ??
      (() => {
        asked.push(clock);
        return Promise.resolve();
      }),
  });

  function advance(ms) {
    const end = clock + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= end).toSorted((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      clock = due.at;
      due.fn();
    }
    clock = end;
  }

  const webs = () => children.filter((c) => c.argv === WEB);
  const lastWeb = () => webs().at(-1);
  const delays = () => lines.map((l) => /restarting in (\d+) ms/.exec(l)?.[1]).filter(Boolean).map(Number);
  /** The web dies after living `ms`; returns how long the supervisor then waits to restart it. */
  const webDiesAfter = (ms, code = 37) => {
    advance(ms);
    lastWeb().emit('exit', code, null);
    return delays().at(-1);
  };
  return { supervisor, advance, children, lines, exits, asked, webs, lastWeb, delays, webDiesAfter, worker: () => children[0] };
}

/** A supervisor with the worker and one web running. */
function started(options) {
  const w = world(options);
  w.supervisor.start(WORKER, [WEB]);
  return w;
}

describe('createSupervisor: a web that dies on its own', () => {
  it('starts the worker first, then the web', () => {
    const w = started();
    assert.deepEqual(
      w.children.map((c) => c.argv),
      [WORKER, WEB],
    );
  });

  it('comes back after the first delay while the worker is not touched', () => {
    const w = started();
    w.webDiesAfter(5);
    assert.equal(w.webs().length, 1);
    w.advance(BACKOFF - 1);
    assert.equal(w.webs().length, 1, 'not before the delay');
    w.advance(1);
    assert.equal(w.webs().length, 2);
    assert.deepEqual(w.worker().signals, []);
    assert.deepEqual(w.exits, []);
    assert.ok(w.lines[0].includes('web exited with 37; restarting in 1000 ms'), w.lines[0]);
  });

  it('doubles the delay up to the ceiling and keeps it there', () => {
    const w = started();
    const seen = [];
    for (let i = 0; i < 8; i += 1) {
      seen.push(w.webDiesAfter(0));
      w.advance(seen.at(-1));
    }
    assert.deepEqual(seen, [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
    assert.equal(w.webs().length, 9);
  });

  it('starts the delay over when the web stayed up for exactly the stable time', () => {
    const w = started();
    assert.equal(w.webDiesAfter(0), 1000);
    w.advance(1000);
    assert.equal(w.webDiesAfter(0), 2000);
    w.advance(2000);
    assert.equal(w.webDiesAfter(STABLE), 1000, 'exactly the stable time resets');
    w.advance(1000);
    assert.equal(w.webDiesAfter(0), 2000, 'and the doubling goes on from the first delay');
  });

  it('keeps the delay going when the web stayed up one millisecond short of the stable time', () => {
    const w = started();
    assert.equal(w.webDiesAfter(0), 1000);
    w.advance(1000);
    assert.equal(w.webDiesAfter(STABLE - 1), 2000);
    w.advance(2000);
    assert.equal(w.webDiesAfter(STABLE - 1), 4000);
  });

  it('is restarted whatever way it ended: exit 0, killed by a signal, could not start', () => {
    const w = started();
    w.lastWeb().emit('exit', 0, null);
    w.advance(1000);
    w.lastWeb().emit('exit', null, 'SIGKILL');
    w.advance(2000);
    w.lastWeb().emit('error', new Error('spawn web ENOENT'));
    assert.equal(w.webs().length, 3);
    assert.deepEqual(
      w.lines.map((l) => l.replace('start: web ', '')),
      ['exited with 0; restarting in 1000 ms', 'was killed by SIGKILL; restarting in 2000 ms', 'could not start (spawn web ENOENT); restarting in 4000 ms'],
    );
  });

  it('counts an error followed by an exit of one child as one death', () => {
    const w = started();
    w.lastWeb().emit('error', new Error('boom'));
    w.lastWeb().emit('exit', 1, null);
    w.advance(100_000);
    assert.equal(w.webs().length, 2);
    assert.equal(w.delays().length, 1);
  });
});

describe('createSupervisor: the worker dies on its own', () => {
  it('stops the web, then exits with the worker code once the web is gone', () => {
    const w = started();
    w.worker().emit('exit', 37, null);
    assert.deepEqual(w.lastWeb().signals, ['SIGTERM']);
    assert.deepEqual(w.exits, []);
    w.lastWeb().emit('exit', 0, null);
    assert.deepEqual(w.exits, [37]);
    assert.ok(w.lines[0].includes('worker exited with 37; stopping the rest'), w.lines[0]);
  });

  it('does not restart the web that was stopped with it', () => {
    const w = started();
    w.worker().emit('exit', 1, null);
    w.lastWeb().emit('exit', 143, null);
    w.advance(100_000);
    assert.equal(w.webs().length, 1);
    assert.equal(w.delays().length, 0);
  });

  it('exits with the worker code at once and drops the restart when the web is waiting to restart', () => {
    const w = started();
    w.webDiesAfter(0);
    w.worker().emit('exit', 37, null);
    assert.deepEqual(w.exits, [37]);
    assert.deepEqual(w.lastWeb().signals, [], 'the dead web is not signalled again');
    w.advance(100_000);
    assert.equal(w.webs().length, 1, 'the pending restart never fires');
  });

  it('exits 1 when the worker was killed by a signal', () => {
    const w = started();
    w.webDiesAfter(0);
    w.worker().emit('exit', null, 'SIGKILL');
    assert.deepEqual(w.exits, [1]);
  });

  it('exits 1 when the worker cannot be started', () => {
    const w = started();
    w.worker().emit('error', new Error('spawn worker ENOENT'));
    assert.deepEqual(w.lastWeb().signals, ['SIGTERM']);
    w.lastWeb().emit('exit', 0, null);
    assert.deepEqual(w.exits, [1]);
  });

  it('kills a web that ignores SIGTERM once the kill delay is up, not before', () => {
    const w = started();
    w.worker().emit('exit', 37, null);
    w.advance(KILL_AFTER - 1);
    assert.deepEqual(w.lastWeb().signals, ['SIGTERM']);
    w.advance(1);
    assert.deepEqual(w.lastWeb().signals, ['SIGTERM', 'SIGKILL']);
    w.lastWeb().emit('exit', null, 'SIGKILL');
    assert.deepEqual(w.exits, [37]);
  });
});

describe('createSupervisor: a forwarded signal', () => {
  it('stops both and exits 0 when both stop cleanly', () => {
    const w = started();
    w.supervisor.forward('SIGTERM', SIGTERM_CODE);
    assert.deepEqual(w.worker().signals, ['SIGTERM']);
    assert.deepEqual(w.lastWeb().signals, ['SIGTERM']);
    w.worker().emit('exit', 0, null);
    assert.deepEqual(w.exits, []);
    w.lastWeb().emit('exit', SIGTERM_CODE, null);
    assert.deepEqual(w.exits, [0]);
  });

  it('passes a failed shutdown on', () => {
    const w = started();
    w.supervisor.forward('SIGTERM', SIGTERM_CODE);
    w.worker().emit('exit', 37, null);
    w.lastWeb().emit('exit', 0, null);
    assert.deepEqual(w.exits, [37]);
  });

  it('cancels a pending restart and exits 0 once the worker stops', () => {
    const w = started();
    w.webDiesAfter(0);
    w.supervisor.forward('SIGTERM', SIGTERM_CODE);
    assert.deepEqual(w.worker().signals, ['SIGTERM']);
    w.advance(100_000 - KILL_AFTER);
    assert.equal(w.webs().length, 1, 'the restart timer was cleared');
    w.worker().emit('exit', 0, null);
    assert.deepEqual(w.exits, [0]);
  });

  it('is not undone by an earlier web crash: only the stop decides the code', () => {
    const w = started();
    w.webDiesAfter(0, 1);
    w.advance(1000);
    w.supervisor.forward('SIGTERM', SIGTERM_CODE);
    w.worker().emit('exit', 0, null);
    w.lastWeb().emit('exit', 0, null);
    assert.deepEqual(w.exits, [0]);
  });

  it('does not restart a web that ends during the stop', () => {
    const w = started();
    w.supervisor.forward('SIGINT', 130);
    w.lastWeb().emit('exit', 130, null);
    w.advance(100_000);
    assert.equal(w.webs().length, 1);
    assert.equal(w.delays().length, 0);
  });
});

describe('createSupervisor: the role of each child', () => {
  it('tells spawnChild which one is the worker and which a web', () => {
    const w = started();
    assert.deepEqual(
      w.children.map((c) => c.role),
      ['worker', 'web'],
    );
  });
});

// STATUS_CONTROL_C_EXIT: what a console program that has no handler exits with after Ctrl+C.
const CTRL_C_EXIT = 3_221_225_786;
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('createSupervisor on win32: a stop asks the worker, it never signals it (Task 189)', () => {
  const windows = () => started({ platform: 'win32' });

  it('posts the stop request once for a Ctrl+C, signals nobody, and exits 0 when the worker ends cleanly and the web is ended', () => {
    const w = windows();
    w.supervisor.forward('SIGINT', 130);
    w.supervisor.forward('SIGBREAK', 149);
    assert.equal(w.asked.length, 1, 'once, however many interrupts');
    assert.deepEqual(w.worker().signals, []);
    assert.deepEqual(w.lastWeb().signals, [], 'the web is left to exit on the interrupt itself');
    w.worker().emit('exit', 0, null);
    assert.deepEqual(w.lastWeb().signals, ['SIGTERM'], 'then the web is ended');
    assert.deepEqual(w.exits, []);
    w.lastWeb().emit('exit', 1, null);
    assert.deepEqual(w.exits, [0], 'whatever code the ended web has');
  });

  it('counts the web exiting by itself on the interrupt as clean, whatever its code', () => {
    for (const code of [0, 130, CTRL_C_EXIT, null]) {
      const w = windows();
      w.supervisor.forward('SIGINT', 130);
      w.lastWeb().emit('exit', code, code === null ? 'SIGINT' : null);
      assert.deepEqual(w.exits, [], String(code));
      w.worker().emit('exit', 0, null);
      assert.deepEqual(w.exits, [0], String(code));
      assert.deepEqual(w.lastWeb().signals, [], 'a web that is gone is not signalled');
    }
  });

  it('does not restart the web during a stop, whether it ends before or after the worker', () => {
    const w = windows();
    w.supervisor.forward('SIGINT', 130);
    w.lastWeb().emit('exit', 0, null);
    w.advance(100_000 - KILL_AFTER);
    assert.equal(w.webs().length, 1);
    assert.equal(w.delays().length, 0);
  });

  it('a web that leaves on a stop before the worker\'s own end is seen waits out its delay, and the worker ending cancels it: one web start, exit 0', () => {
    const w = windows();
    // The real processes may be reported in either order: the web exits itself within a poll of the worker's stop marker.
    w.lastWeb().emit('exit', 143, null);
    assert.deepEqual(w.delays(), [BACKOFF]);
    w.worker().emit('exit', 0, null);
    assert.deepEqual(w.exits, [0]);
    w.advance(100_000);
    assert.equal(w.webs().length, 1);
  });

  it('cancels a pending web restart when the stop comes', () => {
    const w = windows();
    w.webDiesAfter(0);
    w.supervisor.forward('SIGINT', 130);
    w.advance(100_000 - KILL_AFTER);
    assert.equal(w.webs().length, 1, 'the restart timer was cleared');
    w.worker().emit('exit', 0, null);
    assert.deepEqual(w.exits, [0]);
  });

  it('passes a failed shutdown on', () => {
    const w = windows();
    w.supervisor.forward('SIGINT', 130);
    w.worker().emit('exit', 37, null);
    w.lastWeb().emit('exit', 1, null);
    assert.deepEqual(w.exits, [37]);
  });

  it('ends both once the kill delay is up and the worker is still there, and exits non-zero', () => {
    const w = windows();
    w.supervisor.forward('SIGINT', 130);
    w.advance(KILL_AFTER - 1);
    assert.deepEqual(w.worker().signals, []);
    w.advance(1);
    assert.deepEqual(w.worker().signals, ['SIGKILL']);
    assert.deepEqual(w.lastWeb().signals, ['SIGKILL']);
    w.worker().emit('exit', 1, null);
    w.lastWeb().emit('exit', 1, null);
    assert.deepEqual(w.exits, [1]);
  });

  it('takes the worker ending by itself with exit 0 (the stop command asked it) as a stop: the web is ended and the exit is 0', () => {
    const w = windows();
    w.worker().emit('exit', 0, null);
    assert.deepEqual(w.lastWeb().signals, ['SIGTERM']);
    w.lastWeb().emit('exit', 1, null);
    assert.deepEqual(w.exits, [0]);
    assert.equal(w.asked.length, 0, 'it was not the supervisor that asked');
    assert.ok(w.lines[0].includes('worker exited with 0; stopping the rest'), w.lines[0]);
  });

  it('takes the worker ending by itself with another code as a crash: the web is ended and the exit is that code', () => {
    const w = windows();
    w.worker().emit('exit', 37, null);
    assert.deepEqual(w.lastWeb().signals, ['SIGTERM']);
    w.lastWeb().emit('exit', 1, null);
    assert.deepEqual(w.exits, [37]);
  });

  it('exits 1 for a worker killed from outside or one that could not start', () => {
    const killed = windows();
    killed.worker().emit('exit', null, 'SIGKILL');
    killed.lastWeb().emit('exit', 1, null);
    assert.deepEqual(killed.exits, [1]);
    const never = windows();
    never.worker().emit('error', new Error('spawn worker ENOENT'));
    never.lastWeb().emit('exit', 1, null);
    assert.deepEqual(never.exits, [1]);
  });

  it('logs a request that failed and goes on waiting for the worker', async () => {
    const w = started({ platform: 'win32', askWorkerToStop: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:8001')) });
    w.supervisor.forward('SIGINT', 130);
    await flush();
    assert.ok(w.lines.some((l) => l.includes('could not ask the worker to stop (connect ECONNREFUSED 127.0.0.1:8001); waiting for it')), w.lines.join('\n'));
    assert.deepEqual(w.worker().signals, []);
    w.worker().emit('exit', 0, null);
    w.lastWeb().emit('exit', 1, null);
    assert.deepEqual(w.exits, [0]);
  });

  it('does not end a web that has already ended when the worker ends', () => {
    const w = windows();
    w.supervisor.forward('SIGINT', 130);
    w.lastWeb().emit('exit', 0, null);
    w.worker().emit('exit', 0, null);
    assert.deepEqual(w.exits, [0]);
    assert.deepEqual(w.lastWeb().signals, []);
  });
});

describe('createSupervisor off win32 keeps signals (Task 189)', () => {
  for (const platform of ['linux', 'darwin']) {
    it(`${platform}: a forwarded signal reaches both children and never asks the route`, () => {
      const w = started({ platform });
      w.supervisor.forward('SIGINT', 130);
      assert.deepEqual(w.worker().signals, ['SIGINT']);
      assert.deepEqual(w.lastWeb().signals, ['SIGINT']);
      assert.equal(w.asked.length, 0);
      w.worker().emit('exit', 0, null);
      w.lastWeb().emit('exit', 130, null);
      assert.deepEqual(w.exits, [0]);
    });

    it(`${platform}: a worker that ends with 0 on its own is not a stop: its web is stopped and the exit is not 0`, () => {
      const w = started({ platform });
      w.worker().emit('exit', 0, null);
      assert.deepEqual(w.lastWeb().signals, ['SIGTERM']);
      w.lastWeb().emit('exit', 0, null);
      assert.deepEqual(w.exits, [1]);
    });
  }
});

describe('envMs', () => {
  it('takes a positive whole number of milliseconds', () => {
    assert.equal(envMs({ X: '250' }, 'X', 7), 250);
  });

  it('falls back on a missing, zero, negative, fractional or non-numeric value', () => {
    for (const value of [undefined, '', '0', '-5', '1.5', 'abc', 'Infinity']) {
      assert.equal(envMs({ X: value }, 'X', 7), 7, String(value));
    }
  });

  it('clamps to the longest delay a timer takes, so a huge value is not a 1 ms loop', () => {
    assert.equal(envMs({ X: '3000000000' }, 'X', 7), 2_147_483_647);
    assert.equal(envMs({ X: '2147483647' }, 'X', 7), 2_147_483_647);
  });

  it('warns once, naming the variable, for a set value it cannot use, and stays silent for a missing or empty one', () => {
    const warned = [];
    const warn = (line) => warned.push(line);
    assert.equal(envMs({}, 'X', 7, warn), 7);
    assert.equal(envMs({ X: '' }, 'X', 7, warn), 7);
    assert.deepEqual(warned, []);
    for (const value of ['-1', '0', '1.5', 'abc']) assert.equal(envMs({ X: value }, 'X', 7, warn), 7);
    assert.equal(warned.length, 4);
    assert.ok(warned[0].includes('X=-1') && warned[0].includes('using 7'), warned[0]);
    assert.equal(envMs({ X: '3000000000' }, 'X', 7, warn), 2_147_483_647);
    assert.ok(warned[4].includes('X=3000000000') && warned[4].includes('using 2147483647'), warned[4]);
    assert.equal(envMs({ X: '500' }, 'X', 7, warn), 500);
    assert.equal(warned.length, 5, 'a good value does not warn');
  });
});
