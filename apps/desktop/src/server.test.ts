import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopPaths } from './paths.ts';
import { ALREADY_RUNNING_EXIT, POLL_MS, READY_TIMEOUT_MS, REQUEST_TIMEOUT_MS, ServerStartError, serverEnv, startServer } from './server.ts';
import type { ServerChild, ServerDeps, SpawnFn } from './server.ts';

const WIN_ENV = { LOCALAPPDATA: String.raw`C:\Users\José Müller\AppData\Local`, USERPROFILE: String.raw`C:\Users\José Müller` };
const WIN_KNOWN = { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` };
const WIN_AIM = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim`;
const LINUX_AIM = '/opt/AIM/resources/aim';

const winPaths = desktopPaths('win32', WIN_ENV, WIN_KNOWN);
const linuxPaths = desktopPaths('linux', { HOME: '/home/anna' }, { pictures: '/home/anna/Pictures', home: '/home/anna' });

describe('serverEnv', () => {
  const base = {
    platform: 'win32' as const,
    arch: 'x64',
    aimDir: WIN_AIM,
    paths: winPaths,
    webPort: 8000,
    workerPort: 8001,
    secret: 'ab'.repeat(32),
    env: {} as NodeJS.ProcessEnv,
  };

  it('Windows: the shell\'s whole contract, with the folders of a user folder that holds a space and a non-ASCII letter (review focus 2)', () => {
    expect(serverEnv(base)).toEqual({
      AIM_DESKTOP: '1',
      AIM_PARENT_LINK: 'stdin',
      AIM_DESKTOP_SECRET: 'ab'.repeat(32),
      PORT: '8000',
      HOSTNAME: '127.0.0.1',
      AIM_WORKER_URL: 'http://127.0.0.1:8001',
      AIM_CONFIG_DIR: String.raw`C:\Users\José Müller\AppData\Local\AIM\config`,
      AIM_IMPORT_ROOT: String.raw`C:\Users\José Müller\Pictures\AIM`,
      AIM_LOG_FILE: String.raw`C:\Users\José Müller\AppData\Local\AIM\logs\aim.log`,
      AIM_BUNDLED_TOOLS_DIR: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\tools\win32-x64`,
      AIM_HELPER_PATH: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\helper\aim-helper.exe`,
    });
  });

  it('Linux: the same, with POSIX paths, the arm64 tools folder and no helper', () => {
    const env = serverEnv({ ...base, platform: 'linux', arch: 'arm64', aimDir: LINUX_AIM, paths: linuxPaths, webPort: 8002, workerPort: 8003 });
    expect(env).toEqual({
      AIM_DESKTOP: '1',
      AIM_PARENT_LINK: 'stdin',
      AIM_DESKTOP_SECRET: 'ab'.repeat(32),
      PORT: '8002',
      HOSTNAME: '127.0.0.1',
      AIM_WORKER_URL: 'http://127.0.0.1:8003',
      AIM_CONFIG_DIR: '/home/anna/.local/share/aim/config',
      AIM_IMPORT_ROOT: '/home/anna/Pictures/AIM',
      AIM_LOG_FILE: '/home/anna/.local/share/aim/logs/aim.log',
      AIM_BUNDLED_TOOLS_DIR: '/opt/AIM/resources/aim/tools/linux-arm64',
    });
    expect(env).not.toHaveProperty('AIM_HELPER_PATH');
  });

  it('does not set AIM_ALLOWED_ROOTS: unset already means any folder in desktop mode', () => {
    expect(serverEnv(base)).not.toHaveProperty('AIM_ALLOWED_ROOTS');
  });

  it('every other variable of the shell\'s environment passes through unchanged', () => {
    const env = serverEnv({ ...base, env: { Path: String.raw`C:\Windows`, TZ: 'Europe/Berlin', AIM_ALLOWED_ROOTS: String.raw`D:\Photos`, AIM_TOOLS_DIR: String.raw`D:\Tools`, NODE_OPTIONS: '--no-warnings' } });
    expect(env).toMatchObject({ Path: String.raw`C:\Windows`, TZ: 'Europe/Berlin', AIM_ALLOWED_ROOTS: String.raw`D:\Photos`, AIM_TOOLS_DIR: String.raw`D:\Tools`, NODE_OPTIONS: '--no-warnings' });
  });

  it('does not change the environment it was given', () => {
    const given = { TZ: 'UTC', PORT: '1' };
    serverEnv({ ...base, env: given });
    expect(given).toEqual({ TZ: 'UTC', PORT: '1' });
  });

  describe('the shell\'s contract always wins', () => {
    it.each([
      ['AIM_DESKTOP', '0', '1'],
      ['AIM_PARENT_LINK', 'none', 'stdin'],
      ['AIM_DESKTOP_SECRET', 'stray-secret', 'ab'.repeat(32)],
      ['PORT', '3000', '8000'],
      ['HOSTNAME', '0.0.0.0', '127.0.0.1'],
      ['AIM_WORKER_URL', 'http://10.0.0.5:9000', 'http://127.0.0.1:8001'],
    ])('%s in the shell\'s environment (%s) is replaced', (name, stray, wanted) => {
      expect(serverEnv({ ...base, env: { [name]: stray } })[name]).toBe(wanted);
    });
  });

  describe('a folder or path the user named in the environment wins over the shell\'s default (design 6.1)', () => {
    it.each([
      ['AIM_CONFIG_DIR', String.raw`D:\Mine\config`],
      ['AIM_IMPORT_ROOT', String.raw`D:\Mine\import`],
      ['AIM_LOG_FILE', String.raw`D:\Mine\aim.log`],
      ['AIM_BUNDLED_TOOLS_DIR', String.raw`D:\Mine\tools`],
      ['AIM_HELPER_PATH', String.raw`D:\Mine\aim-helper.exe`],
    ])('%s', (name, value) => {
      const env = serverEnv({ ...base, env: { [name]: value } });
      expect(env[name]).toBe(value);
      // The others keep the shell's own value.
      for (const other of ['AIM_CONFIG_DIR', 'AIM_IMPORT_ROOT', 'AIM_LOG_FILE', 'AIM_BUNDLED_TOOLS_DIR', 'AIM_HELPER_PATH'].filter((n) => n !== name)) {
        expect(env[other]).toBe(serverEnv(base)[other]);
      }
    });

    it('an empty or blank value is no value: the shell\'s default stands', () => {
      const env = serverEnv({ ...base, env: { AIM_CONFIG_DIR: '', AIM_IMPORT_ROOT: '   ', AIM_LOG_FILE: '', AIM_BUNDLED_TOOLS_DIR: '', AIM_HELPER_PATH: ' ' } });
      expect(env).toMatchObject({
        AIM_CONFIG_DIR: winPaths.configDir,
        AIM_IMPORT_ROOT: winPaths.importRoot,
        AIM_LOG_FILE: winPaths.logFile,
      });
      expect(env.AIM_BUNDLED_TOOLS_DIR).toContain('tools');
      expect(env.AIM_HELPER_PATH).toContain('aim-helper.exe');
    });

    it('on Linux a helper path in the environment is passed through like any other variable, and the shell sets none', () => {
      const linux = { ...base, platform: 'linux' as const, aimDir: LINUX_AIM, paths: linuxPaths };
      expect(serverEnv({ ...linux, env: { AIM_HELPER_PATH: '/x/helper' } }).AIM_HELPER_PATH).toBe('/x/helper');
      expect(serverEnv(linux)).not.toHaveProperty('AIM_HELPER_PATH');
    });
  });
});

/** A fake supervisor process: an event emitter with a standard input that records what is written to it. */
class FakeChild extends EventEmitter {
  readonly written: string[] = [];
  stdinError: Error | undefined;
  readonly stdin = Object.assign(new EventEmitter(), {
    write: (chunk: string): boolean => {
      if (this.stdinError) throw this.stdinError;
      this.written.push(chunk);
      return true;
    },
  });

  /** The process ends: its exit code, or null for a signal. */
  exit(code: number | null): void {
    this.emit('exit', code, code === null ? 'SIGKILL' : null);
  }
}

/** A clock whose `sleep` only ends when the test advances it; `pending` counts the timers still armed (a leaked one is a failure). */
class FakeClock {
  private now = 0;
  private timers: { at: number; end: () => void }[] = [];
  get pending(): number {
    return this.timers.length;
  }

  readonly sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('The operation was aborted', 'AbortError'));
        return;
      }
      const timer = { at: this.now + ms, end: resolve };
      this.timers.push(timer);
      signal?.addEventListener(
        'abort',
        () => {
          this.timers = this.timers.filter((t) => t !== timer);
          reject(new DOMException('The operation was aborted', 'AbortError'));
        },
        { once: true },
      );
    });

  /** Moves time forward and ends every timer that has come due; the caller then lets the promises run. */
  advance(ms: number): void {
    this.now += ms;
    const due = this.timers.filter((t) => t.at <= this.now);
    this.timers = this.timers.filter((t) => t.at > this.now);
    for (const timer of due) timer.end();
  }
}

