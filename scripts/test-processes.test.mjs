// The process identity the script tests use instead of a bare `process.kill(pid, 0)` (R1109): the logic with an injected Windows reader on
// every platform, and one real case per platform that starts a process, ends it and sees it gone. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { describe, it } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createdAt, isRunningPosix, knownAlive, knownAliveWhenWritten, readWindows, stillOurs } from './test-processes.mjs';

/** A Windows reader over a table: the creation time (ms) each pid has "now". */
const table = (rows) => ({ platform: 'win32', read: async () => Object.entries(rows).map(([pid, ms]) => `${pid} ${ms}`).join('\r\n') });

describe('createdAt and stillOurs with a Windows reader', () => {
  it('reads the pid and creation time lines, ignoring anything else the shell prints', async () => {
    const options = { platform: 'win32', read: async () => 'WARNING: slow\r\n4 100\r\n\r\n 8 200 \r\nnot a row\r\n' };
    assert.deepEqual([...(await createdAt([4, 8, 9], options))], [[4, 100], [8, 200]]);
  });

  it('keeps a process created before the moment it was known alive, and one created at that moment', async () => {
    const known = knownAlive([4, 8], 1000);
    assert.deepEqual(await stillOurs(known, table({ 4: 900, 8: 1000 })), [4, 8]);
  });

  it('does not count a pid a later process took: created after the moment the first was known alive', async () => {
    const known = knownAlive([4, 8], 1000);
    assert.deepEqual(await stillOurs(known, table({ 4: 900, 8: 1001 })), [4]);
  });

  it('does not count a pid that is gone, and judges each pid by its own moment', async () => {
    const known = new Map([[4, 1000], [8, 5000]]);
    assert.deepEqual(await stillOurs(known, table({ 8: 4999 })), [8]);
    assert.deepEqual(await stillOurs(known, table({ 4: 1500, 8: 4999 })), [8]);
    assert.deepEqual(await stillOurs(known, table({})), []);
  });

  it('asks nobody about an empty list', async () => {
    const options = { platform: 'win32', read: async () => assert.fail('the reader was asked') };
    assert.deepEqual([...(await createdAt([], options))], []);
    assert.deepEqual(await stillOurs(new Map(), options), []);
  });
});

describe('readWindows asks the PowerShell it is given (the command locates it from the system directory the loader reports, not from SystemRoot)', () => {
  it('starts that file: a path that is not there fails naming it', async () => {
    await assert.rejects(readWindows([1], String.raw`C:\no-such-folder\powershell.exe`), /no-such-folder/);
  });
});

describe('createdAt and stillOurs off Windows keep the pid alone', () => {
  it('finds this process and not a pid nothing has', async () => {
    const options = { platform: 'linux' };
    assert.deepEqual([...(await createdAt([process.pid, 2_147_483_000], options))], [[process.pid, 0]]);
    assert.deepEqual(await stillOurs(knownAlive([process.pid, 2_147_483_000]), options), [process.pid]);
  });
});

describe('a process that has exited but is not yet reaped (a zombie, state Z) is not running (fix round 3)', () => {
  const stat = (state) => `4242 (node) ${state} 1 4242 4242 0 -1 4194304`;
  it('is judged by the state field of /proc/<pid>/stat, whatever the process is named', () => {
    assert.equal(isRunningPosix(4242, { kill: () => undefined, read: () => stat('Z') }), false);
    assert.equal(isRunningPosix(4242, { kill: () => undefined, read: () => stat('X') }), false);
    assert.equal(isRunningPosix(4242, { kill: () => undefined, read: () => stat('S') }), true);
    assert.equal(isRunningPosix(4242, { kill: () => undefined, read: () => '4242 (a b) Z) Z 1 2' }), false, 'a name with brackets and spaces');
  });
  it('is not running when the pid does not exist, and running when /proc cannot be read (no /proc: the pid alone)', () => {
    assert.equal(isRunningPosix(4242, { kill: () => { throw new Error('ESRCH'); }, read: () => stat('S') }), false);
    assert.equal(isRunningPosix(4242, { kill: () => undefined, read: () => { throw new Error('ENOENT'); } }), true);
  });
});

describe('knownAliveWhenWritten', () => {
  it('records the moment a file was written, so a process is judged by what it was when it wrote it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aim-procs-'));
    try {
      const file = join(dir, 'a.ready');
      await writeFile(file, '1');
      const known = knownAliveWhenWritten([4], file);
      const written = known.get(4);
      assert.ok(Math.abs(written - Date.now()) < 60_000, `${written}`);
      assert.deepEqual(await stillOurs(known, table({ 4: Math.floor(written) })), [4]);
      assert.deepEqual(await stillOurs(known, table({ 4: Math.floor(written) + 1 })), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('a real process, on this platform', () => {
  it('is ours while it runs and not once it has ended, and a process created later is not it', { timeout: 20_000 }, async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      const known = knownAlive([child.pid]);
      assert.deepEqual(await stillOurs(known), [child.pid]);
      // The same pid "known alive" before this process existed is not this process, on Windows; off it the pid alone is kept.
      if (process.platform === 'win32') assert.deepEqual(await stillOurs(knownAlive([child.pid], Date.now() - 600_000)), []);
      child.kill();
      await exited;
      assert.deepEqual(await stillOurs(known), []);
    } finally {
      child.kill();
    }
  });
});
