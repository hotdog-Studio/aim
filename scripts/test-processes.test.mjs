// The process identity the script tests use instead of a bare `process.kill(pid, 0)` (R1109): the logic with an injected Windows reader on
// every platform, and one real case per platform that starts a process, ends it and sees it gone. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { describe, it } from 'node:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CIM_UTC_TICKS } from './start.mjs';
import { ANNOUNCE_SOURCE, createdAt, goneWithin, isPid, isRunningPosix, knownAlive, knownAliveWhenWritten, parseReadyJson, parseReadyObject, parseReadyPid, parseReadyPort, READ_TIMEOUT_MS, readReady, readScript, readWindows, readyJson, readyObject, readyPid, readyPort, stillOurs } from './test-processes.mjs';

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

  it('gives PowerShell a bounded time: a stalled CIM service must not hang the test run or tools:fetch for ever (M7)', async () => {
    const calls = [];
    const answer = await readWindows([7], 'powershell.exe', async (file, args, options) => {
      calls.push({ file, options });
      return { stdout: '7 1000\n' };
    });
    assert.equal(answer, '7 1000\n');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.timeout, READ_TIMEOUT_MS);
    assert.ok(READ_TIMEOUT_MS > 0 && READ_TIMEOUT_MS <= 60_000, `${READ_TIMEOUT_MS}`);
  });
});

