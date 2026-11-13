// Tests for the scripts' tree killer (`endTree` and `endChild` in scripts/start.mjs, Task 187, design 5.4): the same contract as the
// worker's `endTree` in apps/worker/src/sys.ts. taskkill and the signal call are injected, so both platforms' branches run on
// both machines and nothing real is killed except in the one real case at the end, which runs on Windows only.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { endChild, endTree, runTaskkill } from './start.mjs';
import { knownAlive, stillOurs } from './test-processes.mjs';

/** A fake taskkill that records its calls and answers `answer` (or throws it). */
function fakeTaskkill(answer = { code: 0, stderr: '' }) {
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, args]);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, run };
}

describe('endTree on win32', () => {
  for (const grace of [true, false]) {
    it(`runs <SystemRoot>\\System32\\taskkill.exe /PID <pid> /T /F once and nothing else (grace ${grace})`, async () => {
      const { calls, run } = fakeTaskkill();
      const signals = [];
      await endTree(4321, { platform: 'win32', grace, run, env: { SystemRoot: 'D:\\Win' }, kill: (...args) => signals.push(args) });
      assert.deepEqual(calls, [['D:\\Win\\System32\\taskkill.exe', ['/PID', '4321', '/T', '/F']]]);
      assert.deepEqual(signals, []);
    });
  }

  it('falls back to C:\\Windows when SystemRoot is unset or empty', async () => {
    for (const env of [{}, { SystemRoot: '' }]) {
      const { calls, run } = fakeTaskkill();
      await endTree(7, { platform: 'win32', grace: true, run, env });
      assert.equal(calls[0][0], 'C:\\Windows\\System32\\taskkill.exe');
    }
  });

  it('takes a pid that is already gone (exit 128) as the tree having ended by itself: no warning', async () => {
    const warnings = [];
    await endTree(7, { platform: 'win32', grace: false, run: fakeTaskkill({ code: 128, stderr: 'not found' }).run, warn: (m) => warnings.push(m) });
    assert.deepEqual(warnings, []);
  });

  it('logs any other failure once and still resolves', async () => {
    const refused = [];
    await endTree(7, { platform: 'win32', grace: false, run: fakeTaskkill({ code: 1, stderr: 'ERROR: Access is denied.\n' }).run, warn: (m) => refused.push(m) });
    assert.equal(refused.length, 1);
    assert.ok(refused[0].includes('Access is denied'), refused[0]);

    const thrown = [];
    await endTree(7, { platform: 'win32', grace: false, run: fakeTaskkill(new Error('spawn ENOENT')).run, warn: (m) => thrown.push(m) });
    assert.equal(thrown.length, 1);
    assert.ok(thrown[0].includes('spawn ENOENT'), thrown[0]);
  });
});

describe('endTree off Windows', () => {
  for (const platform of ['linux', 'darwin']) {
    it(`${platform}: sends the signal to the pid (SIGTERM with grace, SIGKILL without) and ignores a process that is gone`, async () => {
      const sent = [];
      await endTree(5000, { platform, grace: true, kill: (pid, signal) => sent.push([pid, signal]) });
      await endTree(5000, { platform, grace: false, kill: (pid, signal) => sent.push([pid, signal]) });
      await endTree(5000, { platform, grace: true, signal: 'SIGINT', kill: (pid, signal) => sent.push([pid, signal]) });
      assert.deepEqual(sent, [
        [5000, 'SIGTERM'],
        [5000, 'SIGKILL'],
        [5000, 'SIGINT'],
      ]);
      await endTree(5000, {
        platform,
        grace: false,
        kill: () => {
          throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        },
      });
    });
  }
});

describe('runTaskkill', () => {
  it('hands back the exit code and stderr of the program it ran, a failure to start as no code', async () => {
    assert.deepEqual(await runTaskkill(process.execPath, ['-e', '0']), { code: 0, stderr: '' });
    const gone = await runTaskkill(process.execPath, ['-e', 'console.error("gone"); process.exit(128)']);
    assert.equal(gone.code, 128);
    assert.ok(gone.stderr.includes('gone'), gone.stderr);
    const missing = await runTaskkill(join(tmpdir(), 'aim-no-such-taskkill.exe'), []);
    assert.equal(missing.code, null);
    assert.ok(missing.stderr.includes('ENOENT'), missing.stderr);
  });
});

describe('endChild', () => {
  const child = (pid) => {
    const signals = [];
    return { pid, signals, kill: (signal) => signals.push(signal) };
  };

  it('on win32 ends the child with the tree killer (no grace) instead of signalling it, and hands back its promise', async () => {
    const c = child(99);
    const ended = [];
    const promise = endChild(c, 'SIGTERM', 'win32', async (pid, opts) => {
      ended.push([pid, opts]);
    });
    assert.ok(promise instanceof Promise);
    await promise;
    assert.deepEqual(ended, [[99, { platform: 'win32', grace: false }]]);
    assert.deepEqual(c.signals, []);
  });

  it('elsewhere forwards the signal to the child itself, as before', () => {
    for (const platform of ['linux', 'darwin']) {
      const c = child(99);
      const ended = [];
      endChild(c, 'SIGINT', platform, (pid, opts) => ended.push([pid, opts]));
      assert.deepEqual(c.signals, ['SIGINT']);
      assert.deepEqual(ended, []);
    }
  });

  it('signals a child that never got a pid (it could not start), whatever the platform', () => {
    const c = child(undefined);
    const ended = [];
    endChild(c, 'SIGTERM', 'win32', (pid, opts) => ended.push([pid, opts]));
    assert.deepEqual(c.signals, ['SIGTERM']);
    assert.deepEqual(ended, []);
  });
});

describe('endTree for real', { skip: process.platform !== 'win32' && 'taskkill is Windows only' }, () => {
  it('ends a Node parent and the Node grandchild it started', { timeout: 30_000 }, async () => {
    const script = 'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" }); console.log(c.pid); setTimeout(() => {}, 30000)';
    const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    const grandchild = await new Promise((resolve) => parent.stdout.once('data', (chunk) => resolve(Number(String(chunk)))));
    const gone = new Promise((resolve) => parent.once('exit', resolve));
    // The grandchild with the moment it printed its pid: it is gone unless the process holding the pid was created by now, and the
    // cleanup below only signals a process that still is it (Windows gives a dead pid to the next process, R1109).
    const known = knownAlive([grandchild]);
    try {
      assert.deepEqual(await stillOurs(known), [grandchild], 'the grandchild is running before the tree is ended');
      await endTree(parent.pid, { platform: 'win32', grace: false });
      await gone;
      const deadline = Date.now() + 20_000;
      while ((await stillOurs(known)).length > 0) {
        if (Date.now() > deadline) assert.fail('the grandchild is still running');
        await sleep(20); // NOSONAR S9382: a poll
      }
    } finally {
      if ((await stillOurs(known)).length > 0) process.kill(grandchild);
      parent.kill();
    }
  });
});
