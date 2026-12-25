// scripts/remove-waiting.mjs: the folder removal that waits for a lock to clear. The pause and the clock are injected, so every case counts tries and waits and none sleeps.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LOCK_CODES, REMOVAL_BOUND_MS, REMOVAL_PAUSE_MS, removeWaiting } from './remove-waiting.mjs';

const failure = (code) => Object.assign(new Error(`${code}: held`), { code });

/** The dependencies of a removal on a clock that moves only when it sleeps: `plan` says what each try does (undefined: it works; a code: it fails with it). */
function fakeSystem(plan, { boundMs = 10_000, pauseMs = 500 } = {}) {
  const sleeps = [];
  const tried = [];
  let clock = 0;
  return {
    sleeps,
    tried,
    deps: {
      remove: (target) => {
        tried.push([target, clock]);
        const code = plan[tried.length - 1];
        return code === undefined ? Promise.resolve() : Promise.reject(failure(code));
      },
      sleep: (ms) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
      boundMs,
      pauseMs,
    },
  };
}

describe('removeWaiting', () => {
  it('has the lock codes of a held file and a folder that is not empty yet, and a bound of about a minute with a pause of half a second', () => {
    assert.deepEqual(LOCK_CODES, ['EPERM', 'EBUSY', 'ENOTEMPTY']);
    assert.equal(REMOVAL_BOUND_MS, 60_000);
    assert.equal(REMOVAL_PAUSE_MS, 500);
  });

  it('removes at the first try with no wait', async () => {
    const { deps, sleeps, tried } = fakeSystem([]);
    assert.deepEqual(await removeWaiting('/some/folder', deps), { tries: 1, waitedMs: 0 });
    assert.deepEqual(tried, [['/some/folder', 0]]);
    assert.deepEqual(sleeps, []);
  });

  it('tries again after a lock that clears (EPERM, EBUSY, ENOTEMPTY), pausing between the tries and counting them', async () => {
    const { deps, sleeps, tried } = fakeSystem(['EPERM', 'EBUSY', 'ENOTEMPTY']);
    assert.deepEqual(await removeWaiting('/some/folder', deps), { tries: 4, waitedMs: 1500 });
    assert.deepEqual(sleeps, [500, 500, 500]);
    assert.deepEqual(tried.map(([, at]) => at), [0, 500, 1000, 1500], 'each try came a pause after the one before');
  });

  it('fails after its bound for a lock that never clears, naming the target, the last code and the time it waited, with the last error as the cause', async () => {
    const { deps, tried } = fakeSystem(Array.from({ length: 100 }, () => 'EBUSY'), { boundMs: 2000, pauseMs: 500 });
    await assert.rejects(removeWaiting('/some/folder', deps), (error) => {
      assert.equal(error.message, 'could not remove /some/folder: still EBUSY after 5 tries over 2000 ms (the bound is 2000 ms)');
      assert.equal(error.cause.code, 'EBUSY');
      return true;
    });
    assert.equal(tried.length, 5, 'tries at 0, 500, 1000, 1500 and 2000 ms');
  });

  it('never pauses past its bound: the last pause is cut to what is left', async () => {
    const { deps, sleeps } = fakeSystem(Array.from({ length: 100 }, () => 'EPERM'), { boundMs: 1200, pauseMs: 500 });
    await assert.rejects(removeWaiting('/some/folder', deps), /still EPERM after 4 tries over 1200 ms \(the bound is 1200 ms\)/);
    assert.deepEqual(sleeps, [500, 500, 200]);
  });

  it('fails at once, with that error, on any other code, and does not pause', async () => {
    const { deps, sleeps, tried } = fakeSystem(['EACCES']);
    await assert.rejects(removeWaiting('/some/folder', deps), { code: 'EACCES' });
    assert.equal(tried.length, 1);
    assert.deepEqual(sleeps, []);
  });

  it('fails at once on an error that has no code', async () => {
    const deps = { ...fakeSystem([]).deps, remove: () => Promise.reject(new Error('plain')) };
    await assert.rejects(removeWaiting('/some/folder', deps), { message: 'plain' });
  });
});

describe('removeWaiting on the file system', () => {
  it('removes a real folder with its files and its subfolders, and a folder that is not there', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-remove-waiting-'));
    try {
      mkdirSync(path.join(dir, 'inner'));
      writeFileSync(path.join(dir, 'inner', 'child.out'), 'x');
      const folder = path.join(dir, 'folder');
      mkdirSync(folder);
      writeFileSync(path.join(folder, 'child.out'), 'x');
      await removeWaiting(folder);
      assert.equal(existsSync(folder), false);
      await removeWaiting(folder);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
