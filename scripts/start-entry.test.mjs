// The Windows image's entry and the supervisor under it (Task WINSTOP, D96): `docker stop` of the Windows image must end AIM the way Ctrl+C
// ends the native start. Docker stops a Windows container with CTRL_SHUTDOWN_EVENT, which Node cannot see (libuv leaves it to Windows' default
// handler); `aim-helper.exe entry` (tools/win-helper/Entry.cs) takes it and hands the supervisor the line "stop" on stdin.
//
// The first block runs on both machines: the stop line reader, the gate (`underEntry`), the stop's code and the steps the supervisor says, on
// fake children and a fake clock. The second block is Windows only and runs the REAL entry over the real tree (start.mjs with the real helper
// beside it, the real worker, a stand-in web): CTRL_SHUTDOWN_EVENT itself cannot be raised at a process (GenerateConsoleCtrlEvent sends only
// Ctrl+C and Ctrl+Break), so Ctrl+Break, aimed at the entry's own process group on a hidden console of the launcher's (never group 0, never the
// test runner's console), drives the same path in the entry: the event, the stop line, the supervisor's orderly stop, the entry's exit code.
// The holding of the handler for the events Windows ends a process after (2, 5, 6) is proven in the helper's self-test with a fake child.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ENTRY_ENV, ENTRY_STOP, HANDLE_KILL_BOUND_MS, bufferStopSignals, childStdio, createSupervisor, endByHandleFirst, endTree, exitedWithin, stopCodeOf, underEntry, watchStopLines } from './start.mjs';
import { knownAlive, stillOurs } from './test-processes.mjs';

const { fetch } = globalThis;
const run = promisify(execFile);

