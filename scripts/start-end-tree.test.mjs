// Tests for the scripts' tree killer (`endTree` and `endChild` in scripts/start.mjs, Task 187, design 5.4): the same contract as the
// worker's `endTree` in apps/worker/src/sys.ts. taskkill and the signal call are injected, so both platforms' branches run on
// both machines and nothing real is killed except in the one real case at the end, which runs on Windows only.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import process from 'node:process';
import { CIM_UTC_TICKS, childKill, descendants, endChild, endTree, listWindowsProcesses, olderThan, parseWindowsListing, pidsToEnd, runTaskkill, systemTool, WINDOWS_LISTING as WINDOWS_LISTING_TEXT } from './start.mjs';
import { parseWindowsListing as workerParse, provenDescendants } from '../apps/worker/src/sys.ts';
import { goneWithin, knownAlive, stillOurs } from './test-processes.mjs';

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

/** One listed process: `started` is its creation time (a whole number that grows). */
const proc = (pid, ppid, started, name = `p${pid}`) => ({ pid, ppid, started: String(started), name });

/** A listing in which 100 has the children 101 and 102, 101 has 103, and nothing else names them. */
const TREE = [proc(1, 0, 10), proc(100, 1, 100), proc(101, 100, 110), proc(102, 100, 120), proc(103, 101, 130), proc(200, 1, 105)];
const listing = (processes) => async () => processes;

describe('endTree on win32', () => {
  for (const grace of [true, false]) {
    it(`runs <SystemRoot>\\System32\\taskkill.exe /F with one /PID per process of the tree, deepest first, and never /T (grace ${grace})`, async () => {
      const { calls, run } = fakeTaskkill();
      const signals = [];
      await endTree(100, { platform: 'win32', grace, run, list: listing(TREE), env: { SystemRoot: 'D:\\Win' }, kill: (...args) => signals.push(args) });
      assert.deepEqual(calls, [['D:\\Win\\System32\\taskkill.exe', ['/F', '/PID', '103', '/PID', '102', '/PID', '101', '/PID', '100']]]);
      assert.ok(!calls[0][1].includes('/T'), 'a tree end that taskkill builds from the parent pids would meet a stranger');
      assert.deepEqual(signals, []);
    });
  }

  it('falls back to C:\\Windows when SystemRoot is unset or empty', async () => {
    for (const env of [{}, { SystemRoot: '' }]) {
      const { calls, run } = fakeTaskkill();
      await endTree(100, { platform: 'win32', grace: true, run, list: listing(TREE), env });
      assert.equal(calls[0][0], 'C:\\Windows\\System32\\taskkill.exe');
    }
  });

  it('leaves out a process that names a tree pid as its parent but began before it (a stranger of a reused pid, I1)', async () => {
    const { calls, run } = fakeTaskkill();
    // 999 is the system's orphan: its parent (once pid 101) ended long ago, and the pid went to the process that is 101 now.
    const withStranger = [...TREE, proc(999, 101, 50, 'MoNotificationUx.exe')];
    await endTree(100, { platform: 'win32', grace: false, run, list: listing(withStranger) });
    assert.deepEqual(calls[0][1], ['/F', '/PID', '103', '/PID', '102', '/PID', '101', '/PID', '100']);
  });

  it('ends nothing when the pid is not listed (the tree has ended by itself)', async () => {
    const { calls, run } = fakeTaskkill();
    await endTree(4444, { platform: 'win32', grace: false, run, list: listing(TREE) });
    assert.deepEqual(calls, []);
  });

  it('given a parent pid, ends the tree only when the process is that parent\u2019s child and not older than it', async () => {
    const mine = proc(50, 0, 1000, 'supervisor');
    const ok = fakeTaskkill();
    await endTree(100, { platform: 'win32', grace: false, run: ok.run, list: listing([mine, proc(100, 50, 1100)]), parentPid: 50 });
    assert.deepEqual(ok.calls[0][1], ['/F', '/PID', '100']);

    // 100 is somebody else's now (another parent): the pid of the child that ended was reused.
    const other = fakeTaskkill();
    await endTree(100, { platform: 'win32', grace: false, run: other.run, list: listing([mine, proc(100, 7, 1100), proc(7, 0, 5)]), parentPid: 50 });
    assert.deepEqual(other.calls, []);

    // 100 names 50 as its parent but began before 50: the parent pid is a reused one too.
    const older = fakeTaskkill();
    await endTree(100, { platform: 'win32', grace: false, run: older.run, list: listing([mine, proc(100, 50, 900)]), parentPid: 50 });
    assert.deepEqual(older.calls, []);
  });

  it('ends only the pid itself, with a warning, when the listing fails', async () => {
    const { calls, run } = fakeTaskkill();
    const warnings = [];
    await endTree(100, {
      platform: 'win32',
      grace: false,
      run,
      list: () => Promise.reject(new Error('powershell timed out')),
      warn: (m) => warnings.push(m),
    });
    assert.deepEqual(calls[0][1], ['/F', '/PID', '100']);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('powershell timed out'), warnings[0]);
  });

  it('takes a pid that is already gone (exit 128) as the tree having ended by itself: no warning', async () => {
    const warnings = [];
    await endTree(100, { platform: 'win32', grace: false, run: fakeTaskkill({ code: 128, stderr: 'not found' }).run, list: listing(TREE), warn: (m) => warnings.push(m) });
    assert.deepEqual(warnings, []);
  });

  it('logs any other failure once and still resolves', async () => {
    const refused = [];
    await endTree(100, { platform: 'win32', grace: false, run: fakeTaskkill({ code: 1, stderr: 'ERROR: Access is denied.\n' }).run, list: listing(TREE), warn: (m) => refused.push(m) });
    assert.equal(refused.length, 1);
    assert.ok(refused[0].includes('Access is denied'), refused[0]);

    const thrown = [];
    await endTree(100, { platform: 'win32', grace: false, run: fakeTaskkill(new Error('spawn ENOENT')).run, list: listing(TREE), warn: (m) => thrown.push(m) });
    assert.equal(thrown.length, 1);
    assert.ok(thrown[0].includes('spawn ENOENT'), thrown[0]);
  });
});