/** Lets every promise that can run, run (a real macrotask turn, not a wait for time to pass). */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface World {
  deps: ServerDeps;
  clock: FakeClock;
  child: FakeChild;
  spawned: { file: string; args: readonly string[]; options: Parameters<SpawnFn>[2] }[];
  fetched: string[];
  /** The statuses the health route answers, one per request; after the list the last one repeats. A string is a failed request. */
  health: (number | string)[];
}

function world(overrides: Partial<ServerDeps> = {}, platform: 'win32' | 'linux' = 'win32'): World {
  const clock = new FakeClock();
  const child = new FakeChild();
  const spawned: World['spawned'] = [];
  const fetched: string[] = [];
  const health: (number | string)[] = [200];
  let asked = 0;
  const deps: ServerDeps = {
    platform,
    aimDir: platform === 'win32' ? WIN_AIM : LINUX_AIM,
    env: { AIM_DESKTOP: '1' },
    webPort: 8000,
    spawn: (file, args, options) => {
      spawned.push({ file, args, options });
      return child as unknown as ServerChild;
    },
    fetch: (url) => {
      fetched.push(url);
      const answer = health[Math.min(asked++, health.length - 1)];
      return typeof answer === 'string' ? Promise.reject(new Error(answer)) : Promise.resolve({ status: answer });
    },
    clock,
    ...overrides,
  };
  return { deps, clock, child, spawned, fetched, health };
}

