// scripts/remove-waiting.mjs: the folder removal that waits for a lock to clear. The pause and the clock are injected, so every case counts tries and waits and none sleeps.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LOCK_CODES, REMOVAL_BOUND_MS, REMOVAL_PAUSE_MS, removeWaiting, removeWaitingSync, sleepSync } from './remove-waiting.mjs';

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

/** The same, for the synchronous twin: the removal and the pause return at once, and the clock moves only when it pauses. */
function fakeSyncSystem(plan, { boundMs = 10_000, pauseMs = 500 } = {}) {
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
        if (code !== undefined) throw failure(code);
      },
      sleep: (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
      boundMs,
      pauseMs,
    },
  };
}

describe('removeWaitingSync', () => {
  it('removes at the first try with no wait', () => {
    const { deps, sleeps, tried } = fakeSyncSystem([]);
    assert.deepEqual(removeWaitingSync('/some/folder', deps), { tries: 1, waitedMs: 0 });
    assert.deepEqual(tried, [['/some/folder', 0]]);
    assert.deepEqual(sleeps, []);
  });

  it('tries again after a lock that clears, pausing between the tries and counting them', () => {
    const { deps, sleeps, tried } = fakeSyncSystem(['EPERM', 'EBUSY', 'ENOTEMPTY']);
    assert.deepEqual(removeWaitingSync('/some/folder', deps), { tries: 4, waitedMs: 1500 });
    assert.deepEqual(sleeps, [500, 500, 500]);
    assert.deepEqual(tried.map(([, at]) => at), [0, 500, 1000, 1500]);
  });

  it('fails after its bound for a lock that never clears with the async one\'s words, and cuts the last pause to what is left', () => {
    const never = fakeSyncSystem(Array.from({ length: 100 }, () => 'EBUSY'), { boundMs: 2000, pauseMs: 500 });
    assert.throws(() => removeWaitingSync('/some/folder', never.deps), (error) => {
      assert.equal(error.message, 'could not remove /some/folder: still EBUSY after 5 tries over 2000 ms (the bound is 2000 ms)');
      assert.equal(error.cause.code, 'EBUSY');
      return true;
    });
    assert.equal(never.tried.length, 5);
    const cut = fakeSyncSystem(Array.from({ length: 100 }, () => 'EPERM'), { boundMs: 1200, pauseMs: 500 });
    assert.throws(() => removeWaitingSync('/some/folder', cut.deps), /still EPERM after 4 tries over 1200 ms \(the bound is 1200 ms\)/);
    assert.deepEqual(cut.sleeps, [500, 500, 200]);
  });

  it('fails at once, with that error, on any other code or none, and does not pause', () => {
    const { deps, sleeps, tried } = fakeSyncSystem(['EACCES']);
    assert.throws(() => removeWaitingSync('/some/folder', deps), { code: 'EACCES' });
    assert.equal(tried.length, 1);
    assert.deepEqual(sleeps, []);
    const plain = { ...fakeSyncSystem([]).deps, remove: () => { throw new Error('plain'); } };
    assert.throws(() => removeWaitingSync('/some/folder', plain), { message: 'plain' });
  });

  it('pauses for real: the default pause waits on a shared buffer for the milliseconds it is given (it blocks, it does not spin or return at once)', () => {
    const waited = [];
    const real = Atomics.wait;
    Atomics.wait = (array, index, value, ms) => {
      waited.push([array instanceof Int32Array, index, value, ms]);
      return 'timed-out';
    };
    try {
      sleepSync(250);
    } finally {
      Atomics.wait = real;
    }
    assert.deepEqual(waited, [[true, 0, 0, 250]]);
  });

  it('removes a real folder with its files, and a folder that is not there', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-remove-waiting-sync-'));
    try {
      const folder = path.join(dir, 'folder');
      mkdirSync(path.join(folder, 'inner'), { recursive: true });
      writeFileSync(path.join(folder, 'inner', 'child.out'), 'x');
      removeWaitingSync(folder);
      assert.equal(existsSync(folder), false);
      removeWaitingSync(folder);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the scripts and their tests', () => {
  it('give no rmSync a retry option: it ignores them on Windows, so a removal that must wait goes through removeWaiting or removeWaitingSync', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const files = readdirSync(here).filter((name) => name.endsWith('.mjs') && name !== 'remove-waiting.test.mjs');
    assert.ok(files.length > 100, 'the scripts folder was read');
    const offending = [];
    for (const name of files) {
      readFileSync(path.join(here, name), 'utf8').split('\n').forEach((line, index) => {
        if (line.includes('rmSync(') && (line.includes('maxRetries') || line.includes('retryDelay'))) offending.push(`${name}:${index + 1}`);
      });
    }
    assert.deepEqual(offending, []);
  });
});