describe('pidsToEnd', () => {
  it('is empty for an unlisted pid and the root alone for a process with no children', () => {
    assert.deepEqual(pidsToEnd(TREE, 4444), []);
    assert.deepEqual(pidsToEnd(TREE, 200), [200]);
  });

  it('lists the tree deepest first', () => {
    assert.deepEqual(pidsToEnd(TREE, 100), [103, 102, 101, 100]);
  });
});
describe('the scripts and the worker prove a descendant by the same rule (apps/worker/src/sys.ts provenDescendants)', () => {
  // The rule lives twice (start.mjs is copied alone and cannot import the worker's TypeScript); these cases hold the two to one answer.
  const cases = [
    ['a plain tree', TREE, 100],
    ['a leaf', TREE, 200],
    ['a stranger that names a reused parent pid (older than it)', [proc(100, 1, 100), proc(101, 100, 110), proc(102, 100, 50), proc(103, 102, 120)], 100],
    ['a grandchild older than its own parent', [proc(100, 1, 100), proc(101, 100, 110), proc(103, 101, 105)], 100],
    ['children that began at the very moment of their parent', [proc(100, 1, 100), proc(101, 100, 100)], 100],
    ['a listing past 2^53 ticks', [proc(100, 1, '9007199254740993'), proc(101, 100, '9007199254740992'), proc(102, 100, '9007199254740994')], 100],
    ['a cycle of parent pids', [proc(100, 101, 100), proc(101, 100, 110)], 100],
  ];
  for (const [name, list, root] of cases) {
    it(`gives one answer for ${name}`, () => {
      const here = descendants(list, root, { proven: true }).slice(1).map((p) => p.pid);
      const there = provenDescendants(list, { pid: root, started: list.find((p) => p.pid === root).started });
      assert.deepEqual(there.toSorted((a, b) => a - b), here.toSorted((a, b) => a - b));
    });
  }
});

