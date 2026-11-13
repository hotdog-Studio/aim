// Tests for scripts/tools-run.mjs (Task W3-fetch fix round 1): where Windows' own programs are, found without trusting an environment variable,
// and the installer run whose timeout ends the whole process tree it started, by the pid it spawned (never by image name). The tree tests
// start real Node child processes that start a grandchild; the portable ones end them with an injected `endTree`, the Windows one with the
// real `taskkill /PID <pid> /T /F` through scripts/start.mjs. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setImmediate } from 'node:timers';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { knownAlive, stillOurs } from './test-processes.mjs';
import { endTree } from './start.mjs';
import { runInstaller, systemDirectory, systemDirectoryFrom } from './tools-run.mjs';

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aim-run-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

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
    fire: () => pending.filter((t) => t.live).forEach((t) => t.fn()),
  };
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

describe('runInstaller: one process, a timeout that ends its whole tree (fix round 1)', () => {
  it('resolves with the exit code of a program that finishes, and never ends anything', async () => {
    const ended = [];
    const timers = fakeTimers();
    const result = await runInstaller(process.execPath, ['-e', 'process.exit(3)'], { timeoutMs: 1000, timers, endTree: async (pid) => ended.push(pid) });
    assert.equal(result.status, 3);
    assert.equal(result.error, undefined);
    assert.deepEqual(ended, []);
    assert.ok(timers.pending.every((t) => !t.live), 'the timer is cleared');
  });

  it('reports a program that cannot start (no throw)', async () => {
    const result = await runInstaller(path.join(dir, 'does-not-exist.exe'), [], { timeoutMs: 1000, timers: fakeTimers(), endTree: async () => undefined });
    assert.equal(result.status, null);
    assert.match(result.error.message, /ENOENT|not found|spawn/i);
  });

  it('on the timeout ends the tree of the process it spawned (once, by that pid), and resolves with ETIMEDOUT and ended: true; the child and its grandchild are gone', async () => {
    const file = path.join(dir, 'pids.json');
    const timers = fakeTimers();
    const calls = [];
    let pids;
    const endBoth = async (pid) => {
      calls.push(pid);
      process.kill(pids.grandchild);
      process.kill(pid);
    };
    const running = runInstaller(process.execPath, ['-e', parentCode(file)], { timeoutMs: 600_000, timers, endTree: endBoth });
    pids = await pidsWritten(file);
    const known = knownAlive([pids.child, pids.grandchild]);
    timers.fire();
    const result = await running;
    assert.equal(result.error.code, 'ETIMEDOUT');
    assert.equal(result.ended, true);
    assert.deepEqual(calls, [pids.child], 'the pid the command spawned, once');
    assert.deepEqual(await stillOurs(known), [], 'neither the child nor the grandchild is left');
  });

  it('with the real taskkill /T the tree of the spawned process ends by its pid', { skip: process.platform === 'win32' ? false : 'Windows only: taskkill /T is the Windows way to end a tree' }, async () => {
    const file = path.join(dir, 'pids-real.json');
    const timers = fakeTimers();
    const sysDir = systemDirectory();
    const end = (pid) => endTree(pid, { platform: 'win32', env: { SystemRoot: path.win32.dirname(sysDir) } });
    const running = runInstaller(process.execPath, ['-e', parentCode(file)], { timeoutMs: 600_000, timers, endTree: end });
    const pids = await pidsWritten(file);
    const known = knownAlive([pids.child, pids.grandchild]);
    timers.fire();
    const result = await running;
    assert.equal(result.error.code, 'ETIMEDOUT');
    assert.deepEqual(await stillOurs(known), []);
  });
});