describe('the supervisor under the Windows image entry (both machines)', () => {
  it('is under the entry only on win32 with AIM_HELPER_ENTRY=1: a native start and the Linux image never are', () => {
    assert.equal(ENTRY_ENV, 'AIM_HELPER_ENTRY');
    assert.equal(underEntry('win32', { AIM_HELPER_ENTRY: '1' }), true);
    assert.equal(underEntry('linux', { AIM_HELPER_ENTRY: '1' }), false);
    assert.equal(underEntry('win32', {}), false);
    assert.equal(underEntry('win32', { AIM_HELPER_ENTRY: '0' }), false);
  });

  it('counts the entry\'s stop as SIGTERM\'s (143), and the signals as before', () => {
    assert.equal(stopCodeOf(ENTRY_STOP), 143);
    assert.equal(stopCodeOf('SIGTERM'), 143);
    assert.equal(stopCodeOf('SIGINT'), 130);
  });

  it('the line "stop" is a stop, once, wherever the chunks split it; other lines are not', () => {
    const input = new PassThrough();
    const reasons = [];
    watchStopLines(input, (reason) => reasons.push(reason));
    input.write('hello\nst');
    assert.deepEqual(reasons, []);
    input.write('op\r\nstop\n');
    input.end();
    assert.deepEqual(reasons, ['the line "stop" on stdin']);
  });

  it('stdin closing is a stop (the entry is gone), and so is a stdin that fails', async () => {
    const closed = new PassThrough();
    const reasons = [];
    watchStopLines(closed, (reason) => reasons.push(reason));
    closed.end('stopping soon\n');
    await new Promise((resolve) => closed.on('end', resolve));
    assert.deepEqual(reasons, ['stdin closed: the entry is gone']);

    const broken = new PassThrough();
    const said = [];
    watchStopLines(broken, (reason) => said.push(reason));
    broken.emit('error', new Error('EPIPE'));
    assert.deepEqual(said, ['stdin failed (EPIPE): the entry is gone']);
  });

  it('a stop line that comes before the supervisor exists is held and handed over, as a signal is', () => {
    const sources = new Map();
    const stops = bufferStopSignals(['SIGINT', ENTRY_STOP], (name, fn) => sources.set(name, fn), stopCodeOf);
    sources.get(ENTRY_STOP)();
    const forwarded = [];
    assert.deepEqual(stops.attach((signal, code) => forwarded.push([signal, code])), { signal: ENTRY_STOP, code: 143 });
    sources.get(ENTRY_STOP)();
    assert.deepEqual(forwarded, [[ENTRY_STOP, 143]]);
  });

  /** A win32 supervisor on fake children and a fake clock; `stopLines` collects what `stopLog` is told. */
  function world({ withStopLog = true, platform = 'win32' } = {}) {
    let clock = 0;
    const timers = [];
    const children = [];
    const lines = [];
    const stopLines = [];
    const exits = [];
    const supervisor = createSupervisor({
      spawnChild: (argv, role) => {
        const child = Object.assign(new EventEmitter(), { argv, role, signals: [] });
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
      killAfterMs: 38_000,
      backoffMs: 1000,
      backoffMaxMs: 30_000,
      stableMs: 60_000,
      platform,
      askWorkerToStop: () => Promise.resolve(),
      ...(withStopLog ? { stopLog: (line) => stopLines.push(line) } : {}),
    });
    supervisor.start(['worker'], [['web']]);
    const advance = (ms) => {
      clock += ms;
      for (const timer of timers.filter((t) => t.live && t.at <= clock)) {
        timer.live = false;
        timer.fn();
      }
    };
    return { supervisor, children, lines, stopLines, exits, advance };
  }

  it('says each step of a stop with the time since it began: the request, its answer, each child\'s end, the exit code', async () => {
    const w = world();
    w.supervisor.forward(ENTRY_STOP, 143);
    await Promise.resolve();
    w.advance(1200);
    w.children[0].emit('exit', 0, null);
    assert.deepEqual(w.children[1].signals, ['SIGTERM'], 'the web is ended once the worker is down');
    w.advance(300);
    w.children[1].emit('exit', 1, null);
    assert.deepEqual(w.exits, [0]);
    assert.deepEqual(w.stopLines, [
      `start: stop: ${ENTRY_STOP} received; asking the worker to stop (POST /shutdown)`,
      'start: stop: the worker took the stop request (0 ms)',
      'start: stop: the worker exited with 0 (1200 ms)',
      'start: stop: the web exited with 1 (1500 ms)',
      "start: stop: every child has ended (1500 ms); letting the helper's job go, exit 0",
    ]);
    assert.deepEqual(w.lines, [], 'nothing else is said');
  });

  it('says when the kill delay runs out and what it ends', () => {
    const w = world();
    w.supervisor.forward(ENTRY_STOP, 143);
    w.advance(38_000);
    assert.ok(w.stopLines.includes('start: stop: the kill delay (38000 ms) ran out: ending 2 child(ren) by force'), w.stopLines.join('\n'));
    assert.deepEqual(w.children.map((c) => c.signals.at(-1)), ['SIGKILL', 'SIGKILL']);
  });

  it('under the entry the children get no stdin (the stop pipe is the supervisor\'s alone); elsewhere they inherit all three as before', () => {
    assert.deepEqual(childStdio(true), ['ignore', 'inherit', 'inherit']);
    assert.equal(childStdio(false), 'inherit');
  });

  /** A child as `endByHandleFirst` sees it: its handle's kill, its exit state, and the order of what was done to it. */
  function endable({ exitsOnKill }) {
    const steps = [];
    const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null });
    child.kill = (signal) => {
      steps.push(`kill ${signal}`);
      if (exitsOnKill) {
        child.signalCode = signal;
        child.emit('exit', null, signal);
      }
      return true;
    };
    return { child, steps };
  }

  it('under the entry the web is ended through its own handle first (no process created during a shutdown); the tree killer runs only if it is still there after the bound', async () => {
    const quick = endable({ exitsOnKill: true });
    await endByHandleFirst(quick.child, 'SIGTERM', { platform: 'win32', waitExit: (ms) => exitedWithin(quick.child, ms), end: () => quick.steps.push('tree') });
    assert.deepEqual(quick.steps, ['kill SIGTERM']);

    const stuck = endable({ exitsOnKill: false });
    const lines = [];
    const bounds = [];
    await endByHandleFirst(stuck.child, 'SIGTERM', {
      platform: 'win32',
      waitExit: (ms) => {
        bounds.push(ms);
        return Promise.resolve(false);
      },
      end: (child, signal, platform) => stuck.steps.push(`tree ${child.pid} ${signal} ${platform}`),
      log: (line) => lines.push(line),
    });
    assert.deepEqual(stuck.steps, ['kill SIGTERM', 'tree 4242 SIGTERM win32']);
    assert.deepEqual(bounds, [HANDLE_KILL_BOUND_MS]);
    assert.deepEqual(lines, [`start: stop: pid 4242 was still running ${HANDLE_KILL_BOUND_MS} ms after it was ended by its handle; ending its tree`]);

    const gone = endable({ exitsOnKill: true });
    gone.child.exitCode = 0;
    await endByHandleFirst(gone.child, 'SIGTERM', { platform: 'win32', waitExit: () => Promise.resolve(true), end: () => gone.steps.push('tree') });
    assert.deepEqual(gone.steps, [], 'a child that has exited is left alone: its pid may be a stranger\'s');
  });

  it('exitedWithin: true at the exit, false when the bound runs out first, true at once for a child that has exited', async () => {
    const timers = [];
    const fakeTimer = (fn, ms) => {
      const timer = { fn, ms, live: true };
      timers.push(timer);
      return timer;
    };
    const cancel = (timer) => {
      timer.live = false;
    };
    const exits = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    const soon = exitedWithin(exits, 3000, fakeTimer, cancel);
    exits.emit('exit', 0, null);
    assert.equal(await soon, true);
    assert.equal(timers[0].live, false, 'the bound is cleared');

    const stays = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    const late = exitedWithin(stays, 3000, fakeTimer, cancel);
    timers[1].fn();
    assert.equal(await late, false);
    assert.equal(stays.listenerCount('exit'), 0, 'no listener is left behind');

    assert.equal(await exitedWithin(Object.assign(new EventEmitter(), { exitCode: 1, signalCode: null }), 3000, fakeTimer, cancel), true);
  });

  for (const platform of ['win32', 'linux']) {
    it(`${platform}: without a stopLog (a native start, the Linux image) a stop says nothing new`, () => {
      const w = world({ withStopLog: false, platform });
      w.supervisor.forward('SIGINT', 130);
      w.children[0].emit('exit', 0, null);
      w.children[1].emit('exit', 0, null);
      assert.deepEqual(w.exits, [0]);
      assert.deepEqual(w.lines, []);
      assert.deepEqual(w.stopLines, []);
    });
  }
});