describe('a process whose creation time cannot be read is not proven (the scripts and the worker agree)', () => {
  // The listing prints an empty time for a date PowerShell could not read. Both parsers KEEP such a line (the worker's with an empty `started`, so it can
  // name what is left running); the rule is in the proof: a process (or a parent) with no readable time is never ended as a descendant and never proof for a child. A process that cannot be proven below a tool
  // may be a stranger that names its pid: ending it is the harm, leaving it running the lesser one.
  const text = ['1,0,10,system', '100,1,100,root', '101,100,,child-unreadable', '102,100,120,child-ok', '103,101,130,under-unreadable', '104,102,,under-ok-unreadable'].join('\n');

  it('gives one answer for a child with an empty time, and for what is below it', () => {
    const here = descendants(parseWindowsListing(text), 100, { proven: true }).slice(1).map((p) => p.pid);
    const there = provenDescendants(workerParse(text), { pid: 100, started: '100' });
    assert.deepEqual(here, [102]);
    assert.deepEqual(there, [102]);
    const unreadable = workerParse(text).find((p) => p.pid === 101);
    assert.equal(unreadable?.started, '', 'the worker lists the unreadable one, with an empty time');
    assert.ok(!there.includes(101) && !there.includes(103), 'and neither ends it nor takes it as proof for what is below it');
  });

  it('ends a root whose own time cannot be read alone (the supervisor holds it and checked its parent pid): nothing below it is proven, as with the worker’s tool whose time cannot be read', () => {
    const list = parseWindowsListing('1,0,10,system\n100,1,,root\n101,100,120,child');
    assert.deepEqual(pidsToEnd(list, 100, 1), [100]);
    const worker = workerParse(['1,0,10,system', '100,1,,root', '101,100,120,child'].join(String.fromCodePoint(10)));
    assert.equal(worker.find((p) => p.pid === 100)?.started, '', 'the worker keeps it with an empty time');
    assert.deepEqual(provenDescendants(worker, { pid: 100, started: '' }), [], 'and has no proof for anything below a root whose time is unread');
  });
});

describe('what is left running because its creation time cannot be read is said, once per stop', () => {
  const stopOf = async (rows, parentPid) => {
    const { calls, run } = fakeTaskkill();
    const warnings = [];
    await endTree(100, { platform: 'win32', grace: false, parentPid, run, list: async () => parseWindowsListing(rows.join('\n')), env: { SystemRoot: 'D:\\Win' }, warn: (line) => warnings.push(line) });
    return { calls, warnings };
  };

  it('a grandchild without a time: the root and the proven are ended, the grandchild and what is below it are named in one warning', async () => {
    const { calls, warnings } = await stopOf(['1,0,10,system', '100,1,100,root', '101,100,110,child', '102,101,,grandchild.exe', '103,102,130,below-it'], 1);
    assert.deepEqual(calls[0][1], ['/F', '/PID', '101', '/PID', '100']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /left running.*creation time.*could not be read.*102 \(grandchild\.exe\), 103 \(below-it\)/);
    assert.ok(!warnings[0].includes('101 ('), 'the proven child is not named');
  });

  it('a root without a time: the root is ended alone and what is below it is named', async () => {
    const { calls, warnings } = await stopOf(['1,0,10,system', '100,1,,root', '101,100,120,child.exe', '102,101,130,grandchild.exe'], 1);
    assert.deepEqual(calls[0][1], ['/F', '/PID', '100']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /101 \(child\.exe\), 102 \(grandchild\.exe\)/);
  });

  it('says nothing when every process below the root is proven, or when nothing is ended because the pid was reused', async () => {
    assert.deepEqual((await stopOf(['1,0,10,system', '100,1,100,root', '101,100,110,child'], 1)).warnings, []);
    const reused = await stopOf(['1,0,10,system', '100,555,100,root', '101,100,,child'], 1); // 100 does not have the supervisor as its parent: nothing is ended
    assert.deepEqual([reused.calls.length, reused.warnings], [0, []]);
  });

  it('endChild hands the sink on', async () => {
    const seen = [];
    await endChild({ pid: 100, exitCode: null, signalCode: null }, 'SIGKILL', 'win32', async (pid, options) => void seen.push(options), { warn: () => undefined });
    assert.equal(typeof seen[0].warn, 'function');
    assert.equal(seen[0].parentPid, process.pid);
  });
});

