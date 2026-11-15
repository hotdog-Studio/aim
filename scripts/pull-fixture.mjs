// Test stand-ins for a streaming `docker pull` (scripts/ci-images-base.test.mjs, scripts/ci-images.test.mjs): a clock that moves only when the test drives it,
// and a child process that says scripted lines at scripted times. Nothing here runs Docker or waits in real time.
import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';

/** `{ timers, drive, at }`: `timers` has the injected clock's shape ({ now, setTimeout, clearTimeout }); `drive(promise)` fires the due timers in order until the promise settles. */
export function fakeClock() {
  let t = 0;
  let serial = 0;
  const queue = new Map();
  const timers = {
    now: () => t,
    setTimeout: (fn, ms) => {
      serial += 1;
      queue.set(serial, { at: t + ms, fn });
      return serial;
    },
    clearTimeout: (id) => {
      queue.delete(id);
    },
  };
  const earliest = () => [...queue.entries()].sort(([ia, a], [ib, b]) => a.at - b.at || ia - ib)[0];
  async function drive(promise) {
    let settled = false;
    promise.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    for (let turns = 0; !settled; turns += 1) {
      await nextTurn();
      if (settled) break;
      if (turns > 200_000) throw new Error('the clock was driven 200000 times and the promise is still open');
      const next = earliest();
      if (next === undefined) throw new Error('nothing is scheduled and the promise is still open: it waits for something that never happens');
      queue.delete(next[0]);
      t = Math.max(t, next[1].at);
      next[1].fn();
    }
    return promise;
  }
  return { timers, drive, at: () => t };
}

/**
 * A `spawn(command, args)` whose child follows `plan(args, call)`: `{ out: [[ms, text]], err: [[ms, text]], end: [ms, exitCode], done: () => void }`
 * (times are from the start of the child; a plan without `end` hangs until it is killed). `calls` records `{ command, args, killed, killedAt }` per start.
 */
export function fakeSpawn({ clock, plan, calls = [] }) {
  return (command, args) => {
    const call = { command, args, killed: false };
    calls.push(call);
    const ids = [];
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => {
        call.killed = true;
        call.killedAt = clock.timers.now();
        for (const id of ids) clock.timers.clearTimeout(id);
      },
    });
    const script = plan(args, call);
    for (const [ms, text] of script.out ?? []) ids.push(clock.timers.setTimeout(() => child.stdout.emit('data', text), ms));
    for (const [ms, text] of script.err ?? []) ids.push(clock.timers.setTimeout(() => child.stderr.emit('data', text), ms));
    if (script.end !== undefined) {
      ids.push(
        clock.timers.setTimeout(() => {
          script.done?.();
          child.emit('close', script.end[1], null);
        }, script.end[0]),
      );
    }
    return child;
  };
}