// ---- the real entry (Windows) ----

const BUILD = join(import.meta.dirname, 'build-win-helper.mjs');
const START = join(import.meta.dirname, 'start.mjs');
const WORKER_MAIN = join(import.meta.dirname, '..', 'apps', 'worker', 'src', 'main.ts');
const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows';
const CSC = join(process.env.WINDIR || SYSTEM_ROOT, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const SKIP = process.platform !== 'win32' ? 'Windows only: the entry is a Windows program and a console event needs a Windows console' : !existsSync(CSC) && `no C# compiler at ${CSC}`;

// The launcher: started by the test with every stdio piped and windowsHide, so it owns a hidden console of its own. It starts the program on
// that console in a NEW process group, with its own stdin/stdout/stderr handed down, prints "ctl: started <pid>", and on the line "break" on its
// stdin sends CTRL_BREAK_EVENT to that group (the program's pid): never group 0, so nothing but the program's group is reached. On the line
// "endsession" it finds the entry's OWN hidden window (class AimHelperEntry, owned by the pid it started: never another process's window, never a
// broadcast) and sends it WM_QUERYENDSESSION, then WM_ENDSESSION(TRUE), timing how long the second is held. It survives the event itself (it is
// not in the group, and its handler ignores events anyway) and exits with the program's exit code. `ctl.exe --bad-stdout <program> ...` hands the
// program a stdout handle value that is no handle (0x00FFFFFC), so the entry cannot copy it: its stop-pipe start fails and its plain start runs.
const CTL_CS = `
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
static class Ctl
{
    delegate bool Handler(uint type);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo { public int cb; public string r; public string d; public string t; public int x, y, xs, ys, xc, yc, fill; public uint flags; public short show; public short cb2; public IntPtr r2; public IntPtr input, output, error; }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInformation { public IntPtr process, thread; public int pid, tid; }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref StartupInfo si, out ProcessInformation pi);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sp, IntPtr s, IntPtr tp, out IntPtr t, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(Handler h, bool add);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);
    static IntPtr EntryWindow(uint owner) {
        for (int tries = 0; tries < 200; tries++) {
            IntPtr found = IntPtr.Zero;
            while ((found = FindWindowExW(IntPtr.Zero, found, "AimHelperEntry", null)) != IntPtr.Zero) {
                uint pid; GetWindowThreadProcessId(found, out pid);
                if (pid == owner) return found;
            }
            Thread.Sleep(50);
        }
        return IntPtr.Zero;
    }
    static void EndSession(uint owner) {
        IntPtr window = EntryWindow(owner);
        if (window == IntPtr.Zero) { Console.Error.WriteLine("ctl: no window of pid " + owner); return; }
        IntPtr answer;
        SendMessageTimeoutW(window, 0x11, IntPtr.Zero, IntPtr.Zero, 0, 10000, out answer);
        Console.Error.WriteLine("ctl: queryendsession answered " + answer.ToInt64());
        System.Diagnostics.Stopwatch held = System.Diagnostics.Stopwatch.StartNew();
        SendMessageTimeoutW(window, 0x16, new IntPtr(1), IntPtr.Zero, 0, 60000, out answer);
        Console.Error.WriteLine("ctl: endsession returned after " + held.ElapsedMilliseconds + " ms");
    }
    static bool Ignore(uint type) { return true; }
    static string Quote(string s) { return "\\"" + s.Replace("\\"", "\\\\\\"") + "\\""; }
    static IntPtr Inherit(int which) { IntPtr copy; DuplicateHandle(GetCurrentProcess(), GetStdHandle(which), GetCurrentProcess(), out copy, 0, true, 2); return copy; }
    static int Main(string[] a)
    {
        bool badStdout = a[0] == "--bad-stdout";
        if (badStdout) { string[] rest = new string[a.Length - 1]; Array.Copy(a, 1, rest, 0, rest.Length); a = rest; }
        Handler keep = Ignore;
        SetConsoleCtrlHandler(keep, true);
        StringBuilder line = new StringBuilder();
        for (int i = 0; i < a.Length; i++) { line.Append(i > 0 ? " " : "").Append(Quote(a[i])); }
        StartupInfo si = new StartupInfo();
        si.cb = Marshal.SizeOf(typeof(StartupInfo));
        si.flags = 0x100;
        si.output = badStdout ? new IntPtr(0x00FFFFFC) : Inherit(-11);
        si.error = Inherit(-12);
        ProcessInformation pi;
        if (!CreateProcessW(a[0], line, IntPtr.Zero, IntPtr.Zero, true, 0x200, IntPtr.Zero, null, ref si, out pi)) { Console.Error.WriteLine("ctl: CreateProcess failed " + Marshal.GetLastWin32Error()); return 90; }
        Console.Error.WriteLine("ctl: started " + pi.pid);
        Thread reader = new Thread(delegate () {
            string l;
            while ((l = Console.In.ReadLine()) != null) {
                if (l.Trim() == "break") { Console.Error.WriteLine("ctl: break " + (GenerateConsoleCtrlEvent(1, (uint)pi.pid) ? "sent" : "failed " + Marshal.GetLastWin32Error())); }
                if (l.Trim() == "endsession") { EndSession((uint)pi.pid); }
            }
        });
        reader.IsBackground = true;
        reader.Start();
        WaitForSingleObject(pi.process, 0xFFFFFFFF);
        uint code;
        GetExitCodeProcess(pi.process, out code);
        Console.Error.WriteLine("ctl: exited " + code);
        GC.KeepAlive(keep);
        return (int)code;
    }
}
`;

// A web stand-in: a ready file, then idle until its folder is gone (the supervisor ends it once the worker is down).
const WEB = `
import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const [marker] = process.argv.slice(2);
writeFileSync(marker + '.ready', String(process.pid));
setInterval(() => existsSync(dirname(marker)) || process.exit(0), 50);
`;

// A supervisor stand-in that never stops: it says what it reads on stdin and ignores it, so only the entry's budget can end it.
const STUBBORN = `
import { writeFileSync } from 'node:fs';
process.stdin.setEncoding('utf8').on('data', (chunk) => console.error('stubborn read: ' + chunk.trim()));
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => undefined, 1000);
`;

// A supervisor stand-in that stops slowly: on the line "stop" it says so and exits 0 after 1.5 s, so a handler that holds is seen to hold.
const GRACEFUL = `
import { writeFileSync } from 'node:fs';
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  if (!chunk.includes('stop')) return;
  console.error('graceful: the stop line');
  setTimeout(() => process.exit(0), 1500);
});
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => undefined, 1000);
`;

async function waitUntil(check, what, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25); // NOSONAR S9382: a poll
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

describe('the real aim-helper.exe entry over the real tree (Windows)', { skip: SKIP }, () => {
  let dir;
  let helperExe;
  let ctlExe;
  const started = [];

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-entry-'));
    helperExe = join(dir, 'aim-helper.exe');
    ctlExe = join(dir, 'ctl.exe');
    await writeFile(join(dir, 'ctl.cs'), CTL_CS);
    await writeFile(join(dir, 'web.mjs'), WEB);
    await writeFile(join(dir, 'stubborn.mjs'), STUBBORN);
    await writeFile(join(dir, 'graceful.mjs'), GRACEFUL);
    await run(process.execPath, [BUILD, `--out=${helperExe}`], { windowsHide: true });
    await run(CSC, ['/nologo', '/target:exe', `/out:${ctlExe}`, join(dir, 'ctl.cs')], { windowsHide: true });
  });

  after(async () => {
    // A case that failed half way leaves a tree on the launcher's hidden console: end it by the pids proven to be below the entry the launcher
    // started (a pid reused since is left alone), then the launcher.
    for (const { child, out } of started) {
      const entry = /ctl: started (\d+)/.exec(out.stderr)?.[1];
      if (entry !== undefined) await endTree(Number(entry), { platform: 'win32', grace: false, parentPid: child.pid }); // NOSONAR S9382: a cleanup, one tree at a time
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await sleep(200);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** `aim-helper.exe entry <args>` through the launcher; `entryPid()` resolves with the entry's pid, `breakIt()` sends Ctrl+Break to its group. */
  function launch(args, env) {
    const child = spawn(ctlExe, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out = { stdout: '', stderr: '' };
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      out.stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      out.stderr += chunk;
    });
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    const handle = { child, out, exited };
    started.push(handle);
    handle.entryPid = async () => {
      await waitUntil(() => /ctl: started \d+/.test(out.stderr), 'the launcher to start the entry', 15_000);
      return Number(/ctl: started (\d+)/.exec(out.stderr)[1]);
    };
    handle.breakIt = async () => {
      child.stdin.write('break\n');
      await waitUntil(() => /ctl: break /.test(out.stderr), 'the launcher to send Ctrl+Break', 10_000);
      assert.match(out.stderr, /ctl: break sent/);
    };
    return handle;
  }

  const finished = (t, ms = 90_000) => Promise.race([t.exited, sleep(ms, 'timeout', { ref: false })]);

  // The level half proves the ORDER only: the level is raised after CreateProcess, so it cannot reach the program at creation whatever Windows does
  // with a child (on this PC a child does not inherit it: measured outside the suite, a child of a 0x3FF parent reads 0x280, so a child-level check could
  // not tell the old order from the new and is not made). Whether Windows waits on the 0x3FF process at a container's shutdown is build 12's to show.
  it('hands the program\'s exit code back when nothing stops it, says (in hex) that no stop event had reached it, and raises its shutdown level (0x3FF) only after the start (Fix round 1, I2)', { timeout: 60_000 }, async () => {
    const t = launch([helperExe, 'entry', process.execPath, '-e', 'process.exit(process.env.AIM_HELPER_ENTRY === "1" ? 7 : 3)'], process.env);
    const result = await finished(t, 30_000);
    assert.deepEqual(result, { code: 7, signal: null }, t.out.stderr);
    assert.match(t.out.stderr, /aim-helper entry: \+\d+\.\d s: Windows waits .* for a service process \(WaitToKillServiceTimeout\)/);
    assert.match(t.out.stderr, /a stop reaches it as the line "stop" on its stdin/);
    assert.match(t.out.stderr, /AIM exited with 7 \(0x00000007\) and no stop event had reached this entry; this entry exits 7 \(0x00000007\)/);
    assert.doesNotMatch(t.out.stderr, /arrived/);
    assert.match(t.out.stderr, /this entry shuts down at level 0x3FF \(set after AIM was started, which keeps the default 0x280\)/);
    assert.ok(t.out.stderr.indexOf('started ') < t.out.stderr.indexOf('shuts down at level'), 'the level is raised after the start');
  });

  it('WM_QUERYENDSESSION then WM_ENDSESSION sent to the entry\'s own hidden window: the stop line, a hold until the program is down, exit 0 (Fix round 1, I3)', { timeout: 60_000 }, async () => {
    const ready = join(dir, 'graceful.ready');
    const t = launch([helperExe, 'entry', process.execPath, join(dir, 'graceful.mjs'), ready], process.env);
    await waitUntil(() => existsSync(ready), 'the stand-in to start');
    await waitUntil(() => t.out.stderr.includes('the hidden window for the end-session messages is ready'), 'the window', 10_000);
    t.child.stdin.write('endsession\n');
    const result = await finished(t, 30_000);
    assert.deepEqual(result, { code: 0, signal: null }, t.out.stderr);
    assert.match(t.out.stderr, /ctl: queryendsession answered 1/, 'the window lets the session end');
    assert.match(t.out.stderr, /WM_QUERYENDSESSION arrived: asking AIM to stop/);
    assert.match(t.out.stderr, /graceful: the stop line/);
    assert.match(t.out.stderr, /WM_ENDSESSION arrived during the stop: still waiting for AIM/);
    assert.match(t.out.stderr, /AIM exited with 0 \(0x00000000\), \d+\.\d s after the stop began; this entry exits 0/);
    const held = Number(/ctl: endsession returned after (\d+) ms/.exec(t.out.stderr)?.[1]);
    assert.ok(held >= 1000, `WM_ENDSESSION was held until the program was down (it takes 1.5 s), not answered at once: ${held} ms\n${t.out.stderr}`);
    assert.doesNotMatch(t.out.stderr, /no hidden window/);
  });

  it('Ctrl+Break at the entry: the stop line reaches the supervisor, the worker is asked and shuts down, the job is let go, exit 0 and nothing is left', { timeout: 150_000 }, async () => {
    const folder = join(dir, 'tree');
    await mkdir(join(folder, 'helper'), { recursive: true });
    await copyFile(START, join(folder, 'start.mjs'));
    const exe = join(folder, 'helper', 'aim-helper.exe');
    await copyFile(helperExe, exe);
    const cfg = join(folder, 'cfg');
    await Promise.all([mkdir(cfg), mkdir(join(folder, 'fake')), mkdir(join(folder, 'import'))]);
    const port = await freePort();
    const env = {
      ...process.env,
      AIM_AUTH: '',
      AIM_CONFIG_DIR: cfg,
      AIM_ALLOWED_ROOTS: join(folder, 'import'),
      AIM_FAKE_DEVICES: join(folder, 'fake'),
      AIM_WORKER_URL: `http://127.0.0.1:${port}`,
      AIM_HELPER_PATH: '',
      AIM_START_CMDS: JSON.stringify([[process.execPath, WORKER_MAIN], [process.execPath, join(dir, 'web.mjs'), join(folder, 'web')]]),
      HOSTNAME: undefined,
    };
    const t = launch([exe, 'entry', process.execPath, join(folder, 'start.mjs')], env);
    const entryPid = await t.entryPid();
    await waitUntil(async () => (await readFile(join(cfg, 'worker.token'), 'utf8').catch(() => '')).trim() !== '', 'the token');
    const token = (await readFile(join(cfg, 'worker.token'), 'utf8')).trim();
    await waitUntil(() => fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.ok, () => false), 'the worker to answer');
    await waitUntil(() => existsSync(join(folder, 'web.ready')), 'the web');
    const lock = JSON.parse(await readFile(join(cfg, 'aim.lock'), 'utf8'));
    const web = Number(await readFile(join(folder, 'web.ready'), 'utf8'));
    const known = knownAlive([entryPid, lock.pid, web]);
    assert.equal((await stillOurs(known)).length, known.size, 'each reads as running before the event');

    await t.breakIt();
    const result = await finished(t);
    const all = t.out.stderr + t.out.stdout;
    assert.deepEqual(result, { code: 0, signal: null }, all);
    // The path, in order, in what the container log would hold: the entry's event, the line, the supervisor's steps, its last line, the entry's exit.
    const order = [
      'aim-helper entry: +',
      'CTRL_BREAK_EVENT (1) arrived: asking AIM to stop',
      'the stop line was written',
      'start: stop: the line "stop" on stdin',
      `start: stop: ${ENTRY_STOP} received; asking the worker to stop (POST /shutdown)`,
      'start: stop: the worker exited with 0',
      'start: stop: every child has ended',
      'start: stopped, exit 0',
      'AIM exited with 0 (0x00000000),',
      'this entry exits 0',
    ];
    let at = -1;
    for (const piece of order) {
      const next = t.out.stderr.indexOf(piece, at + 1);
      assert.ok(next > at, `"${piece}" after the line before it:\n${t.out.stderr}`);
      at = next;
    }
    assert.doesNotMatch(t.out.stderr, /no hidden window/, 'the window for the end-session messages was made');
    assert.match(t.out.stderr, /this entry shuts down at level 0x3FF/);
    assert.match(t.out.stderr, /start: stop: the web was killed by SIGTERM/, 'the web was ended by its own handle (Fix round 1, I4)');
    assert.doesNotMatch(t.out.stderr, /ending its tree|could not list the processes/, 'no tree kill, no process created for it');
    assert.ok(t.out.stdout.includes('POST /shutdown received; shutting down'), `the worker was asked through its route, not signalled:\n${t.out.stdout}`);
    assert.ok(!t.out.stdout.includes('SIGBREAK received'), 'the Ctrl+Break reached the entry only: the supervisor and the worker are in a process group of their own');
    assert.equal(existsSync(join(cfg, 'aim.lock')), false, 'the lock is released');
    assert.equal(existsSync(join(cfg, '.dirty-shutdown')), false, 'no dirty marker');
    await waitUntil(async () => (await stillOurs(known)).length === 0, 'nothing left running', 10_000);
  });

  it('a worker that ignores its stop: when the kill delay runs out both children are ended by their handles, no process is created for it, and the stop ends (Fix round 2)', { timeout: 60_000 }, async () => {
    const folder = join(dir, 'stuck');
    await mkdir(join(folder, 'helper'), { recursive: true });
    await copyFile(START, join(folder, 'start.mjs'));
    await copyFile(helperExe, join(folder, 'helper', 'aim-helper.exe'));
    await mkdir(join(folder, 'cfg'));
    const env = {
      ...process.env,
      AIM_CONFIG_DIR: join(folder, 'cfg'),
      AIM_HELPER_PATH: '',
      AIM_START_KILL_AFTER_MS: '1500',
      AIM_START_CMDS: JSON.stringify([[process.execPath, join(dir, 'stubborn.mjs'), join(folder, 'worker.ready')], [process.execPath, join(dir, 'stubborn.mjs'), join(folder, 'web.ready')]]),
    };
    const t = launch([helperExe, 'entry', process.execPath, join(folder, 'start.mjs')], env);
    await waitUntil(() => existsSync(join(folder, 'worker.ready')) && existsSync(join(folder, 'web.ready')), 'the two stand-ins');
    const known = knownAlive([Number(await readFile(join(folder, 'worker.ready'), 'utf8')), Number(await readFile(join(folder, 'web.ready'), 'utf8'))]);
    await t.breakIt();
    const result = await finished(t, 30_000);
    assert.deepEqual(result, { code: 1, signal: null }, t.out.stderr);
    assert.match(t.out.stderr, /start: could not ask the worker to stop/, 'the stand-in has no token: the worker is never asked, only the kill delay ends it');
    assert.match(t.out.stderr, /start: stop: the kill delay \(1500 ms\) ran out: ending 2 child\(ren\) by force/);
    assert.match(t.out.stderr, /start: stop: the worker was killed by SIGKILL/);
    assert.match(t.out.stderr, /start: stop: the web was killed by SIGKILL/);
    assert.doesNotMatch(t.out.stderr, /ending its tree|could not list the processes/, 'both ended by their handles');
    assert.match(t.out.stderr, /start: stopped, exit 1/);
    await waitUntil(async () => (await stillOurs(known)).length === 0, 'both stand-ins gone', 10_000);
  });

  it('a stop that has not finished within the budget is CUT: the program is ended, the entry says so and exits 1', { timeout: 60_000 }, async () => {
    const ready = join(dir, 'stubborn.ready');
    const t = launch([helperExe, 'entry', process.execPath, join(dir, 'stubborn.mjs'), ready], { ...process.env, AIM_ENTRY_STOP_MS: '1500' });
    await waitUntil(() => existsSync(ready), 'the stand-in to start');
    const stubborn = knownAlive([Number(await readFile(ready, 'utf8'))]);
    await t.breakIt();
    const result = await finished(t, 30_000);
    assert.deepEqual(result, { code: 1, signal: null }, t.out.stderr);
    assert.match(t.out.stderr, /stubborn read: stop/, 'the line did arrive');
    assert.match(t.out.stderr, /CUT: AIM had not stopped 1\.5 s after the stop began; ending the supervisor/);
    assert.match(t.out.stderr, /the stop was CUT: AIM exited with 1 \(0x00000001\), \d+\.\d s after the stop began; this entry exits 1/);
    await waitUntil(async () => (await stillOurs(stubborn)).length === 0, 'the stand-in to be gone', 10_000);
  });

  it('a budget that is not a whole number of milliseconds is said and the default is used', { timeout: 60_000 }, async () => {
    const t = launch([helperExe, 'entry', process.execPath, '-e', 'process.exit(0)'], { ...process.env, AIM_ENTRY_STOP_MS: '5s' });
    const result = await finished(t, 30_000);
    assert.deepEqual(result, { code: 0, signal: null }, t.out.stderr);
    assert.match(t.out.stderr, /AIM_ENTRY_STOP_MS=5s is not a whole number of milliseconds from 1 to 3600000; using 60000/);
    assert.match(t.out.stderr, /this entry gives a stop 60000 ms/);
  });

  it('the plain-start fallback: a stop pipe that cannot be made runs the program with the entry\'s stderr (and stdin) handed down, without the entry flag, and hands its code back (Fix round 2); a program that cannot be started at all exits 1', { timeout: 60_000 }, async () => {
    const script = 'console.error("plain child: stderr reached, flag=" + (process.env.AIM_HELPER_ENTRY ?? "none")); process.exit(3)';
    const plain = launch(['--bad-stdout', helperExe, 'entry', process.execPath, '-e', script], process.env);
    assert.deepEqual(await finished(plain, 30_000), { code: 3, signal: null }, plain.out.stderr);
    assert.match(plain.out.stderr, /could not start .* with a stop pipe \(DuplicateHandle failed: .*\): starting it the plain way; a docker stop then ends AIM hard/);
    assert.match(plain.out.stderr, /the plain start goes without standard handle -11 \(DuplicateHandle failed/);
    assert.match(plain.out.stderr, /started .* without a stop pipe/);
    assert.match(plain.out.stderr, /plain child: stderr reached, flag=none/, 'the program wrote to the stderr the plain start handed down, and was not told a stop arrives on stdin');
    assert.match(plain.out.stderr, /AIM exited with 3 \(0x00000003\) and no stop event had reached this entry/);

    const t = launch([helperExe, 'entry', join(dir, 'no-such-program.exe')], process.env);
    const result = await finished(t, 30_000);
    assert.deepEqual(result, { code: 1, signal: null }, t.out.stderr);
    assert.match(t.out.stderr, /could not start .*no-such-program\.exe with a stop pipe \(CreateProcess failed: .*\): starting it the plain way; a docker stop then ends AIM hard/);
    assert.match(t.out.stderr, /could not start .*no-such-program\.exe: CreateProcess failed/);
  });
});