/** Settles `promise` as a value that a test can inspect without awaiting it before it is ready. */
function track<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  promise.then(
    (value) => Object.assign(state, { done: true, value }),
    (error: unknown) => Object.assign(state, { done: true, error }),
  );
  return state;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('startServer: the process', () => {
  it('Windows: starts <aim>\\node\\node.exe with <aim>\\start.mjs in <aim>, the environment given, and standard input as the only pipe', () => {
    const w = world();
    startServer(w.deps);
    expect(w.spawned).toEqual([
      {
        file: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\node\node.exe`,
        args: [String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\start.mjs`],
        options: { cwd: WIN_AIM, env: { AIM_DESKTOP: '1' }, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, detached: true },
      },
    ]);
  });

  it('Linux: starts <aim>/node/node with <aim>/start.mjs', () => {
    const w = world({}, 'linux');
    startServer(w.deps);
    expect(w.spawned[0]).toMatchObject({ file: '/opt/AIM/resources/aim/node/node', args: ['/opt/AIM/resources/aim/start.mjs'] });
    expect(w.spawned[0].options).toMatchObject({ cwd: LINUX_AIM, stdio: ['pipe', 'ignore', 'ignore'] });
  });

  it('Windows: the supervisor is detached from the shell (Node puts a child that is not in a job that ends with its parent, which would cut off a stop in order); Linux: it is not', () => {
    const win = world();
    startServer(win.deps);
    expect(win.spawned[0].options.detached).toBe(true);
    const linux = world({}, 'linux');
    startServer(linux.deps);
    expect(linux.spawned[0].options.detached).toBe(false);
  });

  it('is typed so that Node\'s own spawn, given the standard input as its only pipe, is what the shell passes in', () => {
    const real: SpawnFn = (file, args, options) => spawn(file, args, options);
    expect(typeof real).toBe('function');
  });

  it('takes the exit code 3 as the one the worker uses for "already running" (apps/worker/src/config-dir.ts)', () => {
    expect(ALREADY_RUNNING_EXIT).toBe(3);
    const source = readFileSync(new URL('../../worker/src/config-dir.ts', import.meta.url), 'utf8');
    expect(source).toContain('export const ALREADY_RUNNING_EXIT = 3;');
  });
});