describe('the creation time is read in UTC (m6)', () => {
  it('the listing is Windows PowerShell\'s Get-WmiObject over the raw CIM date, converted by CIM_UTC_TICKS (the CIM cmdlets drop the offset)', () => {
    assert.match(WINDOWS_LISTING_TEXT, /^Get-WmiObject Win32_Process/);
    assert.ok(WINDOWS_LISTING_TEXT.includes(CIM_UTC_TICKS));
    assert.ok(!WINDOWS_LISTING_TEXT.includes('.CreationDate.Ticks'), 'no local-time ticks');
  });

  it('in the hour the clocks repeat, a child started after the step back is NOT older than its parent in UTC ticks, so it stays in the tree', () => {
    // parent 01:50 summer time (-240), child 01:10 winter time (-300): the child began 20 minutes AFTER the parent, and its local clock reads 40 minutes before it.
    const localTicks = (hhmm) => BigInt(Date.UTC(2026, 10, 1, Number(hhmm.slice(0, 2)), Number(hhmm.slice(2)))) * 10_000n;
    const parentLocal = localTicks('0150');
    const childLocal = localTicks('0110');
    assert.ok(olderThan({ started: String(childLocal) }, { started: String(parentLocal) }), 'read in local time the child looks older than its parent (the defect)');
    const utc = (hhmm, offsetMinutes) => String(localTicks(hhmm) - BigInt(offsetMinutes) * 600_000_000n);
    const list = [
      { pid: 10, ppid: 1, started: utc('0150', -240), name: 'supervisor' },
      { pid: 11, ppid: 10, started: utc('0110', -300), name: 'web' },
    ];
    assert.deepEqual(pidsToEnd(list, 10, undefined), [11, 10]);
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
  it("does not hand the desktop window's secret to the program it starts (design 6.4: no other process may hold it)", async () => {
    process.env.AIM_DESKTOP_SECRET = 'ab'.repeat(32);
    try {
      const seen = await runTaskkill(process.execPath, ['-e', 'console.error("secret=" + (process.env.AIM_DESKTOP_SECRET ?? "none")); console.error("path=" + (process.env.PATH ? "kept" : "lost"))']);
      assert.ok(seen.stderr.includes('secret=none'), seen.stderr);
      assert.ok(seen.stderr.includes('path=kept'), seen.stderr);
    } finally {
      delete process.env.AIM_DESKTOP_SECRET;
    }
  });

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
    // The child is the supervisor's own: its tree is ended only while the pid is still a child of this process.
    assert.deepEqual(ended, [[99, { platform: 'win32', grace: false, parentPid: process.pid }]]);
    assert.deepEqual(c.signals, []);
  });

  it('on win32 leaves a child that has already exited alone: its pid is free and may be a stranger’s now', async () => {
    for (const gone of [{ exitCode: 0 }, { exitCode: 1 }, { signalCode: 'SIGKILL' }]) {
      const c = { ...child(99), ...gone };
      const ended = [];
      await endChild(c, 'SIGTERM', 'win32', (pid, opts) => ended.push([pid, opts]));
      assert.deepEqual(ended, [], JSON.stringify(gone));
      assert.deepEqual(c.signals, []);
    }
    // A child that is still running reports null for both, as Node does.
    const running = { ...child(99), exitCode: null, signalCode: null };
    const ended = [];
    await endChild(running, 'SIGTERM', 'win32', (pid, opts) => ended.push([pid, opts]));
    assert.equal(ended.length, 1);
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

describe('endTree for real', { skip: process.platform !== 'win32' && 'Windows only: taskkill' }, () => {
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
      assert.deepEqual(await goneWithin(known, 20_000), [], 'the grandchild is not left running');
    } finally {
      // A failing helper (PowerShell stalled) must not hide the assertion that brought the test here, nor skip the parent's end.
      try {
        if ((await stillOurs(known)).length > 0) process.kill(grandchild);
      } catch (e) {
        console.error(`cleanup: could not check the grandchild: ${e.message}`);
      }
      parent.kill();
    }
  });

  it('converts the raw CIM dates of the repeated hour to UTC ticks that put the later process later, with the real PowerShell (m6)', { timeout: 30_000 }, async () => {
    const run = promisify(execFile);
    const convert = async (raw) => {
      const { stdout } = await run(systemTool(process.env, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `$s='${raw}'; ${CIM_UTC_TICKS}; $t`], { encoding: 'utf8', windowsHide: true });
      return BigInt(stdout.trim());
    };
    const parent = await convert('20261101015000.000000-240');
    const child = await convert('20261101011000.000000-300');
    assert.equal(child - parent, 20n * 600_000_000n, 'twenty minutes later, whatever the local clock read');
  });

  it('a process the test started that is NOT in the stopped tree survives the stop, and a pid claimed with the wrong parent ends nothing (m7)', { timeout: 60_000 }, async () => {
    const sleeper = 'setTimeout(() => {}, 60000)';
    const tree = spawn(process.execPath, ['-e', 'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" }); console.log(c.pid); setTimeout(() => {}, 60000)'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const stranger = spawn(process.execPath, ['-e', sleeper], { stdio: 'ignore' });
    const grandchild = await new Promise((resolve) => tree.stdout.once('data', (chunk) => resolve(Number(String(chunk)))));
    const known = knownAlive([grandchild, stranger.pid, tree.pid]);
    try {
      assert.deepEqual((await stillOurs(known)).toSorted((a, b) => a - b), [grandchild, stranger.pid, tree.pid].toSorted((a, b) => a - b));
      // the tree's real parent is this process: claiming the stranger as its parent says the pid was reused, so nothing is ended
      await endTree(tree.pid, { platform: 'win32', grace: false, parentPid: stranger.pid });
      assert.deepEqual((await stillOurs(known)).length, 3, 'nothing was ended for a pid with another parent');
      // the real stop: the tree goes, the process beside it stays
      const gone = new Promise((resolve) => tree.once('exit', resolve));
      await endTree(tree.pid, { platform: 'win32', grace: false, parentPid: process.pid });
      await gone;
      assert.deepEqual(await goneWithin(knownAlive([grandchild, tree.pid]), 20_000), []);
      assert.deepEqual(await stillOurs(knownAlive([stranger.pid])), [stranger.pid], 'the stranger beside the tree is still running');
    } finally {
      try {
        if ((await stillOurs(knownAlive([stranger.pid]))).length > 0) process.kill(stranger.pid);
        if ((await stillOurs(knownAlive([grandchild]))).length > 0) process.kill(grandchild);
      } catch (e) {
        console.error(`cleanup: could not check the processes of the stranger case: ${e.message}`);
      }
      tree.kill();
    }
  });

  it('lists this process with its parent and a creation time, from PowerShell', { timeout: 30_000 }, async () => {
    const me = (await listWindowsProcesses(process.env)).find((p) => p.pid === process.pid);
    assert.ok(me, 'this process is in the listing');
    assert.equal(me.ppid, process.ppid);
    assert.match(me.started, /^\d+$/);
  });
});

describe('childKill: the kill the supervisor gives a child', () => {
  const running = () => ({ pid: 42, exitCode: null, signalCode: null, kill: () => undefined });
  // A tree killer that says one of its warnings through the `warn` it is handed (the real one says "could not list the processes" when WMI is stopping).
  const endWarning = async (pid, options) => {
    options.warn(`start: could not list the processes (x); ending only pid ${pid}`);
  };

  for (const [link, platform] of [[true, 'win32'], [false, 'win32']]) {
    it(`on ${platform}${link ? ' under the link' : ''} the tree killer's warnings go to the supervisor's log (the shell ignores the supervisor's standard error)`, async () => {
      const lines = [];
      const kill = childKill({ ending: running(), platform, link, waitExit: () => Promise.resolve(false), log: (line) => lines.push(line), end: endWarning });
      await kill('SIGTERM');
      assert.ok(lines.includes('start: could not list the processes (x); ending only pid 42'), lines.join('\n'));
    });
  }

  it('off Windows the signal goes to the child itself and no tree is ended', () => {
    const signals = [];
    const child = { ...running(), kill: (signal) => signals.push(signal) };
    const lines = [];
    childKill({ ending: child, platform: 'linux', link: true, waitExit: () => Promise.resolve(false), log: (line) => lines.push(line), end: endWarning })('SIGTERM');
    assert.deepEqual(signals, ['SIGTERM']);
    assert.deepEqual(lines, []);
  });
});
