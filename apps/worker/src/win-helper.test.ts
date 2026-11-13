import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { HelperError, WinHelper, appDirOf, helperPath, helperPathOf, spawnHelper, startOwnHelper } from './win-helper.ts';
import type { HelperChild, WinHelperDeps } from './win-helper.ts';

const FAKE = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'fake-win-helper.mjs');

let dir: string;
let helpers: WinHelper[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-win-helper-'));
  helpers = [];
});

afterEach(async () => {
  for (const h of helpers) await h.stop().catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

/** Timers the test fires by hand, so no test waits on the clock (R501). */
function manualTimers() {
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  return {
    timers,
    timer: (fn: () => void, ms: number) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    fire(ms: number) {
      for (const t of timers.filter((x) => x.ms === ms && !x.cancelled)) {
        t.cancelled = true;
        t.fn();
      }
    },
  };
}

function spawnFake(...extra: string[]): HelperChild {
  return spawn(process.execPath, [FAKE, ...extra], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

interface Harness {
  helper: WinHelper;
  logFile: string;
  reports: string[];
  logs: string[];
  spawned: number;
  clock: { value: number };
  timers: ReturnType<typeof manualTimers>;
}

/** Starts a WinHelper on the fake; `perSpawn(n)` gives the nth process its extra arguments. */
async function start(
  perSpawn: (n: number) => string[] = () => [],
  extra: Partial<WinHelperDeps> = {},
): Promise<Harness> {
  const logFile = path.join(dir, 'requests.log');
  const reports: string[] = [];
  const logs: string[] = [];
  const clock = { value: 1_000 };
  const timers = manualTimers();
  const h: Harness = { helper: undefined as unknown as WinHelper, logFile, reports, logs, spawned: 0, clock, timers };
  h.helper = await WinHelper.start({
    path: FAKE,
    spawn: () => {
      h.spawned += 1;
      return spawnFake(`--log=${logFile}`, ...perSpawn(h.spawned));
    },
    log: (line) => logs.push(line),
    report: (message) => reports.push(message),
    now: () => clock.value,
    timer: timers.timer,
    // The device helper's rule; the job helper of app.ts has none (see the 'never' tests).
    restart: 'once-a-minute',
    ...extra,
  });
  helpers.push(h.helper);
  return h;
}

async function requestsSeen(logFile: string): Promise<Array<{ id: number; cmd: string; [k: string]: unknown }>> {
  const text = await readFile(logFile, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as { id: number; cmd: string });
}

describe('helperPath', () => {
  it('is <appDir>/helper/aim-helper.exe', () => {
    expect(helperPath(path.join(dir, 'aim'))).toBe(path.join(dir, 'aim', 'helper', 'aim-helper.exe'));
  });

  it('is AIM_HELPER_PATH when that is set, whatever the folder', () => {
    expect(helperPathOf(path.join(dir, 'aim'), { AIM_HELPER_PATH: path.join(dir, 'x', 'h.exe') })).toBe(path.join(dir, 'x', 'h.exe'));
    expect(helperPathOf(path.join(dir, 'aim'), { AIM_HELPER_PATH: '' })).toBe(helperPath(path.join(dir, 'aim')));
    expect(helperPathOf(path.join(dir, 'aim'), {})).toBe(helperPath(path.join(dir, 'aim')));
  });
});

describe('appDirOf', () => {
  it('is the folder that holds worker/ for the bundled entry worker/dist/main.mjs', () => {
    expect(appDirOf(path.join(dir, 'aim', 'worker', 'dist'))).toBe(path.join(dir, 'aim'));
    expect(helperPath(appDirOf(path.join(dir, 'aim', 'worker', 'dist')))).toBe(path.join(dir, 'aim', 'helper', 'aim-helper.exe'));
  });

  it('is apps/worker for the source entry apps/worker/src/main.ts, which has no helper', () => {
    expect(appDirOf(path.join(dir, 'repo', 'apps', 'worker', 'src'))).toBe(path.join(dir, 'repo', 'apps', 'worker'));
  });

  it('is the folder above the entry folder for any other layout, and not fooled by a dist folder outside worker/', () => {
    expect(appDirOf(path.join(dir, 'x', 'dist'))).toBe(path.join(dir, 'x'));
    expect(appDirOf(path.join(dir, 'x', 'worker'))).toBe(path.join(dir, 'x'));
  });
});

describe('WinHelper', { timeout: 20_000 }, () => {
  it('spawnHelper starts a program with three pipes', async () => {
    const child = spawnHelper(process.execPath, [FAKE]);
    // Piped, never inherited: an inherited stream would keep the helper on the worker's console, where a Ctrl+C would reach it.
    expect([child.stdin, child.stdout, child.stderr].every((stream) => stream !== null)).toBe(true);
    const out = new Promise<string>((resolve) => child.stdout.once('data', (d: Buffer) => resolve(d.toString())));
    child.stdin.write('{"id":1,"cmd":"hello"}\n');
    expect(JSON.parse(await out)).toMatchObject({ id: 1, ok: true });
    child.stdin.end();
  });

  it('starts on hello and knows the commands the helper lists', async () => {
    const { helper } = await start();
    expect(helper.has('job.adopt')).toBe(true);
    expect(helper.has('volume.eject')).toBe(false);
    expect(helper.version).toBe('fake-1');
  });

  it('runs onReady with a send bound to the new process before any request of the caller', async () => {
    const { helper, logFile } = await start(undefined, {
      onReady: async (send) => {
        await send('job.adopt', { pid: 4242 });
      },
    });
    await helper.request('echo', { value: 1 });
    const seen = await requestsSeen(logFile);
    expect(seen.map((r) => r.cmd)).toEqual(['hello', 'job.adopt', 'echo']);
    expect(seen[1]).toMatchObject({ pid: 4242 });
  });

  it('answers each request with its own reply, in whatever order the helper finishes them', async () => {
    const { helper } = await start();
    const parked = helper.request<{ tag: string }>('park', { tag: 'a' });
    const echoed = await helper.request<{ value: string }>('echo', { value: 'later' });
    expect(echoed.value).toBe('later');
    const released = await helper.request<{ unparked: string }>('unpark', { tag: 'a' });
    expect(released.unparked).toBe('a');
    expect((await parked).tag).toBe('a');
  });

  it('numbers its requests in the order they are sent', async () => {
    const { helper, logFile } = await start();
    await Promise.all([helper.request('echo', { value: 1 }), helper.request('echo', { value: 2 }), helper.request('echo', { value: 3 })]);
    const seen = await requestsSeen(logFile);
    expect(seen.map((r) => r.id)).toEqual([1, 2, 3, 4]);
    expect(seen.slice(1).map((r) => r.value)).toEqual([1, 2, 3]);
  });

  it('rejects an unknown command with its code and message, and the helper goes on', async () => {
    const { helper } = await start();
    const error = await helper.request('no.such').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HelperError);
    expect(error).toMatchObject({ code: 'UNKNOWN_COMMAND', message: expect.stringContaining('no.such') });
    expect((await helper.request<{ value: number }>('echo', { value: 7 })).value).toBe(7);
  });

  it('rejects with the code the helper gave', async () => {
    const { helper } = await start();
    await expect(helper.request('fail', { code: 'NOT_FOUND' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('hands event lines of a request to onEvent and takes only the final line for the reply', async () => {
    const { helper } = await start();
    const events: unknown[] = [];
    const reply = await helper.request<{ count: number }>('events', { n: 3 }, { onEvent: (e) => events.push(e) });
    expect(reply.count).toBe(3);
    expect(events).toEqual([
      { id: 2, event: 'file', n: 1 },
      { id: 2, event: 'file', n: 2 },
      { id: 2, event: 'file', n: 3 },
    ]);
  });

  it('drops event lines when the request has no onEvent', async () => {
    const { helper } = await start();
    expect((await helper.request<{ count: number }>('events', { n: 2 })).count).toBe(2);
  });

  it('rejects a request whose signal aborts, and ignores the late reply', async () => {
    const { helper } = await start();
    const controller = new AbortController();
    const parked = helper.request('park', { tag: 'x' }, { signal: controller.signal });
    controller.abort();
    await expect(parked).rejects.toMatchObject({ code: 'ABORTED' });
    // The helper's late answer to the parked request finds no one waiting; the next request still gets its own.
    await helper.request('unpark', { tag: 'x' });
    expect((await helper.request<{ value: number }>('echo', { value: 9 })).value).toBe(9);
  });

  it('rejects at once for a signal that is already aborted', async () => {
    const { helper, logFile } = await start();
    const controller = new AbortController();
    controller.abort();
    await expect(helper.request('echo', {}, { signal: controller.signal })).rejects.toMatchObject({ code: 'ABORTED' });
    expect((await requestsSeen(logFile)).map((r) => r.cmd)).toEqual(['hello']);
  });

  it('rejects with TIMEOUT when the timer fires, and clears the timer when the reply comes first', async () => {
    const { helper, timers } = await start();
    const slow = helper.request('park', { tag: 'slow' }, { timeoutMs: 1234 });
    timers.fire(1234);
    await expect(slow).rejects.toMatchObject({ code: 'TIMEOUT' });
    await helper.request('echo', { value: 1 }, { timeoutMs: 777 });
    expect(timers.timers.filter((t) => t.ms === 777).every((t) => t.cancelled)).toBe(true);
  });

  it('rejects the request a dying helper held, restarts the helper once and sends onReady again', async () => {
    const { helper, logFile, reports, logs } = await start(undefined, {
      onReady: async (send) => {
        await send('job.adopt', { pid: 11 });
      },
    });
    const dying = helper.request('die');
    await expect(dying).rejects.toMatchObject({ code: 'HELPER_DIED' });
    // The next request waits for the restart, then runs on the new process.
    expect((await helper.request<{ value: number }>('echo', { value: 5 })).value).toBe(5);
    const seen = await requestsSeen(logFile);
    expect(seen.map((r) => r.cmd)).toEqual(['hello', 'job.adopt', 'die', 'hello', 'job.adopt', 'echo']);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatch(/restarted/);
    expect(reports[0]).not.toMatch(/tools|import/);
    expect(logs.some((l) => l.includes('restarted'))).toBe(true);
    expect(helper.has('job.adopt')).toBe(true);
  });

  it('restarts nothing by default: a death leaves the helper down, with no respawn and no report', async () => {
    const h = await start(undefined, { restart: 'never' });
    await expect(h.helper.request('die')).rejects.toMatchObject({ code: 'HELPER_DIED' });
    await expect(h.helper.request('echo', {})).rejects.toMatchObject({ code: 'HELPER_UNAVAILABLE' });
    expect(h.spawned).toBe(1);
    expect(h.reports).toEqual([]);
    expect(h.helper.has('job.adopt')).toBe(false);
    expect(h.logs.some((l) => l.includes('not restarted'))).toBe(true);
  });

  it('does not restart when no rule is given', async () => {
    const logFile = path.join(dir, 'no-rule.log');
    let spawned = 0;
    const helper = await WinHelper.start({
      path: FAKE,
      spawn: () => {
        spawned += 1;
        return spawnFake(`--log=${logFile}`);
      },
      log: () => {},
    });
    helpers.push(helper);
    await expect(helper.request('die')).rejects.toMatchObject({ code: 'HELPER_DIED' });
    await expect(helper.request('echo', {})).rejects.toMatchObject({ code: 'HELPER_UNAVAILABLE' });
    expect(spawned).toBe(1);
  });

  it('does not restart a second death within the minute: the helper is down and its requests reject', async () => {
    const h = await start();
    await expect(h.helper.request('die')).rejects.toMatchObject({ code: 'HELPER_DIED' });
    await expect(h.helper.request('die')).rejects.toMatchObject({ code: 'HELPER_DIED' });
    const error = await h.helper.request('echo', { value: 1 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'HELPER_UNAVAILABLE' });
    expect(h.helper.has('job.adopt')).toBe(false);
    expect(h.spawned).toBe(2);
    expect(h.reports).toHaveLength(2);
    expect(h.reports[1]).toMatch(/not restarted/);
  });

  it('restarts again once the minute has passed', async () => {
    const h = await start();
    await expect(h.helper.request('die')).rejects.toMatchObject({ code: 'HELPER_DIED' });
    h.clock.value += 60_001;
    await expect(h.helper.request('die')).rejects.toMatchObject({ code: 'HELPER_DIED' });
    expect((await h.helper.request<{ value: number }>('echo', { value: 2 })).value).toBe(2);
    expect(h.spawned).toBe(3);
  });

  it('goes down, with one report, when the restart itself fails', async () => {
    const h = await start((n) => (n === 1 ? [] : ['--exit-on-start']));
    await expect(h.helper.request('die')).rejects.toMatchObject({ code: 'HELPER_DIED' });
    await expect(h.helper.request('echo', {})).rejects.toMatchObject({ code: 'HELPER_UNAVAILABLE' });
    expect(h.reports).toHaveLength(1);
    expect(h.reports[0]).toMatch(/could not be restarted/);
  });

  it('fails to start when the helper exits before it answers hello', async () => {
    const reports: string[] = [];
    await expect(
      WinHelper.start({ path: FAKE, spawn: () => spawnFake('--exit-on-start'), log: () => {}, report: (m) => reports.push(m) }),
    ).rejects.toMatchObject({ code: 'HELPER_DIED' });
  });

  it('fails to start when spawn throws or the process cannot be started', async () => {
    await expect(
      WinHelper.start({
        path: 'C:\\no\\such\\aim-helper.exe',
        spawn: () => {
          throw new Error('spawn EACCES');
        },
        log: () => {},
      }),
    ).rejects.toThrow('spawn EACCES');
    await expect(
      WinHelper.start({
        path: path.join(dir, 'nothing-here.exe'),
        spawn: (file) => spawn(file, [], { stdio: ['pipe', 'pipe', 'pipe'] }),
        log: () => {},
      }),
    ).rejects.toThrow(/ENOENT/);
  });

  it('fails to start, and ends the process, when onReady fails', async () => {
    let child: HelperChild | undefined;
    await expect(
      WinHelper.start({
        path: FAKE,
        spawn: () => (child = spawnFake()),
        log: () => {},
        onReady: async (send) => {
          await send('job.adopt', { pid: -1 });
        },
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await vi.waitFor(() => expect(child?.exitCode ?? child?.signalCode).not.toBeNull());
  });

  it('fails to start when hello does not answer in time', async () => {
    const timers = manualTimers();
    const silent = new PassThrough();
    const fake = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: silent,
      stderr: new PassThrough(),
      kill: () => true,
    }) as unknown as HelperChild;
    const started = WinHelper.start({ path: 'x', spawn: () => fake, log: () => {}, timer: timers.timer, startTimeoutMs: 4321 });
    started.catch(() => {});
    timers.fire(4321);
    await expect(started).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('stop() asks the helper to release the job, closes its stdin, and restarts nothing', async () => {
    const h = await start();
    await h.helper.stop();
    const seen = await requestsSeen(h.logFile);
    expect(seen.map((r) => r.cmd)).toEqual(['hello', 'job.release']);
    expect(h.spawned).toBe(1);
    expect(h.reports).toEqual([]);
    expect(h.helper.has('job.adopt')).toBe(false);
    await expect(h.helper.request('echo', {})).rejects.toMatchObject({ code: 'HELPER_UNAVAILABLE' });
    await h.helper.stop(); // idempotent
  });

  it('stop() logs that the worker will be ended with the helper when job.release fails, and still closes the helper', async () => {
    const h = await start(() => ['--fail-release']);
    await h.helper.stop();
    expect((await requestsSeen(h.logFile)).map((r) => r.cmd)).toEqual(['hello', 'job.release']);
    expect(h.logs.some((l) => l.includes('job.release failed') && l.includes('ended when the helper exits'))).toBe(true);
  });

  it('stop() leaves out job.release for a helper that does not list it', async () => {
    const h = await start(() => ['--no-release']);
    await h.helper.stop();
    expect((await requestsSeen(h.logFile)).map((r) => r.cmd)).toEqual(['hello']);
  });

  it('stop() kills a helper that ignores the closed stdin once the wait is up', async () => {
    const timers = manualTimers();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const killed: string[] = [];
    const fake = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr: new PassThrough(),
      kill: () => {
        killed.push('kill');
        fake.emit('close', null, 'SIGTERM');
        return true;
      },
    });
    stdin.on('data', (chunk: Buffer) => {
      const request = JSON.parse(chunk.toString()) as { id: number; cmd: string };
      if (request.cmd === 'hello') stdout.write(`${JSON.stringify({ id: request.id, ok: true, version: '1', commands: ['hello'] })}\n`);
    });
    const helper = await WinHelper.start({ path: 'x', spawn: () => fake as unknown as HelperChild, log: () => {}, timer: timers.timer, stopTimeoutMs: 999 });
    const stopping = helper.stop();
    await vi.waitFor(() => expect(timers.timers.some((t) => t.ms === 999 && !t.cancelled)).toBe(true));
    timers.fire(999);
    await stopping;
    expect(killed).toEqual(['kill']);
  });
});

describe('startOwnHelper', () => {
  it.each(['aim-helper.exe', './aim-helper.exe', path.join('..', 'x', 'aim-helper.exe')])(
    'refuses %s, a path that is not absolute, with one report and no process',
    async (file) => {
      const reports: string[] = [];
      let spawned = 0;
      const helper = await startOwnHelper({
        file,
        exists: () => true,
        spawn: () => {
          spawned += 1;
          return spawnFake();
        },
        log: () => {},
        report: (m) => reports.push(m),
      });
      expect(helper).toBeUndefined();
      expect(spawned).toBe(0);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain('must be an absolute path');
      expect(reports[0]).toContain(file);
    },
  );

  it('starts an absolute path and adopts the pid it is given, and does not restart it', async () => {
    const logFile = path.join(dir, 'own.log');
    let spawned = 0;
    const helper = await startOwnHelper({
      file: FAKE,
      pid: 4321,
      spawn: () => {
        spawned += 1;
        return spawnFake(`--log=${logFile}`);
      },
      log: () => {},
      report: () => {},
    });
    expect(helper).toBeDefined();
    helpers.push(helper!);
    expect((await requestsSeen(logFile)).map((r) => [r.cmd, r.pid])).toEqual([['hello', undefined], ['job.adopt', 4321]]);
    await expect(helper!.request('die')).rejects.toMatchObject({ code: 'HELPER_DIED' });
    expect(spawned).toBe(1);
  });
});

describe('WinHelper framing', { timeout: 20_000 }, () => {
  /** A child whose stdout the test writes by hand. */
  function scripted() {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: () => true }) as unknown as HelperChild;
    // A closed stdin ends this helper, as it does the real one.
    stdin.on('end', () => child.emit('close', 0, null));
    const received: Array<{ id: number; cmd: string }> = [];
    let buffered = '';
    stdin.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      let at = buffered.indexOf('\n');
      while (at >= 0) {
        received.push(JSON.parse(buffered.slice(0, at)) as { id: number; cmd: string });
        buffered = buffered.slice(at + 1);
        at = buffered.indexOf('\n');
      }
    });
    return { child, stdout, stderr, received };
  }

  it('reads a line split across chunks, a multi-byte character split inside a chunk, and skips noise', async () => {
    const s = scripted();
    const logs: string[] = [];
    const started = WinHelper.start({ path: 'x', spawn: () => s.child, log: (l) => logs.push(l) });
    await vi.waitFor(() => expect(s.received).toHaveLength(1));
    s.stdout.write('this is not json\n');
    const hello = Buffer.from(`${JSON.stringify({ id: 1, ok: true, version: 'é', commands: ['hello', 'say'] })}\n`, 'utf8');
    const cut = hello.indexOf(0xc3) + 1; // inside the two bytes of "é"
    s.stdout.write(hello.subarray(0, cut));
    s.stdout.write(hello.subarray(cut));
    const helper = await started;
    helpers.push(helper);
    expect(helper.version).toBe('é');
    expect(logs.some((l) => l.includes('not json'))).toBe(true);
    const said = helper.request<{ text: string }>('say');
    await vi.waitFor(() => expect(s.received).toHaveLength(2));
    // An `ok` reply, a reply for an id no one waits for, a reply with id null, and a line that is no object.
    s.stdout.write('[1,2]\n');
    s.stdout.write(`${JSON.stringify({ id: null, ok: false, code: 'BAD_REQUEST', message: 'x' })}\n`);
    s.stdout.write(`${JSON.stringify({ id: 99, ok: true })}\n`);
    s.stdout.write(`${JSON.stringify({ id: 2, ok: true, text: 'ça va' })}\n`);
    expect((await said).text).toBe('ça va');
  });

  it('copies the helper’s stderr into the log', async () => {
    const s = scripted();
    const logs: string[] = [];
    const started = WinHelper.start({ path: 'x', spawn: () => s.child, log: (l) => logs.push(l) });
    await vi.waitFor(() => expect(s.received).toHaveLength(1));
    s.stderr.write('something went wrong\nand again\n');
    s.stdout.write(`${JSON.stringify({ id: 1, ok: true, version: '1', commands: [] })}\n`);
    helpers.push(await started);
    await vi.waitFor(() => expect(logs.filter((l) => l.includes('something went wrong'))).toHaveLength(1));
    expect(logs.some((l) => l.includes('and again'))).toBe(true);
  });
});