describe('startServer: ready', () => {
  it('asks /api/health on the web port until it answers 200, then resolves, leaving no timer behind', async () => {
    const w = world();
    w.health.splice(0, 1, 'ECONNREFUSED', 'ECONNREFUSED', 503, 503, 200);
    const handle = startServer(w.deps);
    const ready = track(handle.ready);
    await flush();
    expect(w.fetched).toEqual(['http://127.0.0.1:8000/api/health']);
    for (let i = 0; i < 3; i++) {
      w.clock.advance(POLL_MS);
      await flush(); // NOSONAR S9382: one pause of the fake clock at a time
      expect(ready.done).toBe(false);
    }
    w.clock.advance(POLL_MS);
    await flush();
    expect(w.fetched).toHaveLength(5);
    expect(ready.done).toBe(true);
    expect(ready).not.toHaveProperty('error');
    expect(w.clock.pending).toBe(0);
    expect(w.child.written).toEqual([]);
  });

  it('is ready at once when the first request answers', async () => {
    const w = world();
    const ready = track(startServer(w.deps).ready);
    await flush();
    expect(ready.done).toBe(true);
    expect(w.clock.pending).toBe(0);
  });

  it('a request that never answers does not hold the start past its bound, and the answer is "timeout"', async () => {
    const w = world({ fetch: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
    const handle = startServer(w.deps);
    const ready = track(handle.ready);
    const exited = track(handle.exited);
    await flush();
    w.clock.advance(READY_TIMEOUT_MS - 1);
    await flush();
    expect(ready.done).toBe(false);
    w.clock.advance(1);
    await flush();
    expect(ready.error).toBeInstanceOf(ServerStartError);
    expect(ready.error).toMatchObject({ reason: 'timeout' });
    expect((ready.error as Error).message).toBe('AIM did not answer within 180 s (still running)');
    expect(w.clock.pending).toBe(0);
    // The server is still running: nothing ends it by force, the caller decides.
    expect(exited.done).toBe(false);
    expect(w.child.written).toEqual([]);
  });

  it('polls with a pause of POLL_MS between answers that are not 200, never faster', async () => {
    const w = world();
    w.health.splice(0, 1, 503);
    startServer(w.deps);
    await flush();
    await flush();
    expect(w.fetched).toHaveLength(1);
    w.clock.advance(POLL_MS - 1);
    await flush();
    expect(w.fetched).toHaveLength(1);
    w.clock.advance(1);
    await flush();
    expect(w.fetched).toHaveLength(2);
  });
});

describe('startServer: a request that hangs, and a time-out that leaves the server running', () => {
  it('cuts each health request after REQUEST_TIMEOUT_MS and asks again, so a listener that accepts and stalls does not eat the whole start', async () => {
    let calls = 0;
    const w = world({
      fetch: (_url, init) => {
        calls += 1;
        if (calls > 1) return Promise.resolve({ status: 200 });
        return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      },
    });
    const ready = track(startServer(w.deps).ready);
    await flush();
    expect(calls).toBe(1);
    w.clock.advance(REQUEST_TIMEOUT_MS - 1);
    await flush();
    expect(calls).toBe(1);
    w.clock.advance(1);
    await flush();
    expect(ready.done).toBe(false);
    w.clock.advance(POLL_MS);
    await flush();
    expect(calls).toBe(2);
    expect(ready.done).toBe(true);
    expect(ready).not.toHaveProperty('error');
    expect(w.clock.pending).toBe(0);
  });

  it('a request that answers leaves no request timer behind', async () => {
    const w = world();
    w.health.splice(0, 1, 503);
    startServer(w.deps);
    await flush();
    expect(w.clock.pending).toBe(1 + 1); // the deadline and the pause before the next ask
  });

  it('after a time-out stop() still works: it writes the line stop once and resolves with the exit code', async () => {
    const w = world({ fetch: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
    const handle = startServer(w.deps);
    const ready = track(handle.ready);
    await flush();
    w.clock.advance(READY_TIMEOUT_MS);
    await flush();
    expect(ready.error).toMatchObject({ reason: 'timeout' });
    expect(w.child.written).toEqual([]);
    const stopped = track(handle.stop());
    await flush();
    expect(w.child.written).toEqual(['stop\n']);
    expect(stopped.done).toBe(false);
    w.child.exit(0);
    await flush();
    expect(stopped).toMatchObject({ done: true, value: 0 });
    expect(w.clock.pending).toBe(0);
  });

  it('a second error event on the process is heard, not an uncaught exception', async () => {
    const w = world();
    w.health.splice(0, 1, 503);
    const handle = startServer(w.deps);
    void handle.ready.catch(() => undefined);
    w.child.emit('error', new Error('first'));
    w.child.emit('error', new Error('second'));
    expect(await handle.exited).toBe(-1);
  });
});

describe('startServer: the supervisor ends before ready', () => {
  it('rejects with the code and the reason "exited", settles exited, and leaves no timer', async () => {
    const w = world();
    w.health.splice(0, 1, 503);
    const handle = startServer(w.deps);
    const ready = track(handle.ready);
    const exited = track(handle.exited);
    await flush();
    w.child.exit(1);
    await flush();
    expect(ready.error).toBeInstanceOf(ServerStartError);
    expect(ready.error).toMatchObject({ reason: 'exited', exitCode: 1 });
    expect(exited).toMatchObject({ done: true, value: 1 });
    expect(w.clock.pending).toBe(0);
  });

  it('exit code 3 gives the reason "already-running" and says AIM is already running on this config folder (review focus 3)', async () => {
    const w = world();
    w.health.splice(0, 1, 'ECONNREFUSED');
    const handle = startServer(w.deps);
    const ready = track(handle.ready);
    await flush();
    w.child.exit(ALREADY_RUNNING_EXIT);
    await flush();
    expect(ready.error).toMatchObject({ reason: 'already-running', exitCode: 3 });
    expect((ready.error as Error).message).toBe('AIM is already running on this config folder');
    expect(await handle.exited).toBe(3);
  });

  it('a supervisor killed by a signal ends with -1, as an exit with no code', async () => {
    const w = world();
    w.health.splice(0, 1, 503);
    const handle = startServer(w.deps);
    const ready = track(handle.ready);
    await flush();
    w.child.exit(null);
    await flush();
    expect(ready.error).toMatchObject({ reason: 'exited', exitCode: -1 });
    expect(await handle.exited).toBe(-1);
  });

  it('a program that cannot be started (no such file) is "spawn-failed" and ends exited with -1', async () => {
    const w = world();
    w.health.splice(0, 1, 'ECONNREFUSED');
    const handle = startServer(w.deps);
    const ready = track(handle.ready);
    w.child.emit('error', new Error('spawn node.exe ENOENT'));
    await flush();
    expect(ready.error).toMatchObject({ reason: 'spawn-failed' });
    expect((ready.error as Error).message).toContain('ENOENT');
    expect(await handle.exited).toBe(-1);
    expect(w.clock.pending).toBe(0);
  });

  it('a spawn that throws is the same: a rejected ready and a settled exited, nothing thrown to the caller', async () => {
    const w = world({
      spawn: () => {
        throw new Error('EPERM');
      },
    });
    const handle = startServer(w.deps);
    const ready = track(handle.ready);
    await flush();
    expect(ready.error).toMatchObject({ reason: 'spawn-failed' });
    expect(await handle.exited).toBe(-1);
    expect(w.fetched).toEqual([]);
    expect(await handle.stop()).toBe(-1);
  });

  it('never leaves an unhandled rejection when nobody reads ready', async () => {
    const seen: unknown[] = [];
    const listener = (reason: unknown): void => void seen.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const w = world();
      w.health.splice(0, 1, 503);
      const handle = startServer(w.deps);
      await flush();
      w.child.exit(1);
      await handle.exited;
      await flush();
      await flush();
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(seen).toEqual([]);
  });
});

describe('startServer: stop', () => {
  it('during the start: writes the line stop once, rejects ready with "stopped", and exited settles when the supervisor ends', async () => {
    const w = world();
    w.health.splice(0, 1, 503);
    const handle = startServer(w.deps);
    const ready = track(handle.ready);
    const stopped = track(handle.stop());
    await flush();
    expect(w.child.written).toEqual(['stop\n']);
    expect(ready.error).toMatchObject({ reason: 'stopped' });
    expect(w.clock.pending).toBe(0);
    // The supervisor takes its time to stop in order; stop() waits for it, with no force.
    expect(stopped.done).toBe(false);
    w.child.exit(0);
    await flush();
    expect(stopped).toMatchObject({ done: true, value: 0 });
    expect(await handle.exited).toBe(0);
  });

  it('a supervisor that ends with its own stop code while a stop was asked is still "stopped", not a failed start', async () => {
    const w = world();
    w.health.splice(0, 1, 503);
    const handle = startServer(w.deps);
    const ready = track(handle.ready);
    void handle.stop();
    await flush();
    w.child.exit(143);
    await flush();
    expect(ready.error).toMatchObject({ reason: 'stopped' });
  });

  it('twice writes one line and gives both callers the same answer', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    const first = handle.stop();
    const second = handle.stop();
    expect(second).toBe(first);
    w.child.exit(0);
    expect(await first).toBe(0);
    expect(await handle.stop()).toBe(0);
    expect(w.child.written).toEqual(['stop\n']);
  });

  it('after the supervisor has ended writes nothing and answers with its exit code', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    w.child.exit(7);
    await handle.exited;
    expect(await handle.stop()).toBe(7);
    expect(w.child.written).toEqual([]);
  });

  it('a standard input that is already closed (EPIPE) does not throw, and stop still waits for the exit', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    w.child.stdinError = new Error('EPIPE');
    const stopped = track(handle.stop());
    await flush();
    expect(stopped.done).toBe(false);
    w.child.stdin.emit('error', new Error('EPIPE'));
    w.child.exit(0);
    await flush();
    expect(stopped).toMatchObject({ done: true, value: 0 });
  });

  it('an error event on standard input while running does not throw (a listener is always attached)', async () => {
    const w = world();
    startServer(w.deps);
    await flush();
    expect(() => w.child.stdin.emit('error', new Error('EPIPE'))).not.toThrow();
  });

  it('when ready has resolved, the supervisor dying later settles exited and nothing else', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await handle.ready;
    w.child.exit(1);
    expect(await handle.exited).toBe(1);
    expect(w.clock.pending).toBe(0);
  });
});
