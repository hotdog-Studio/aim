// The supervisor's side of the door (Task 228a, design 6.7, D108), on fake children and a fake clock, on both platforms' code paths: the two lines of the parent
// (`lan on`, `lan off`) and how they are read, the refusals, the door as a child (started once, ended by its handle, started again with the web's back-off, ended FIRST in a
// stop), the status lines the supervisor tells its parent, the web that ends AIM under the parent link (and still comes back without it), and the rules read from the
// web's own source. The real supervisor over real processes is in scripts/start-door-real.test.mjs. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  DOOR_END_BOUND_MS,
  DOOR_PORT_ENV,
  PARENT_LINE_MAX_BYTES,
  PARENT_STOP,
  STATUS_PREFIX,
  STOP_BOUND_MARGIN_MS,
  WEB_ENDED_EXIT,
  childEnv,
  childSpawnOptions,
  childStdio,
  createLineSplitter,
  createOutput,
  createSupervisor,
  doorCommand,
  doorCommandOf,
  doorRefusalOf,
  loginOffOf,
  parseDoorReport,
  statusLine,
  watchParentLines,
  webHostnameOf,
  webPortOf,
} from './start.mjs';

const DOOR = ['door-command'];
const HELD = { address: '192.168.0.3', family: 4, interface: 'Ethernet' };
const FAILED = { address: 'fd7a:115c:a1e0::1', family: 6, interface: 'Tailscale', code: 'EADDRINUSE' };
const report = (held = [HELD], failed = [], port = 8000) => `${JSON.stringify({ held, failed, port })}\n`;