describe('the creation time is read as UTC, by the same conversion as the supervisor’s process list (scripts/start.mjs)', () => {
  it('asks PowerShell with CIM_UTC_TICKS over the raw CIM date, never a local DateTime', async () => {
    const scripts = [];
    await readWindows([7, 9], 'powershell.exe', async (file, args) => {
      scripts.push(args.at(-1));
      return { stdout: '' };
    });
    assert.equal(scripts.length, 1);
    assert.ok(scripts[0].includes(CIM_UTC_TICKS), 'the shared conversion is in the script');
    assert.ok(scripts[0].includes('Get-WmiObject Win32_Process -Filter "ProcessId=7 OR ProcessId=9"'), scripts[0]);
    assert.ok(!/Get-CimInstance|DateTimeOffset/.test(scripts[0]), 'no local-time reader');
    assert.equal(scripts[0], readScript('ProcessId=7 OR ProcessId=9'));
  });

  it('turns the UTC ticks into epoch milliseconds (the epoch is 621355968000000000 ticks from year 1; the real reader is checked against a real process below)', () => {
    const script = readScript('ProcessId=1');
    assert.ok(script.includes('621355968000000000'), script);
    assert.ok(script.includes('/ 10000'), script);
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

describe('goneWithin: "gone" after a tree end is waited for, within a bound, by identity (fix round 4, N-1)', () => {
  /** A clock that moves only when the poll waits, and a reader that answers from a list (the last answer repeats). */
  const scripted = (answers) => {
    let now = 0;
    const asked = [];
    const waits = [];
    return {
      asked,
      waits,
      seams: {
        every: 25,
        still: async (known) => {
          asked.push([...known.keys()]);
          return answers[Math.min(asked.length - 1, answers.length - 1)];
        },
        wait: async (ms) => {
          waits.push(ms);
          now += ms;
        },
        clock: () => now,
      },
    };
  };
  const known = knownAlive([66, 88]);

  it('answers [] at once when nothing is left, without waiting', async () => {
    const s = scripted([[]]);
    assert.deepEqual(await goneWithin(known, 5000, s.seams), []);
    assert.deepEqual([s.asked.length, s.waits], [1, []]);
    assert.deepEqual(s.asked[0], [66, 88], 'asks about the pids it was given');
  });

  it('answers [] once the processes have gone, a few polls later, waiting `every` ms between asks', async () => {
    const s = scripted([[66, 88], [88], [88], []]);
    assert.deepEqual(await goneWithin(known, 5000, s.seams), []);
    assert.deepEqual([s.asked.length, s.waits], [4, [25, 25, 25]]);
  });

  it('fails at the deadline naming the pids still running, and not before it', async () => {
    const s = scripted([[66, 88]]);
    await assert.rejects(goneWithin(known, 100, s.seams), { message: 'still running 100 ms after the end: 66, 88' });
    assert.deepEqual(s.waits, [25, 25, 25, 25], 'the last answer is the one read at the deadline');
    assert.equal(s.asked.length, 5);
  });

  it('with a real clock, a process that has ended is gone at once', { timeout: 20_000 }, async () => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const mine = knownAlive([child.pid]);
    await exited;
    assert.deepEqual(await goneWithin(mine, 2000), []);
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

/** What is not a pid: the `Number('')` of an empty ready file, the process groups `kill` takes for 0 and a negative number, and what a bad parse gives. */
const NOT_PIDS = [0, -1, -4242, Number.NaN, 1.5, Infinity, '4242', '', undefined, null];
/** Seams of `isRunningPosix` that fail the test when the system is asked: they capture nothing, so they are made once. */
const failIfAsked = () => assert.fail('the system was asked');
const failIfRead = () => assert.fail('/proc was read');
const shown = (value) => (typeof value === 'string' ? JSON.stringify(value) : String(value));

describe('a pid is a whole number above 0, and nothing else is waited on', () => {
  it('isPid says so', () => {
    assert.deepEqual([1, 4242, 2_147_483_000].map(isPid), [true, true, true]);
    assert.deepEqual(NOT_PIDS.map(isPid), NOT_PIDS.map(() => false));
  });

  it('knownAlive refuses each non-pid at once, with a sentence that names it, and keeps a real list as it was', () => {
    for (const bad of NOT_PIDS) {
      assert.throws(() => knownAlive([4242, bad]), (error) => error instanceof TypeError && error.message.includes('knownAlive was given') && error.message.includes('not a pid') && error.message.includes(shown(bad)), shown(bad));
    }
    assert.deepEqual([...knownAlive([4, 8], 1000)], [[4, 1000], [8, 1000]]);
  });

  it('knownAliveWhenWritten refuses them too, whatever the file says', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aim-procs-'));
    try {
      const file = join(dir, 'a.ready');
      await writeFile(file, '');
      assert.throws(() => knownAliveWhenWritten([Number('')], file), /knownAlive was given 0, which is not a pid/);
      assert.throws(() => knownAliveWhenWritten([4, -1], file), /-1, which is not a pid/);
      assert.deepEqual([...knownAliveWhenWritten([4], file).keys()], [4]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('isRunningPosix never asks the system about a non-pid: pid 0 and the negative pids address process groups', () => {
    for (const bad of NOT_PIDS) assert.equal(isRunningPosix(bad, { kill: failIfAsked, read: failIfRead }), false, shown(bad));
  });

  it('createdAt off Windows finds no process for a non-pid (and so goneWithin never waits for one)', async () => {
    assert.deepEqual([...(await createdAt([0, -1, Number.NaN], { platform: 'linux' }))], []);
  });

  it('on this machine, the real kill is not asked for pid 0 either (it answers for the caller’s own process group)', () => {
    assert.equal(isRunningPosix(0), false);
    assert.equal(isRunningPosix(-1), false);
    assert.equal(isRunningPosix(process.pid), true);
  });
});

describe('readyPid: the pid a ready file holds, once it holds one (a stand-in creates the file and then writes it)', () => {
  /** A reader that answers from a list, the last answer repeating (an Error in the list is thrown), and a clock that moves only when the poll waits. */
  const scripted = (answers) => {
    let now = 0;
    const asked = [];
    const waits = [];
    return {
      asked,
      waits,
      seams: {
        every: 25,
        read: async (file) => {
          asked.push(file);
          const answer = answers[Math.min(asked.length - 1, answers.length - 1)];
          if (answer instanceof Error) throw answer;
          return answer;
        },
        wait: async (ms) => {
          waits.push(ms);
          now += ms;
        },
        clock: () => now,
      },
    };
  };

  it('answers an empty file with the pid it holds a few asks later, and never with 0', async () => {
    const s = scripted(['', '', '4242']);
    assert.equal(await readyPid('w.ready', 5000, s.seams), 4242);
    assert.deepEqual([s.asked.length, s.waits], [3, [25, 25]]);
  });

  it('answers a pid with a trailing newline, and at once when the pid is already there', async () => {
    const s = scripted(['4242\n']);
    assert.equal(await readyPid('w.ready', 5000, s.seams), 4242);
    assert.deepEqual([s.asked.length, s.waits], [1, []]);
  });

  it('waits for a file that does not exist yet as for an empty one', async () => {
    const s = scripted([Object.assign(new Error('no such file'), { code: 'ENOENT' }), '7']);
    assert.equal(await readyPid('w.ready', 5000, s.seams), 7);
    assert.equal(s.asked.length, 2);
  });

  it('throws at the deadline naming the file and what it held, for a file that never gets its pid', async () => {
    const s = scripted(['']);
    await assert.rejects(readyPid('/x/w.ready', 100, s.seams), { message: '/x/w.ready did not hold what it should 100 ms after it was first asked for; it held ""' });
    assert.deepEqual(s.waits, [25, 25, 25, 25], 'the last answer is the one read at the deadline');
    assert.equal(s.asked.length, 5);
  });

  it('keeps asking about what is not a whole positive number, and says what it held at the end', async () => {
    for (const held of ['0', '-1', 'NaN', '1.5', '12abc', ' ', '1e3', '0x10']) {
      const s = scripted([held]);
      await assert.rejects(readyPid('w.ready', 50, s.seams), { message: `w.ready did not hold what it should 50 ms after it was first asked for; it held ${JSON.stringify(held)}` });
      assert.ok(s.asked.length > 1, `${held} was asked about again`);
    }
  });

  it('says that nothing was readable when the file never could be read', async () => {
    const s = scripted([Object.assign(new Error('no such file'), { code: 'ENOENT' })]);
    await assert.rejects(readyPid('w.ready', 50, s.seams), /w\.ready did not hold .* it held nothing readable \(ENOENT\)/);
  });

  it('parseReadyPid answers a pid or undefined', () => {
    assert.deepEqual(['4242', '4242\n', ' 7 '].map(parseReadyPid), [4242, 4242, 7]);
    assert.deepEqual(['', '0', '-3', '1.5', 'x', '99999999999999999999'].map(parseReadyPid), [undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it('reads a real file with the real reader', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aim-procs-'));
    try {
      const file = join(dir, 'a.ready');
      await writeFile(file, String(process.pid));
      assert.equal(await readyPid(file), process.pid);
      await writeFile(file, '');
      await assert.rejects(readyPid(file, 0), (error) => error.message.includes(file) && error.message.includes('it held ""'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('readyJson: the object a ready file holds as JSON, once it is whole and has a pid', () => {
  it('waits out a partial write and an object with no pid', async () => {
    const answers = ['', '{"pid":42', '{"cwd":"x"}', '{"pid":0}', '{"pid":4242,"cwd":"x"}'];
    let at = 0;
    // The clock never moves: a bound that has not passed, so it asks until the last answer.
    const seams = { every: 1, read: async () => answers[at++], wait: async () => undefined, clock: () => 0 };
    assert.deepEqual(await readyJson('web.ready', 5000, seams), { pid: 4242, cwd: 'x' });
    assert.equal(at, 5);
  });

  it('parseReadyJson answers the object or undefined', () => {
    assert.deepEqual(parseReadyJson('{"pid":3,"grandchild":9}'), { pid: 3, grandchild: 9 });
    for (const text of ['', 'null', '[]', '{"pid":-1}', '{"pid":"3"}', '{"pid":', '3']) assert.equal(parseReadyJson(text), undefined, text);
  });

  it('hands back every field the stand-in wrote with the pid (the stub of web-entry writes its working folder too), whole', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aim-procs-'));
    try {
      const file = join(dir, 'ready');
      await writeFile(file, JSON.stringify({ pid: process.pid, cwd: dir }));
      assert.deepEqual(await readyJson(file), { pid: process.pid, cwd: dir });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('readyObject waits for a whole JSON object: a file that is created and not yet written, or cut short, is not one', async () => {
    const answers = ['', '{"names":["A",', 'null', '[]', '3', '{"names":["A"],"argv":[]}'];
    let at = 0;
    const seams = { every: 1, read: async () => answers[at++], wait: async () => undefined, clock: () => 0 };
    assert.deepEqual(await readyObject('d.env', 5000, seams), { names: ['A'], argv: [] });
    assert.equal(at, 6);
    assert.deepEqual(parseReadyObject('{}'), {});
    for (const text of ['', ' ', '{', 'null', '[]', '"x"', '3']) assert.equal(parseReadyObject(text), undefined, text);
  });

  it('readyPort waits for a whole port: an empty file, 0 and a number over 65535 are not one', async () => {
    const answers = ['', '0', '65536', '-5', '80.5', '51234\n'];
    let at = 0;
    const seams = { every: 1, read: async () => answers[at++], wait: async () => undefined, clock: () => 0 };
    assert.equal(await readyPort('web.port', 5000, seams), 51_234);
    assert.equal(at, 6);
    assert.deepEqual(['1', '65535', ' 8080\n'].map(parseReadyPort), [1, 65_535, 8080]);
    assert.equal(parseReadyPort(''), undefined);
  });

  it('readReady hands back whatever its own judge accepts, and a rejecting judge makes it throw at the bound', async () => {
    let now = 0;
    const seams = {
      every: 10,
      read: async () => 'abc',
      wait: async (ms) => {
        now += ms;
      },
      clock: () => now,
    };
    assert.equal(await readReady('f', (text) => text.toUpperCase(), 50, seams), 'ABC');
    await assert.rejects(readReady('f', () => undefined, 50, seams), /f did not hold what it should 50 ms.*"abc"/);
  });
});

describe('ANNOUNCE_SOURCE: a stand-in’s ready file appears with its content in it', () => {
  it('writes the file whole, leaves nothing else behind, and replaces an earlier one', { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aim-procs-'));
    try {
      const file = join(dir, 'w.ready');
      const script = join(dir, 'announce.mjs');
      await writeFile(script, `${ANNOUNCE_SOURCE}\nannounce(process.argv[2], process.argv[3]);\n`);
      for (const text of ['1111', '22222']) {
        const child = spawn(process.execPath, [script, file, text], { stdio: 'ignore' });
        const code = await new Promise((resolve) => child.once('exit', resolve));
        assert.equal(code, 0);
        assert.equal(await readFile(file, 'utf8'), text);
        assert.deepEqual(await readdir(dir), ['announce.mjs', 'w.ready'], 'no part file is left');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ANNOUNCE_SOURCE: a move that is refused falls back to writing the file itself (Windows, a reader holding the old file)', () => {
  it('the file holds the new text, the old one is replaced, and no part file is left', { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aim-procs-'));
    try {
      const file = join(dir, 'w.ready');
      const script = join(dir, 'announce.mjs');
      // The third parameter of `announce` is the move: here one that is refused, as Windows refuses it while a reader holds the file.
      await writeFile(script, `${ANNOUNCE_SOURCE}\nannounce(process.argv[2], process.argv[3], () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });\n`);
      await writeFile(file, 'old');
      const child = spawn(process.execPath, [script, file, '4242'], { stdio: 'ignore' });
      assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 0);
      assert.equal(await readFile(file, 'utf8'), '4242');
      assert.deepEqual(await readdir(dir), ['announce.mjs', 'w.ready'], 'the part file is removed');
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
