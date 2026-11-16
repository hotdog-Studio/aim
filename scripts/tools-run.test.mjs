// Tests for scripts/tools-run.mjs (Task W3-fetch fix round 1): where Windows' own programs are, found without trusting an environment variable,
// and the installer run whose timeout ends the whole process tree it started, by the pid it spawned (never by image name). The tree tests
// start real Node child processes that start a grandchild; the portable ones end them with an injected `endTree`, the Windows one with the
// real `taskkill /F` of the proven pids through apps/worker/src/sys.ts. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setImmediate } from 'node:timers';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { goneWithin, knownAlive, stillOurs } from './test-processes.mjs';
import { endProcessTree, runInstaller, runProgram, SETTLE_AFTER_END_MS, systemDirectory, systemDirectoryFrom } from './tools-run.mjs';

let dir;
/** Every process a test started, as pid and the moment it was known alive: whatever is still running after the test (it failed half way) is ended here. */
let started = new Map();
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-run-test-'));
  started = new Map();
});
afterEach(async () => {
  for (const pid of await stillOurs(started)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone already
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

/** A clock the test drives. */
function fakeTimers() {
  const pending = [];
  return {
    pending,
    set: (fn, ms) => {
      const timer = { fn, ms, live: true };
      pending.push(timer);
      return timer;
    },
    clear: (timer) => {
      if (timer) timer.live = false;
    },
    fire: () =>
      pending
        .filter((t) => t.live)
        .forEach((t) => {
          t.live = false;
          t.fn();
        }),
  };
}

/** A spawned program the test ends by hand: `emit('exit', code)` (or 'close') when it should be gone. */
function fakeChild(pid) {
  return Object.assign(new EventEmitter(), { pid });
}

/** Lets every pending promise reaction run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Whether `promise` has settled by now. */
async function settledYet(promise) {
  let settled = false;
  promise.then(() => (settled = true));
  await flush();
  return settled;
}

/** A promise the test resolves itself. */
function deferred() {
  let release;
  const promise = new Promise((resolve) => (release = resolve));
  return { promise, release };
}

/** Node code for a child that starts a grandchild sleeping a minute, writes both pids to `file` and waits itself. */
const parentCode = (file) => `
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const grand = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ child: process.pid, grandchild: grand.pid }));
  setTimeout(() => {}, 60000);
`;

async function pidsWritten(file) {
  for (let turns = 0; turns < 40_000; turns += 1) {
    if (existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        // half written: try again
      }
    }
    await new Promise((resolve) => setImmediate(resolve)); // NOSONAR S9382: polling for the file
  }
  throw new Error('the child never wrote its pids');
}

describe('where Windows keeps its programs, without trusting the environment (fix round 1)', () => {
  const report = (...modules) => ({ sharedObjects: modules });

  it('is the folder of ntdll.dll as the loader reports it: a drive path whose folder is System32, in any case', () => {
    assert.equal(systemDirectoryFrom(report('C:\\WINDOWS\\SYSTEM32\\ntdll.dll', 'C:\\WINDOWS\\System32\\KERNEL32.DLL')), 'C:\\WINDOWS\\SYSTEM32');
    assert.equal(systemDirectoryFrom(report('d:\\Windows\\system32\\NTDLL.DLL')), 'd:\\Windows\\system32');
  });

  it('is undefined for a report with no ntdll, a relative or UNC path, a folder that is not System32, or no report at all', () => {
    assert.equal(systemDirectoryFrom(report('C:\\WINDOWS\\SYSTEM32\\KERNEL32.DLL')), undefined);
    assert.equal(systemDirectoryFrom(report('ntdll.dll')), undefined);
    assert.equal(systemDirectoryFrom(report('\\\\server\\share\\System32\\ntdll.dll')), undefined);
    assert.equal(systemDirectoryFrom(report('C:\\Users\\someone\\evil\\ntdll.dll')), undefined);
    assert.equal(systemDirectoryFrom({}), undefined);
    assert.equal(systemDirectoryFrom(undefined), undefined);
  });

  it('on Windows the real report names a System32 that holds msiexec.exe and taskkill.exe, whatever SystemRoot says', { skip: process.platform === 'win32' ? false : 'Windows only: the loader report is the Windows one' }, () => {
    const real = systemDirectory();
    assert.ok(real !== undefined && existsSync(path.win32.join(real, 'msiexec.exe')) && existsSync(path.win32.join(real, 'taskkill.exe')), String(real));
    const before = process.env.SystemRoot;
    process.env.SystemRoot = 'C:\\attacker';
    try {
      assert.equal(systemDirectory(), real);
    } finally {
      process.env.SystemRoot = before;
    }
  });
});

describe('runProgram: one process, output kept when asked, a timeout that ends its whole tree (fix round 3)', () => {
  const never = async () => assert.fail('no tree is ended');

  it('resolves with the exit code of a program that finishes, and never ends anything (runInstaller is the same without output)', async () => {
    const timers = fakeTimers();
    const result = await runProgram(process.execPath, ['-e', 'process.exit(3)'], { timeoutMs: 1000, timers, endTree: never });
    assert.equal(result.status, 3);
    assert.equal(result.error, undefined);
    assert.ok(timers.pending.every((t) => !t.live), 'the timer is cleared');
    assert.equal((await runInstaller(process.execPath, ['-e', 'process.exit(0)'], { timeoutMs: 1000, timers: fakeTimers(), endTree: never })).status, 0);
  });

  it('keeps stdout and stderr when asked, and gives the program the environment it is handed', async () => {
    const code = "process.stdout.write('out:' + process.env.AIM_PROBE); process.stderr.write('err'); process.exit(1)";
    const result = await runProgram(process.execPath, ['-e', code], { timeoutMs: 1000, timers: fakeTimers(), endTree: never, capture: true, env: { ...process.env, AIM_PROBE: 'seen' } });
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, 'out:seen', 'err']);
  });

  it('reports a program that cannot start (no throw)', async () => {
    const result = await runProgram(path.join(dir, 'does-not-exist.exe'), [], { timeoutMs: 1000, timers: fakeTimers(), endTree: never });
    assert.equal(result.status, null);
    assert.match(result.error.message, /ENOENT|not found|spawn/i);
  });

  it('starts a program as the leader of a process group of its own off Windows (so the whole group can be signalled), and not on Windows; no shell, no window, either way', async () => {
    for (const [platform, detached] of [['linux', true], ['darwin', true], ['win32', false]]) {
      const seen = [];
      const spawn = (file, args, options) => {
        seen.push(options);
        return { pid: 4242, on: (event, fn) => event === 'exit' && setImmediate(() => fn(0)) };
      };
      await runProgram('prog', ['a'], { timeoutMs: 1000, timers: fakeTimers(), endTree: never, platform, spawn, signals: new EventEmitter() });
      assert.equal(seen[0].detached, detached, platform);
      assert.equal(seen[0].windowsHide, true);
      assert.ok(seen[0].shell === undefined || seen[0].shell === false);
    }
  });

  /** A run of a fake program `pid` on `platform` whose tree end records the pid (and waits for `endGate` when given). */
  const timedRun = (platform, pid, endGate) => {
    const calls = [];
    const timers = fakeTimers();
    const child = fakeChild(pid);
    const endTree = async (p) => {
      calls.push(p);
      await endGate;
    };
    const running = runProgram('prog', [], { timeoutMs: 600_000, timers, endTree, platform, spawn: () => child, signals: new EventEmitter() });
    return { calls, timers, child, running };
  };

  it('on the timeout ends the tree of the process it spawned (once, by that pid), and resolves with ETIMEDOUT and ended: true', async () => {
    for (const platform of ['linux', 'win32']) {
      const t = timedRun(platform, 777);
      t.timers.fire();
      t.child.emit('exit', null, 'SIGKILL');
      const result = await t.running;
      assert.equal(result.error.code, 'ETIMEDOUT', platform);
      assert.equal(result.ended, true);
      assert.deepEqual(t.calls, [777]);
    }
  });

  it('off Windows the timeout settles only once the program is gone after the tree end (a SIGKILL is only queued), or at the bound when it never goes (fix round 4)', async () => {
    for (const platform of ['linux', 'darwin']) {
      const exits = timedRun(platform, 777);
      exits.timers.fire();
      assert.equal(await settledYet(exits.running), false, `${platform}: not settled while the program is still there`);
      assert.deepEqual(exits.timers.pending.filter((t) => t.live).map((t) => t.ms), [SETTLE_AFTER_END_MS], 'one bounded wait');
      exits.child.emit('exit', null, 'SIGKILL');
      assert.equal((await exits.running).error.code, 'ETIMEDOUT');
      assert.ok(exits.timers.pending.every((t) => !t.live), 'the bound is cleared');

      const stays = timedRun(platform, 778);
      stays.timers.fire();
      assert.equal(await settledYet(stays.running), false);
      stays.timers.fire(); // the bound
      const result = await stays.running;
      assert.deepEqual([result.error.code, result.ended, stays.calls], ['ETIMEDOUT', true, [778]], 'the tree is ended once, and the run settles at the bound');
    }
  });

  it('on Windows the timeout settles when the tree end has returned, without waiting for the program, and not before taskkill returns (fix round 4)', async () => {
    const t = timedRun('win32', 779);
    t.timers.fire();
    const result = await t.running;
    assert.deepEqual([result.error.code, t.timers.pending.length], ['ETIMEDOUT', 1], 'no second wait on Windows');

    const gate = deferred();
    const early = timedRun('win32', 780, gate.promise);
    early.timers.fire();
    early.child.emit('exit', 1); // taskkill ends the client first; its grandchildren may still be going
    assert.equal(await settledYet(early.running), false, 'not settled before taskkill has returned');
    gate.release();
    assert.equal((await early.running).error.code, 'ETIMEDOUT');
  });

  it('on Windows a program that has exited when the timeout comes has its pid left alone (it may be a stranger’s now), also while its output pipes keep the run open; elsewhere the group is still signalled', async () => {
    for (const [platform, ended] of [['win32', []], ['linux', [781]], ['darwin', [781]]]) {
      const calls = [];
      const timers = fakeTimers();
      const child = fakeChild(781);
      const endTree = async (pid) => void calls.push(pid);
      const running = runProgram('prog', [], { timeoutMs: 600_000, timers, endTree, platform, capture: true, spawn: () => child, signals: new EventEmitter() });
      child.emit('exit', 0, null); // the program is gone, a grandchild holds the output open: `close` has not come
      timers.fire();
      await flush();
      if (platform !== 'win32') timers.fire(); // the bounded wait for a program that is gone already
      const result = await running;
      assert.deepEqual([result.error.code, result.ended, calls], ['ETIMEDOUT', true, ended], platform);
    }
  });

  it('off Windows Ctrl+C, a plain kill or the terminal closing ends the tree of the running program, then is raised again; nothing is listened for once it has finished (fix round 4, M-H)', async () => {
    for (const platform of ['linux', 'darwin']) {
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        const signals = new EventEmitter();
        const child = fakeChild(900);
        const ended = [];
        const raised = [];
        const gate = deferred();
        const endTree = async (pid) => {
          ended.push(pid);
          await gate.promise;
        };
        const running = runProgram('prog', [], { timeoutMs: 600_000, timers: fakeTimers(), endTree, platform, spawn: () => child, signals, raise: (s) => raised.push(s) });
        assert.deepEqual(['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => signals.listenerCount(s)), [1, 1, 1], `${platform}: listening while it runs`);
        signals.emit(signal);
        await flush();
        assert.deepEqual([ended, raised], [[900], []], `${platform} ${signal}: the tree is ended first`);
        gate.release();
        await flush();
        assert.deepEqual(raised, [signal], 'then the signal is raised again, so the command ends as it would have');
        assert.deepEqual(['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => signals.listenerCount(s)), [0, 0, 0], 'no listener is left to swallow it');
        child.emit('exit', null, 'SIGKILL');
        assert.equal((await running).status, null);
      }
    }
    const signals = new EventEmitter();
    const child = fakeChild(901);
    const running = runProgram('prog', [], { timeoutMs: 600_000, timers: fakeTimers(), endTree: never, platform: 'linux', spawn: () => child, signals, raise: () => assert.fail('nothing is raised') });
    child.emit('exit', 0);
    assert.equal((await running).status, 0);
    assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM') + signals.listenerCount('SIGHUP'), 0, 'a finished run leaves no listener');
  });

  it('on Windows nothing is listened for: the program shares the console and gets Ctrl+C itself (fix round 4, M-H)', async () => {
    const signals = new EventEmitter();
    const child = fakeChild(902);
    const running = runProgram('prog', [], { timeoutMs: 600_000, timers: fakeTimers(), endTree: never, platform: 'win32', spawn: () => child, signals, raise: () => assert.fail('nothing is raised') });
    assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM') + signals.listenerCount('SIGHUP'), 0);
    child.emit('exit', 0);
    assert.equal((await running).status, 0);
  });

  it('endProcessTree hands the product\u2019s tree killer the platform: off Windows the group and its descendants with no grace and no Windows directory, on Windows taskkill from the loader\u2019s directory', async () => {
    const seen = [];
    const endTree = async (pid, options) => void seen.push({ pid, options });
    await endProcessTree(10, { platform: 'linux', endTree });
    await endProcessTree(11, { platform: 'darwin', endTree });
    await endProcessTree(12, { platform: 'win32', systemDirectory: 'C:\\WINDOWS\\SYSTEM32', endTree });
    assert.deepEqual(seen.slice(0, 2).map((s) => [s.pid, s.options.platform, s.options.grace, s.options.env]), [[10, 'linux', false, undefined], [11, 'darwin', false, undefined]]);
    assert.deepEqual([seen[2].pid, seen[2].options.platform, seen[2].options.grace, seen[2].options.env], [12, 'win32', false, { SystemRoot: 'C:\\WINDOWS' }]);
    await assert.rejects(endProcessTree(13, { platform: 'win32', systemDirectory: undefined, endTree }), /Windows directory/);
  });

  it('with the PRODUCT\u2019s tree killer on THIS machine (taskkill /F of the proven pids on Windows, the process group elsewhere) the child AND its grandchild are gone, by identity, within the bound; and nothing is left if this test fails', { timeout: 30_000 }, async () => {
    const file = path.join(dir, 'pids-real.json');
    const timers = fakeTimers();
    const end = (pid) => endProcessTree(pid, { platform: process.platform, systemDirectory: systemDirectory() });
    const running = runProgram(process.execPath, ['-e', parentCode(file)], { timeoutMs: 600_000, timers, endTree: end, platform: process.platform, signals: new EventEmitter() });
    const pids = await pidsWritten(file);
    const known = knownAlive([pids.child, pids.grandchild]);
    for (const [pid, at] of known) started.set(pid, at);
    assert.deepEqual((await stillOurs(known)).toSorted((a, b) => a - b), [pids.child, pids.grandchild].toSorted((a, b) => a - b), 'both run before the end, so "gone" below is not an empty reading');
    timers.fire();
    const result = await running;
    assert.equal(result.error.code, 'ETIMEDOUT');
    // Off Windows the SIGKILL is only queued when the end returns; the kernel tears the processes down a few ms later (N-1), so "gone" is waited for, within a bound.
    assert.deepEqual(await goneWithin(known), [], 'neither the child nor the grandchild is left');
  });
});