/** A supervisor under the parent link (or not) on fake children and a fake clock. `refusal` is what `doorRefusal` says now. */
function world({ platform = 'linux', link = true, refusal, withDoor = true, stopBoundMs, onStatus = () => undefined } = {}) {
  let clock = 0;
  const timers = [];
  const children = [];
  const lines = [];
  const stopLines = [];
  const statuses = [];
  const exits = [];
  const hardExits = [];
  const asked = [];
  const state = { refusal, argv: DOOR };
  const supervisor = createSupervisor({
    spawnChild: (argv, role) => {
      const child = Object.assign(new EventEmitter(), { argv, role, signals: [], stdout: new PassThrough() });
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
    killAfterMs: 38_000,
    backoffMs: 1000,
    backoffMaxMs: 30_000,
    stableMs: 60_000,
    platform,
    askWorkerToStop: () => {
      asked.push(clock);
      return Promise.resolve();
    },
    stopLog: (line) => stopLines.push(line),
    link,
    ...(withDoor
      ? {
          doorArgvOf: () => state.argv,
          doorRefusal: () => state.refusal,
          status: (object) => {
            onStatus(object);
            statuses.push(object);
          },
        }
      : {}),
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
  const doors = () => children.filter((c) => c.role === 'door');
  return { supervisor, state, children, lines, stopLines, statuses, exits, hardExits, asked, advance, doors, worker: () => children[0], web: () => children[1], now: () => clock };
}

const PLATFORMS = ['linux', 'win32'];

describe('lan on', () => {
  for (const platform of PLATFORMS) {
    it(`${platform}: starts the door as a child with its own command, once; a second lan on does nothing at all`, () => {
      const w = world({ platform });
      w.supervisor.lan(true);
      assert.equal(w.doors().length, 1);
      assert.deepEqual(w.doors()[0].argv, DOOR);
      assert.deepEqual(w.statuses, [], 'nothing is said until the door reports');
      w.supervisor.lan(true);
      w.supervisor.lan(true);
      assert.equal(w.doors().length, 1, 'a restart would reopen every address to a race');
      assert.deepEqual(w.doors()[0].signals, []);
      assert.deepEqual(w.statuses, []);
    });

    it(`${platform}: is refused with the reason when the login is off or the web is not on 127.0.0.1, and nothing starts; when the reason is gone it starts`, () => {
      const w = world({ platform, refusal: 'login-off' });
      w.supervisor.lan(true);
      w.state.refusal = 'not-loopback';
      w.supervisor.lan(true);
      w.state.refusal = 'bad-port';
      w.supervisor.lan(true);
      assert.deepEqual(w.statuses, [
        { type: 'door', state: 'refused', reason: 'login-off' },
        { type: 'door', state: 'refused', reason: 'not-loopback' },
        { type: 'door', state: 'refused', reason: 'bad-port' },
      ]);
      assert.equal(w.doors().length, 0);
      w.state.refusal = undefined;
      w.supervisor.lan(true);
      assert.equal(w.doors().length, 1);
    });
  }

  it('is refused ("unavailable") by a supervisor that was given no door, and by one whose door command is not usable', () => {
    const w = world({ withDoor: false });
    assert.doesNotThrow(() => w.supervisor.lan(true));
    assert.equal(w.doors().length, 0);
    const bad = world();
    bad.state.argv = undefined;
    bad.supervisor.lan(true);
    bad.supervisor.lan(true);
    assert.deepEqual(bad.statuses, [
      { type: 'door', state: 'refused', reason: 'unavailable' },
      { type: 'door', state: 'refused', reason: 'unavailable' },
    ]);
    assert.equal(bad.doors().length, 0, 'and nothing loops');
    bad.advance(60_000);
    assert.equal(bad.doors().length, 0);
  });
});

describe('what the door reports', () => {
  it('is passed on as an on line with the same members, once for each report, in the order the keys are given', () => {
    const w = world();
    w.supervisor.lan(true);
    w.doors()[0].stdout.write(report([HELD], [FAILED], 8000));
    w.doors()[0].stdout.write(report([], [], 8000));
    assert.deepEqual(w.statuses, [
      { type: 'door', state: 'on', port: 8000, held: [HELD], failed: [FAILED] },
      { type: 'door', state: 'on', port: 8000, held: [], failed: [] },
    ]);
    assert.deepEqual(Object.keys(w.statuses[0]), ['type', 'state', 'port', 'held', 'failed']);
  });

  it('is read wherever its chunks split it, and only whole lines count', () => {
    const w = world();
    w.supervisor.lan(true);
    const text = report([HELD], [], 8000);
    w.doors()[0].stdout.write(text.slice(0, 20));
    assert.deepEqual(w.statuses, []);
    w.doors()[0].stdout.write(text.slice(20, 50));
    w.doors()[0].stdout.write(text.slice(50));
    assert.equal(w.statuses.length, 1);
  });

  it('passes on only the fields it knows: what the door adds to a member or to the report never reaches the parent', () => {
    const w = world();
    w.supervisor.lan(true);
    w.doors()[0].stdout.write(`${JSON.stringify({ held: [{ ...HELD, secret: 'x' }], failed: [], port: 8000, extra: 1 })}\n`);
    assert.deepEqual(w.statuses, [{ type: 'door', state: 'on', port: 8000, held: [HELD], failed: [] }]);
  });

  it('ignores a line that is not a report, and says so once; a report that follows is still passed on', () => {
    const w = world();
    w.supervisor.lan(true);
    for (const text of ['hello\n', '{"held":1}\n', '[]\n', 'null\n', `${JSON.stringify({ held: [{ address: 1 }], failed: [], port: 1 })}\n`, `${JSON.stringify({ held: [], failed: [{ ...HELD }], port: 1 })}\n`, `${JSON.stringify({ held: [], failed: [], port: '8000' })}\n`]) {
      w.doors()[0].stdout.write(text);
    }
    assert.deepEqual(w.statuses, []);
    assert.equal(w.lines.filter((l) => l.includes('not a report')).length, 1);
    w.doors()[0].stdout.write(report());
    assert.equal(w.statuses.length, 1);
  });

  it('drops a line over 64 KiB without buffering it, and reads the next', () => {
    const w = world();
    w.supervisor.lan(true);
    w.doors()[0].stdout.write('x'.repeat(100_000));
    w.doors()[0].stdout.write(`\n${report()}`);
    assert.equal(w.statuses.length, 1);
  });

  it('parseDoorReport: members are rebuilt, and anything else is undefined', () => {
    assert.deepEqual(parseDoorReport(JSON.stringify({ held: [HELD], failed: [FAILED], port: 80 })), { port: 80, held: [HELD], failed: [FAILED] });
    for (const text of ['', 'x', '{}', '{"held":[],"failed":[]}', '{"held":[],"failed":[],"port":1.5}', '{"held":[null],"failed":[],"port":1}', '{"held":[{"address":"a","family":5,"interface":"x"}],"failed":[],"port":1}']) {
      assert.equal(parseDoorReport(text), undefined, text);
    }
  });

  it('a door that has been replaced says nothing more', () => {
    const w = world();
    w.supervisor.lan(true);
    const first = w.doors()[0];
    w.supervisor.lan(false);
    first.stdout.write(report());
    assert.deepEqual(w.statuses, [{ type: 'door', state: 'off' }]);
  });
});

describe('lan off', () => {
  for (const platform of PLATFORMS) {
    it(`${platform}: ends the door by its handle, says off, and does not start it again when it has gone`, () => {
      const w = world({ platform });
      w.supervisor.lan(true);
      const door = w.doors()[0];
      w.supervisor.lan(false);
      assert.deepEqual(door.signals, ['SIGKILL']);
      assert.deepEqual(w.statuses, [{ type: 'door', state: 'off' }]);
      door.emit('exit', 0, null);
      w.advance(60_000);
      assert.equal(w.doors().length, 1);
      assert.deepEqual(w.statuses, [{ type: 'door', state: 'off' }], 'no down line for a door that was ended on purpose');
    });

    it(`${platform}: is the same when it is off already: off is said, nothing is ended`, () => {
      const w = world({ platform });
      w.supervisor.lan(false);
      w.supervisor.lan(false);
      assert.deepEqual(w.statuses, [{ type: 'door', state: 'off' }, { type: 'door', state: 'off' }]);
      assert.equal(w.doors().length, 0);
    });
  }

  it('ends the door by force at once: it has nothing to finish, and one that lingers forwards to whoever holds the port', () => {
    const w = world();
    w.supervisor.lan(true);
    const door = w.doors()[0];
    w.supervisor.lan(false);
    assert.deepEqual(door.signals, ['SIGKILL']);
    w.advance(DOOR_END_BOUND_MS * 2);
    assert.deepEqual(door.signals, ['SIGKILL'], 'and sends nothing more');
  });

  it('a lan on that comes while the old door is still ending waits for it: two doors never hold the addresses at once', () => {
    const w = world();
    w.supervisor.lan(true);
    const first = w.doors()[0];
    w.supervisor.lan(false);
    w.supervisor.lan(true);
    assert.equal(w.doors().length, 1, 'not yet');
    first.emit('exit', 0, null);
    assert.equal(w.doors().length, 2);
    assert.deepEqual(w.doors()[1].signals, []);
  });

  it('cancels a restart that is waiting', () => {
    const w = world();
    w.supervisor.lan(true);
    w.doors()[0].emit('exit', 1, null);
    assert.deepEqual(w.statuses.at(-1), { type: 'door', state: 'down' });
    w.supervisor.lan(false);
    w.advance(60_000);
    assert.equal(w.doors().length, 1, 'the door is not started after lan off');
    assert.deepEqual(w.statuses.at(-1), { type: 'door', state: 'off' });
  });
});

describe('one off for each ending of the door', () => {
  it('a door ended by lan off that is still ending when a stop begins is not said off twice', () => {
    const w = world();
    w.supervisor.lan(true);
    const door = w.doors()[0];
    w.supervisor.lan(false);
    w.supervisor.forward(PARENT_STOP, 143);
    door.emit('exit', 0, null);
    assert.deepEqual(w.statuses.filter((s) => s.state === 'off'), [{ type: 'door', state: 'off' }]);
  });

  it('a door ended by a stop is said off once, when it has gone', () => {
    const w = world();
    w.supervisor.lan(true);
    w.supervisor.forward(PARENT_STOP, 143);
    assert.deepEqual(w.statuses, []);
    w.doors()[0].emit('exit', 0, null);
    assert.deepEqual(w.statuses, [{ type: 'door', state: 'off' }]);
  });
});

describe('a door that dies', () => {
  for (const platform of PLATFORMS) {
    it(`${platform}: says down, and is started again with the web's back-off: 1 s, doubling to 30 s`, () => {
      const w = world({ platform });
      w.supervisor.lan(true);
      const delays = [];
      for (let n = 0; n < 8; n += 1) {
        w.doors().at(-1).emit('exit', 1, null);
        delays.push(Number(/starting it again in (\d+) ms/.exec(w.lines.at(-1))[1]));
        const before = w.doors().length;
        w.advance(delays.at(-1) - 1);
        assert.equal(w.doors().length, before, 'not before the delay');
        w.advance(1);
        assert.equal(w.doors().length, before + 1);
      }
      assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
      assert.equal(w.statuses.filter((s) => s.state === 'down').length, 8);
    });
  }

  it('starts the back-off over after the door stayed up for a minute', () => {
    const w = world();
    w.supervisor.lan(true);
    w.doors()[0].emit('exit', 1, null);
    w.advance(1000);
    w.doors()[1].emit('exit', 1, null);
    w.advance(2000);
    w.advance(60_000);
    w.doors()[2].emit('exit', 1, null);
    assert.match(w.lines.at(-1), /starting it again in 1000 ms/);
  });

  it('a door that cannot be started is a death too', () => {
    const w = world();
    w.supervisor.lan(true);
    w.doors()[0].emit('error', new Error('spawn failed'));
    assert.match(w.lines.at(-1), /could not start \(spawn failed\); starting it again in 1000 ms/);
    assert.equal(w.exits.length, 0);
  });

  it('does not touch the worker or the web', () => {
    const w = world();
    w.supervisor.lan(true);
    w.doors()[0].emit('exit', 1, null);
    w.advance(5000);
    assert.deepEqual(w.worker().signals, []);
    assert.deepEqual(w.web().signals, []);
    assert.deepEqual(w.exits, []);
  });
});

describe('a stop ends the door first', () => {
  for (const platform of PLATFORMS) {
    it(`${platform}: the door is ended and the worker is asked only once it has gone`, async () => {
      const w = world({ platform });
      w.supervisor.lan(true);
      const door = w.doors()[0];
      w.supervisor.forward(PARENT_STOP, 143);
      assert.deepEqual(door.signals, ['SIGKILL']);
      assert.deepEqual(w.worker().signals, [], 'the worker is not signalled before the door is gone');
      assert.deepEqual(w.web().signals, []);
      assert.deepEqual(w.asked, [], 'and is not asked to stop');
      door.emit('exit', 0, null);
      await Promise.resolve();
      if (platform === 'win32') assert.equal(w.asked.length, 1, 'win32: the worker is asked through its route');
      else assert.deepEqual([w.worker().signals, w.web().signals], [['SIGTERM'], ['SIGTERM']]);
      assert.deepEqual(w.statuses.at(-1), { type: 'door', state: 'off' });
      assert.ok(w.stopLines.indexOf('start: stop: ending the door first') < w.stopLines.findIndex((l) => l.startsWith('start: stop: the door')));
    });

    it(`${platform}: a door that does not go is ended by force and the stop goes on after the bound`, async () => {
      const w = world({ platform });
      w.supervisor.lan(true);
      const door = w.doors()[0];
      w.supervisor.forward(PARENT_STOP, 143);
      w.advance(DOOR_END_BOUND_MS - 1);
      assert.deepEqual(w.worker().signals, []);
      w.advance(1);
      await Promise.resolve();
      assert.deepEqual(door.signals, ['SIGKILL'], 'by force at once, nothing sent before it');
      if (platform === 'win32') assert.equal(w.asked.length, 1);
      else assert.deepEqual(w.worker().signals, ['SIGTERM']);
    });

    it(`${platform}: a stop that comes while the door is starting (it has not reported) ends it first the same way`, () => {
      const w = world({ platform });
      w.supervisor.lan(true);
      w.supervisor.forward(PARENT_STOP, 143);
      assert.deepEqual(w.doors()[0].signals, ['SIGKILL']);
      assert.deepEqual(w.worker().signals, []);
    });

    it(`${platform}: the whole stop ends in order and with the usual code: door, then worker and web`, async () => {
      const w = world({ platform });
      w.supervisor.lan(true);
      w.supervisor.forward(PARENT_STOP, 143);
      w.doors()[0].emit('exit', 0, null);
      await Promise.resolve();
      w.worker().emit('exit', 0, null);
      w.web().emit('exit', 143, null);
      assert.deepEqual(w.exits, [0]);
    });
  }

  it('lines of the parent are ignored during a stop: no door is started, nothing is said', () => {
    const w = world();
    w.supervisor.forward(PARENT_STOP, 143);
    w.supervisor.lan(true);
    w.supervisor.lan(false);
    assert.equal(w.doors().length, 0);
    assert.deepEqual(w.statuses, []);
  });

  it('no restart of the door during a stop, and a door that was waiting for its restart is not started', () => {
    const w = world();
    w.supervisor.lan(true);
    w.doors()[0].emit('exit', 1, null);
    w.supervisor.forward(PARENT_STOP, 143);
    w.advance(60_000);
    assert.equal(w.doors().length, 1);
  });

  it('a second signal while the stop waits for the door does not start it twice', () => {
    const w = world();
    w.supervisor.lan(true);
    w.supervisor.forward(PARENT_STOP, 143);
    w.supervisor.forward('SIGINT', 130);
    assert.deepEqual(w.doors()[0].signals, ['SIGKILL']);
    assert.deepEqual(w.worker().signals, []);
  });

  it('with no door a stop is what it always was: both children signalled at once', () => {
    const w = world();
    w.supervisor.forward(PARENT_STOP, 143);
    assert.deepEqual([w.worker().signals, w.web().signals], [['SIGTERM'], ['SIGTERM']]);
    assert.deepEqual(w.statuses, []);
  });

  it('the worker dying ends the door first too, and then the web', () => {
    const w = world();
    w.supervisor.lan(true);
    w.worker().emit('exit', 1, null);
    assert.deepEqual(w.doors()[0].signals, ['SIGKILL']);
    assert.deepEqual(w.web().signals, []);
    w.doors()[0].emit('exit', 0, null);
    assert.deepEqual(w.web().signals, ['SIGTERM']);
    w.web().emit('exit', 143, null);
    assert.deepEqual(w.exits, [1]);
  });
});

describe('the web that ends under the parent link: the shell is told first', () => {
  for (const platform of PLATFORMS) {
    it(`${platform}: the first act is the line that says the web ended, before the door is ended and before the worker is asked or signalled`, () => {
      const seen = [];
      const w = world({ platform, onStatus: (object) => seen.push({ ...object, doorSignals: w.doors().flatMap((d) => d.signals), workerSignals: [...w.worker().signals], asked: w.asked.length, exits: w.exits.length }) });
      w.supervisor.lan(true);
      seen.length = 0;
      w.web().emit('exit', 1, null);
      assert.equal(seen[0].type, 'web');
      assert.equal(seen[0].state, 'ended');
      assert.deepEqual([seen[0].doorSignals, seen[0].workerSignals, seen[0].asked, seen[0].exits], [[], [], 0, 0], 'nothing of the stop had begun');
      assert.deepEqual(w.doors()[0].signals, ['SIGKILL'], 'and then the door is ended, by force');
      assert.deepEqual(w.statuses.filter((s) => s.type === 'web'), [{ type: 'web', state: 'ended' }], 'said once');
    });

    it(`${platform}: with no door the line is still the first act`, () => {
      const seen = [];
      const w = world({ platform, onStatus: (object) => seen.push({ ...object, workerSignals: [...w.worker().signals], asked: w.asked.length }) });
      w.web().emit('exit', 1, null);
      assert.deepEqual(seen, [{ type: 'web', state: 'ended', workerSignals: [], asked: 0 }]);
    });
  }

  it('WITHOUT the link nothing is said about the web, and it is started again', () => {
    const w = world({ link: false });
    w.web().emit('exit', 1, null);
    assert.deepEqual(w.statuses, []);
  });

  it('a web that ends while a stop already waits for the door is part of that stop: no line, and the exit code stays the stop\'s', () => {
    const w = world();
    w.supervisor.lan(true);
    w.supervisor.forward(PARENT_STOP, 143);
    w.web().emit('exit', 143, null);
    assert.deepEqual(w.statuses.filter((s) => s.type === 'web'), []);
    w.doors()[0].emit('exit', 0, null);
    w.worker().emit('exit', 0, null);
    assert.deepEqual(w.exits, [0]);
  });
});

describe('a stop the parent did not ask for says so first: {"type":"stopping"}', () => {
  /** A world that records, at the moment of each status line, what had been done to the children and whether the worker had been asked. */
  function recording({ platform, link = true, door = false } = {}) {
    const seen = [];
    const w = world({
      platform,
      link,
      onStatus: (object) => seen.push({ ...object, signals: w.children.flatMap((c) => c.signals), asked: w.asked.length, exits: w.exits.length }),
    });
    if (door) w.supervisor.lan(true);
    seen.length = 0;
    return { w, seen };
  }
  const stoppingLines = (w) => w.statuses.filter((s) => s.type === 'stopping');

  for (const platform of PLATFORMS) {
    for (const signal of ['SIGTERM', 'SIGINT']) {
      it(`${platform}: a forwarded ${signal} writes the line as its first act, once, before any child is signalled and before the worker is asked`, () => {
        const { w, seen } = recording({ platform });
        w.supervisor.forward(signal, signal === 'SIGTERM' ? 143 : 130);
        assert.deepEqual(seen, [{ type: 'stopping', signals: [], asked: 0, exits: 0 }]);
        w.supervisor.forward(signal, 130);
        assert.equal(stoppingLines(w).length, 1, 'a second signal says nothing more');
      });
    }

    it(`${platform}: with the door on, the line comes before the door is ended too`, () => {
      const { w, seen } = recording({ platform, door: true });
      w.supervisor.forward('SIGTERM', 143);
      assert.deepEqual(seen, [{ type: 'stopping', signals: [], asked: 0, exits: 0 }]);
      assert.deepEqual(w.doors()[0].signals, ['SIGKILL']);
    });

    it(`${platform}: the worker ending by itself writes it, before the web is signalled`, () => {
      const { w, seen } = recording({ platform });
      w.worker().emit('exit', 1, null);
      assert.deepEqual(seen, [{ type: 'stopping', signals: [], asked: 0, exits: 0 }]);
      assert.deepEqual(w.web().signals, ['SIGTERM'], 'and then the web is told');
    });

    it(`${platform}: the worker ending by itself with the door on: the line, then the door, then the web`, () => {
      const { w, seen } = recording({ platform, door: true });
      w.worker().emit('exit', 1, null);
      assert.deepEqual(seen, [{ type: 'stopping', signals: [], asked: 0, exits: 0 }]);
    });

    it(`${platform}: the parent's own stop (the line "stop", or the end of its pipe: the same signal) writes nothing, and no later signal does either`, async () => {
      const { w } = recording({ platform });
      w.supervisor.forward(PARENT_STOP, 143);
      w.supervisor.forward('SIGTERM', 143);
      await Promise.resolve();
      assert.deepEqual(w.statuses, []);
    });

    it(`${platform}: a signal first and then the parent's stop: the line once`, () => {
      const { w } = recording({ platform });
      w.supervisor.forward('SIGTERM', 143);
      w.supervisor.forward(PARENT_STOP, 143);
      assert.equal(stoppingLines(w).length, 1);
    });

    it(`${platform}: the web ending has its own line and does not also write "stopping"; a signal after it adds nothing`, () => {
      const { w } = recording({ platform });
      w.web().emit('exit', 1, null);
      w.supervisor.forward('SIGTERM', 143);
      w.worker().emit('exit', 0, null);
      assert.deepEqual(w.statuses, [{ type: 'web', state: 'ended' }]);
    });

    it(`${platform}: WITHOUT the link nothing is written, whatever stops it`, () => {
      const a = world({ platform, link: false });
      a.supervisor.forward('SIGTERM', 143);
      assert.deepEqual(a.statuses, []);
      const b = world({ platform, link: false });
      b.worker().emit('exit', 1, null);
      assert.deepEqual(b.statuses, []);
    });
  }
});

describe('exit code 70 means only that the web ended', () => {
  it('and only under the parent link: without it a child\'s own 70 is passed on as it always was', () => {
    const w = world({ link: false });
    w.worker().emit('exit', WEB_ENDED_EXIT, null);
    w.web().emit('exit', 143, null);
    assert.deepEqual(w.exits, [WEB_ENDED_EXIT]);
  });

  for (const platform of PLATFORMS) {
    it(`${platform}: a child that exits with 70 by itself is passed on as 1`, () => {
      const w = world({ platform });
      w.worker().emit('exit', WEB_ENDED_EXIT, null);
      w.web().emit('exit', 143, null);
      assert.deepEqual(w.exits, [1]);
    });
  }

  it('a web that exits with 70 after the supervisor began a stop does not make the stop a web-ended one', () => {
    const w = world({ platform: 'linux' });
    w.supervisor.forward(PARENT_STOP, 143);
    w.worker().emit('exit', 0, null);
    w.web().emit('exit', WEB_ENDED_EXIT, null);
    assert.deepEqual(w.exits, [1]);
  });
});

describe('a run without the parent link is what it was (win32)', () => {
  it('a Ctrl+C after the worker ended by itself is nothing: the worker is not asked through its route', () => {
    const w = world({ platform: 'win32', link: false, withDoor: false });
    w.worker().emit('exit', 1, null);
    w.supervisor.forward('SIGINT', 130);
    assert.deepEqual(w.asked, []);
    assert.deepEqual(w.lines.filter((l) => l.includes('could not ask the worker')), []);
  });
});

describe('a web that ends, under the parent link and without it', () => {
  for (const platform of PLATFORMS) {
    it(`${platform}: under the link it ends AIM: everything is stopped in order and the exit code is WEB_ENDED_EXIT, and the web is not started again`, async () => {
      const w = world({ platform });
      w.web().emit('exit', 1, null);
      await Promise.resolve();
      assert.match(w.lines.at(-1), /under the parent link a web that ends ends AIM/);
      if (platform === 'win32') assert.equal(w.asked.length, 1, 'the worker is asked to stop through its route');
      else assert.deepEqual(w.worker().signals, ['SIGTERM']);
      w.advance(60_000);
      assert.equal(w.children.filter((c) => c.role === 'web').length, 1);
      w.worker().emit('exit', 0, null);
      assert.deepEqual(w.exits, [WEB_ENDED_EXIT]);
    });

    it(`${platform}: under the link with the door on, the door ends first and the exit code is still WEB_ENDED_EXIT`, async () => {
      const w = world({ platform });
      w.supervisor.lan(true);
      w.web().emit('exit', 1, null);
      assert.deepEqual(w.doors()[0].signals, ['SIGKILL']);
      assert.deepEqual(w.worker().signals, []);
      w.doors()[0].emit('exit', 0, null);
      await Promise.resolve();
      w.worker().emit('exit', 0, null);
      assert.deepEqual(w.exits, [WEB_ENDED_EXIT]);
    });

    it(`${platform}: a worker that fails while the stop of a dead web runs does not change the code`, () => {
      const w = world({ platform });
      w.web().emit('exit', 1, null);
      w.worker().emit('exit', 3, null);
      assert.deepEqual(w.exits, [WEB_ENDED_EXIT]);
    });

    it(`${platform}: WITHOUT the link the web is started again with the back-off, as it always was`, () => {
      const w = world({ platform, link: false });
      w.web().emit('exit', 1, null);
      assert.match(w.lines.at(-1), /restarting in 1000 ms/);
      assert.deepEqual(w.worker().signals, []);
      w.advance(1000);
      assert.equal(w.children.filter((c) => c.role === 'web').length, 2);
      assert.deepEqual(w.exits, []);
    });
  }

  it('WEB_ENDED_EXIT is a code no other path of the supervisor uses', () => {
    assert.equal(WEB_ENDED_EXIT, 70);
    const source = readFileSync(join(import.meta.dirname, 'start.mjs'), 'utf8');
    const exits = [...source.matchAll(/\bexit\((\d+)\)/g)].map((m) => Number(m[1]));
    assert.ok(!exits.includes(WEB_ENDED_EXIT));
  });
});

describe('the lines of the parent', () => {
  /** `watchParentLines` on a stream; collects what it calls. */
  function lines({ maxBytes } = {}) {
    const input = new PassThrough();
    const got = { stops: [], lines: [], dropped: 0 };
    watchParentLines(input, { onStop: (reason) => got.stops.push(reason), onLine: (text) => got.lines.push(text), onDropped: () => (got.dropped += 1), ...(maxBytes === undefined ? {} : { maxBytes }) });
    return { input, got };
  }

  it('hands over `lan on` and `lan off` trimmed, wherever the chunks split them, and every other line the same way', () => {
    const { input, got } = lines();
    input.write('lan o');
    input.write('n\r\n  lan off  \nwhat is this\n\n   \n');
    assert.deepEqual(got.lines, ['lan on', 'lan off', 'what is this']);
    assert.deepEqual(got.stops, []);
  });

  it('a line of 256 bytes is read, one of 257 is dropped whole and never acts, whatever it says', () => {
    const { input, got } = lines();
    assert.equal(PARENT_LINE_MAX_BYTES, 256);
    input.write(`${'a'.repeat(256)}\n`);
    input.write(`stop${' '.repeat(253)}\n`);
    input.write(`lan on${' '.repeat(251)}\n`);
    assert.deepEqual(got.stops, [], 'a "stop" padded past 256 bytes is no stop');
    assert.deepEqual(got.lines, ['a'.repeat(256)]);
    assert.equal(got.dropped, 2);
    input.write('lan off\n');
    assert.deepEqual(got.lines.at(-1), 'lan off', 'the next line is read');
  });

  it('counts the bytes, not the characters: 129 two-byte letters are over', () => {
    const { input, got } = lines();
    input.write(`${'é'.repeat(129)}\n`);
    input.write(`${'é'.repeat(128)}\n`);
    assert.equal(got.dropped, 1);
    assert.deepEqual(got.lines, ['é'.repeat(128)]);
  });

  it('a parent that sends a megabyte with no newline cannot make the buffer grow: it is dropped at once, and the line after the newline is read', () => {
    const splitter = createLineSplitter(256);
    let result = splitter.feed('x'.repeat(1_000_000));
    assert.deepEqual(result, { lines: [], dropped: 1 });
    result = splitter.feed('y'.repeat(1_000_000));
    assert.deepEqual(result, { lines: [], dropped: 0 }, 'one line is dropped once');
    result = splitter.feed('\nlan on\n');
    assert.deepEqual(result, { lines: ['lan on'], dropped: 0 });
  });

  it('a line that comes after the stop is ignored, the stop that arrives with lines in one chunk too', () => {
    const { input, got } = lines();
    input.write('lan on\nstop\nlan off\nanything\n');
    assert.deepEqual(got.lines, ['lan on']);
    assert.deepEqual(got.stops, ['the line "stop" on stdin']);
    input.write('lan on\n');
    assert.deepEqual(got.lines, ['lan on']);
  });

  it('the end of the input is a stop, once, and lines before it are read', () => {
    const { input, got } = lines();
    input.write('lan on\n');
    input.end();
    return new Promise((resolve) => input.on('end', resolve)).then(() => {
      assert.deepEqual(got.lines, ['lan on']);
      assert.deepEqual(got.stops, ['stdin closed: the parent is gone']);
    });
  });

  it('watchParentLines with only a stop handler still stops on `stop` only, and does not hold more than a line of it', () => {
    const input = new PassThrough();
    const reasons = [];
    watchParentLines(input, { onStop: (reason) => reasons.push(reason) });
    input.write(`${'x'.repeat(10_000)}\nlan on\nstop\n`);
    assert.deepEqual(reasons, ['the line "stop" on stdin']);
  });
});

describe('the status lines', () => {
  it('are exactly @aim, a space, one JSON object and a newline', () => {
    assert.equal(STATUS_PREFIX, '@aim ');
    assert.equal(statusLine({ type: 'door', state: 'off' }), '@aim {"type":"door","state":"off"}\n');
    assert.equal(statusLine({ type: 'door', state: 'refused', reason: 'login-off' }), '@aim {"type":"door","state":"refused","reason":"login-off"}\n');
    assert.equal(statusLine({ type: 'door', state: 'on', port: 8000, held: [HELD], failed: [] }), `@aim {"type":"door","state":"on","port":8000,"held":[${JSON.stringify(HELD)}],"failed":[]}\n`);
    assert.equal(statusLine({ type: 'door', state: 'down' }).split('\n').length, 2, 'one line');
  });

  it('createOutput never writes a failure of stderr to a stdout it was told to leave alone', () => {
    const written = [];
    const output = createOutput({ stderr: { write: () => { throw new Error('closed'); } }, stdout: null });
    output.noteFailure('stderr', Object.assign(new Error('x'), { code: 'EPIPE' }));
    assert.deepEqual(written, []);
    const other = [];
    const plain = createOutput({ stderr: { write: () => undefined }, stdout: { write: (text) => other.push(text) } });
    plain.noteFailure('stderr', Object.assign(new Error('x'), { code: 'EPIPE' }));
    assert.equal(other.length, 1, 'without the link it still says it on the other stream, as before');
  });
});

describe('the rules the supervisor reads', () => {
  it('"the login is off" is the web\'s own rule, and the two texts are the same', () => {
    assert.equal(loginOffOf({ AIM_AUTH: 'off' }), true);
    assert.equal(loginOffOf({ AIM_USERNAME: '' }), true);
    assert.equal(loginOffOf({ AIM_AUTH: 'off', AIM_USERNAME: 'x' }), true);
    for (const env of [{}, { AIM_AUTH: 'on' }, { AIM_AUTH: 'OFF' }, { AIM_AUTH: '' }, { AIM_USERNAME: 'admin' }, { AIM_USERNAME: ' ' }, { AIM_USERNAME: undefined }]) assert.equal(loginOffOf(env), false, JSON.stringify(env));
    const web = readFileSync(join(import.meta.dirname, '..', 'apps', 'web', 'src', 'server', 'env.ts'), 'utf8');
    const rule = "process.env.AIM_AUTH === 'off' || process.env.AIM_USERNAME === ''";
    assert.ok(web.includes(`authDisabled = (): boolean => ${rule};`), 'the web still says it this way');
    const supervisor = readFileSync(join(import.meta.dirname, 'start.mjs'), 'utf8');
    assert.ok(supervisor.includes(`loginOffOf = (env) => ${rule.replaceAll('process.env', 'env')};`), 'and so does the supervisor');
  });

  it('the web is on 127.0.0.1 when HOSTNAME is unset, and on what it says otherwise (an empty one is every address)', () => {
    assert.equal(webHostnameOf({}), '127.0.0.1');
    assert.equal(webHostnameOf({ HOSTNAME: '0.0.0.0' }), '0.0.0.0');
    assert.equal(webHostnameOf({ HOSTNAME: '' }), '');
    assert.equal(childEnv({ role: 'web', env: {} }).HOSTNAME, '127.0.0.1');
    assert.equal(childEnv({ role: 'web', env: { HOSTNAME: '' } }).HOSTNAME, '');
  });

  it("the web's port is the supervisor's PORT as Next reads it", () => {
    assert.equal(webPortOf({}), 8000);
    assert.equal(webPortOf({ PORT: '8010' }), 8010);
    assert.equal(webPortOf({ PORT: '8010abc' }), 8010);
    assert.equal(webPortOf({ PORT: '' }), 3000);
    assert.equal(webPortOf({ PORT: 'abc' }), 3000);
    assert.equal(webPortOf({ PORT: '0' }), 3000);
  });

  it('doorRefusalOf: login-off first, then not-loopback, then bad-port, else nothing', () => {
    assert.equal(doorRefusalOf({}), undefined);
    assert.equal(doorRefusalOf({ HOSTNAME: '127.0.0.1', PORT: '8000', AIM_USERNAME: 'a' }), undefined);
    assert.equal(doorRefusalOf({ AIM_AUTH: 'off' }), 'login-off');
    assert.equal(doorRefusalOf({ AIM_USERNAME: '' }), 'login-off');
    assert.equal(doorRefusalOf({ AIM_AUTH: 'off', HOSTNAME: '0.0.0.0' }), 'login-off');
    for (const HOSTNAME of ['0.0.0.0', '', '::', 'localhost', '127.0.0.2', ' 127.0.0.1', '127.0.0.1 ']) assert.equal(doorRefusalOf({ HOSTNAME }), 'not-loopback', JSON.stringify(HOSTNAME));
    for (const PORT of ['70000', '-5']) assert.equal(doorRefusalOf({ PORT }), 'bad-port', PORT);
  });

  it('the door command is this Node and the script beside start.mjs, and nothing else', () => {
    assert.deepEqual(doorCommand(join('x', 'aim'), 'node-binary'), ['node-binary', join('x', 'aim', 'lan-door.mjs')]);
    assert.equal(doorCommand(join('x', 'aim')).length, 2);
  });

  it('the door gets the web\'s port and no secret; no other child gets the port variable', () => {
    assert.equal(DOOR_PORT_ENV, 'AIM_DOOR_PORT');
    const env = { AIM_DESKTOP_SECRET: 'secret', AIM_DOOR_PORT: '1', PORT: '9000', HOSTNAME: '0.0.0.0', KEEP: 'yes' };
    const door = childEnv({ role: 'door', env, watch: true, doorPort: 9000 });
    assert.equal(door.AIM_DESKTOP_SECRET, undefined);
    assert.equal(door.AIM_DOOR_PORT, '9000');
    assert.equal(door.AIM_PARENT_WATCH, '1');
    assert.equal(childEnv({ role: 'door', env, doorPort: 9000 }).AIM_PARENT_WATCH, '1', 'on every platform: the door ends itself when its standard input ends');
    for (const role of ['worker', 'web']) assert.equal(childEnv({ role, env, doorPort: 9000 }).AIM_DOOR_PORT, undefined, role);
    assert.equal(childEnv({ role: 'door', env }).AIM_DOOR_PORT, undefined, 'never the one the supervisor itself was given');
    assert.equal(childEnv({ role: 'web', env }).AIM_DESKTOP_SECRET, 'secret', 'only the web keeps the secret');
  });

  it('the door is started inside the job and watched like the others: the same stdio rules, plus a pipe for its report', () => {
    assert.deepEqual(childStdio({ link: true, watch: true, door: true, logFd: 5 }), ['pipe', 'pipe', 5]);
    assert.deepEqual(childStdio({ link: true, watch: false, door: true, logFd: 5 }), ['pipe', 'pipe', 5], 'Windows too: a pipe of its own, which ends with the supervisor');
  });
});

const STOP_BOUND_MS = 38_000 + STOP_BOUND_MARGIN_MS;

describe("the supervisor's own bound (the app's stop, Task 222) meets the stops of the door and of a web that ended (Task 228a)", () => {
  for (const platform of PLATFORMS) {
    it(`${platform}: a stop that began because the web ended is bound too: whatever never ends, the supervisor is gone one bound after the web's end, with exit 1 and the line of its own`, () => {
      const w = world({ platform, stopBoundMs: STOP_BOUND_MS });
      w.web().emit('exit', 1, null);
      w.advance(STOP_BOUND_MS - 1);
      assert.deepEqual(w.hardExits, []);
      assert.deepEqual(w.exits, []);
      w.advance(1);
      assert.deepEqual(w.hardExits, [1], 'the code is 1 whatever began the stop: the status lines already sent told the shell why');
      assert.deepEqual(w.exits, [], "the helper's job is not let go first");
      assert.deepEqual(w.statuses, [{ type: 'web', state: 'ended' }], 'the line that told the shell the web ended is the only one');
      assert.equal(w.stopLines.at(-1), `start: stop: the supervisor's own bound (${STOP_BOUND_MS} ms) ran out with 1 child(ren) still running: ending now, exit 1`);
    });

    it(`${platform}: a stop with the door running is bound from the FIRST stop (the wait for the door is part of it), and the door counts as a child like the others`, () => {
      const w = world({ platform, stopBoundMs: STOP_BOUND_MS });
      w.supervisor.lan(true);
      w.supervisor.forward(PARENT_STOP, 143);
      assert.deepEqual(w.doors()[0].signals, ['SIGKILL']);
      w.advance(STOP_BOUND_MS - 1);
      assert.deepEqual(w.hardExits, [], 'the door that never goes held the stop back by DOOR_END_BOUND_MS: the bound did not move for it');
      w.advance(1);
      assert.deepEqual(w.hardExits, [1]);
      assert.match(w.stopLines.at(-1), /ran out with 3 child\(ren\) still running: ending now, exit 1/);
    });

    it(`${platform}: the bound is gone when a web-ended stop ends in order: the code is WEB_ENDED_EXIT and nothing is ended later`, async () => {
      const w = world({ platform, stopBoundMs: STOP_BOUND_MS });
      w.supervisor.lan(true);
      w.web().emit('exit', 1, null);
      w.doors()[0].emit('exit', null, 'SIGKILL');
      await Promise.resolve();
      w.worker().emit('exit', 0, null);
      assert.deepEqual(w.exits, [WEB_ENDED_EXIT]);
      w.advance(STOP_BOUND_MS * 2);
      assert.deepEqual(w.hardExits, []);
    });

    it(`${platform}: nothing is bound before a stop, and WITHOUT the link there is no bound even when a number is given (the link decides; the number only says how long)`, () => {
      const open = world({ platform, stopBoundMs: STOP_BOUND_MS });
      open.advance(STOP_BOUND_MS * 2);
      assert.deepEqual(open.hardExits, []);
      const w = world({ platform, link: false, stopBoundMs: STOP_BOUND_MS });
      w.supervisor.forward('SIGTERM', 143);
      w.advance(STOP_BOUND_MS * 2);
      assert.deepEqual(w.hardExits, []);
    });
  }
});

describe('every child of the supervisor is started with windowsHide (a detached supervisor has no console: a child without it opens a visible one)', () => {
  for (const role of ['worker', 'web', 'door']) {
    it(`${role}: the options of its spawn hide the window, with the pipe watch and without it`, () => {
      for (const watch of [true, false]) {
        const options = childSpawnOptions({ cwd: String.raw`C:\app`, link: true, watch, logFd: 5, role, env: { A: '1' } });
        assert.equal(options.windowsHide, true);
        assert.equal(options.stdio[1], role === 'door' ? 'pipe' : 5, 'only the door reports on its standard output');
      }
    });
  }

  it('and the supervisor starts every one of them through that function: its only spawn has no options of its own', () => {
    const source = readFileSync(join(import.meta.dirname, 'start.mjs'), 'utf8');
    assert.equal(source.match(/spawn\(command, args, /g).length, 1);
    assert.ok(source.includes('spawn(command, args, childSpawnOptions({ cwd: import.meta.dirname, link, watch, logFd, role, env }))'));
  });
});

describe('the door environment is an allow-list', () => {
  const dirty = {
    PATH: '/bin',
    Path: 'C:\\Windows',
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    temp: '/tmp',
    TMP: '/tmp',
    HOME: '/home/x',
    AIM_PASSWORD: 'pw',
    AIM_USERNAME: 'u',
    RCLONE_CONFIG_PASS: 'rc',
    AIM_DESKTOP_SECRET: 'secret',
    AIM_START_CMDS: '[]',
    AIM_START_DOOR_CMD: '[]',
    AIM_CONFIG_DIR: '/c',
    AIM_PARENT_LINK: 'stdin',
    AIM_LOG_FILE: '/l',
    PORT: '8000',
    HOSTNAME: '127.0.0.1',
    AIM_DOOR_PORT: '1',
    AIM_PARENT_WATCH: '0',
  };

  it('holds PATH, SystemRoot, windir, TEMP and TMP (in any case), the web\'s port and the watch, and nothing else', () => {
    for (const watch of [true, false]) {
      const env = childEnv({ role: 'door', env: dirty, watch, doorPort: 9000, helperPath: 'C:\\h.exe' });
      const allowed = new Set(['path', 'systemroot', 'windir', 'temp', 'tmp', 'aim_door_port', 'aim_parent_watch']);
      for (const name of Object.keys(env)) assert.ok(allowed.has(name.toLowerCase()), `${name} reached the door`);
      assert.equal(env.AIM_DOOR_PORT, '9000');
      assert.equal(env.AIM_PARENT_WATCH, '1');
      assert.deepEqual(
        Object.keys(env).map((n) => n.toLowerCase()).toSorted(),
        ['aim_door_port', 'aim_parent_watch', 'path', 'path', 'systemroot', 'temp', 'tmp', 'windir'],
        'every name the supervisor had of the allowed ones is passed, and none other',
      );
    }
  });

  it('without a port in the call the door has none (the supervisor\'s own AIM_DOOR_PORT is never passed on)', () => {
    assert.equal(childEnv({ role: 'door', env: dirty }).AIM_DOOR_PORT, undefined);
  });

  it('the other children keep the whole environment, as before', () => {
    assert.equal(childEnv({ role: 'worker', env: dirty }).AIM_PASSWORD, 'pw');
    assert.equal(childEnv({ role: 'web', env: dirty }).RCLONE_CONFIG_PASS, 'rc');
  });
});

describe('the door command is read only at lan on, from a test seam that needs AIM_START_CMDS', () => {
  const BIN = join('x', 'aim');
  it('is the real command with no variable, and when AIM_START_DOOR_CMD is set without AIM_START_CMDS (a stray variable swaps nothing)', () => {
    const real = doorCommand(BIN, 'node-binary');
    assert.deepEqual(doorCommandOf({}, BIN, 'node-binary'), real);
    assert.deepEqual(doorCommandOf({ AIM_START_DOOR_CMD: '["evil","x"]' }, BIN, 'node-binary'), real);
    assert.deepEqual(doorCommandOf({ AIM_START_DOOR_CMD: '{bad' }, BIN, 'node-binary'), real);
    assert.deepEqual(doorCommandOf({ AIM_START_CMDS: '[]' }, BIN, 'node-binary'), real);
    assert.deepEqual(doorCommandOf({ AIM_START_CMDS: '[]', AIM_START_DOOR_CMD: '' }, BIN, 'node-binary'), real);
  });

  it('is the array of strings when AIM_START_CMDS is set too', () => {
    assert.deepEqual(doorCommandOf({ AIM_START_CMDS: '[]', AIM_START_DOOR_CMD: '["node","d.mjs","m"]' }, BIN), ['node', 'd.mjs', 'm']);
  });

  it('is undefined (the door is "unavailable") for anything that is not a non-empty array of non-empty strings, and never throws', () => {
    for (const value of ['{bad', '"just-a-string"', '{}', '[]', '[1]', '[null]', '[["a"]]', '[""]', 'null', 'true', '42']) {
      assert.equal(doorCommandOf({ AIM_START_CMDS: '[]', AIM_START_DOOR_CMD: value }, BIN), undefined, value);
    }
  });
});

describe('a signal or the parent\'s stop during the wind-down of a web that ended (under the link)', () => {
  for (const platform of PLATFORMS) {
    for (const [name, signal, code] of [
      ['a SIGTERM', 'SIGTERM', 143],
      ['a SIGINT', 'SIGINT', 130],
      ['the parent\'s own stop', PARENT_STOP, 143],
    ]) {
      it(`${platform}: ${name} after the web ended does not change the exit code: still WEB_ENDED_EXIT, and no second line`, async () => {
        const w = world({ platform });
        w.web().emit('exit', 1, null);
        w.supervisor.forward(signal, code);
        await Promise.resolve();
        w.worker().emit('exit', 0, null);
        assert.deepEqual(w.exits, [WEB_ENDED_EXIT]);
        assert.deepEqual(w.statuses, [{ type: 'web', state: 'ended' }]);
      });
    }
  }

  it('and WITHOUT the link, a SIGTERM while a dead web waits for its restart ends 0, as on the base: the restart is cancelled, only the worker is waited for', () => {
    const w = world({ link: false, withDoor: false });
    w.web().emit('exit', 37, null);
    w.supervisor.forward('SIGTERM', 143);
    w.worker().emit('exit', 143, null);
    assert.deepEqual(w.exits, [0]);
    w.advance(120_000);
    assert.equal(w.children.filter((c) => c.role === 'web').length, 1, 'the web was not started again');
  });
});

describe('dropped lines of the parent, told one by one', () => {
  /** A stand-in for standard input: the two methods `watchParentLines` uses, and `emit`. */
  function fakeInput() {
    const handlers = new Map();
    return { setEncoding: () => undefined, on: (name, fn) => handlers.set(name, fn), emit: (name, value) => handlers.get(name)(value) };
  }

  it('tells each dropped line to the handler', () => {
    const input = fakeInput();
    let told = 0;
    watchParentLines(input, { onStop: () => undefined, onDropped: () => (told += 1), maxBytes: 8 });
    input.emit('data', `${'x'.repeat(20)}\n${'y'.repeat(20)}\n${'z'.repeat(20)}\n`);
    assert.equal(told, 3);
  });

  it('a stop that comes during the dropped lines ends the telling at once, and the lines of the same chunk are not read', () => {
    const input = fakeInput();
    const stops = [];
    const lines = [];
    let told = 0;
    watchParentLines(input, {
      onStop: (reason) => stops.push(reason),
      onLine: (text) => lines.push(text),
      onDropped: () => {
        told += 1;
        if (told === 2) input.emit('end');
      },
      maxBytes: 8,
    });
    input.emit('data', `${'x'.repeat(20)}\n${'y'.repeat(20)}\n${'z'.repeat(20)}\nlan on\n`);
    assert.equal(told, 2, 'the third dropped line is not told');
    assert.deepEqual(stops, ['stdin closed: the parent is gone']);
    assert.deepEqual(lines, [], 'and nothing is read after the stop');
  });

  it('nothing is told once the stop has come', () => {
    const input = fakeInput();
    let told = 0;
    watchParentLines(input, { onStop: () => undefined, onDropped: () => (told += 1), maxBytes: 8 });
    input.emit('end');
    input.emit('data', `${'x'.repeat(20)}\n`);
    assert.equal(told, 0);
  });
});
