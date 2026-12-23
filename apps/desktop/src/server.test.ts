import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopPaths } from './paths.ts';
import { ALREADY_RUNNING_EXIT, POLL_MS, effectiveConfigDir, effectiveLogFile, isFullPath, overrideProblem, withoutBadOverrides, READY_TIMEOUT_MS, REQUEST_TIMEOUT_MS, STOP_WAIT_MARGIN_MS, STOP_WAIT_MS, SUPERVISOR_STOP_BOUND_MS, ServerStartError, serverEnv, serverNodePath, startServer } from './server.ts';
import type { ServerChild, ServerDeps, SpawnFn } from './server.ts';
import type { StatusLine } from './status-lines.ts';

const WIN_ENV = { LOCALAPPDATA: String.raw`C:\Users\José Müller\AppData\Local`, USERPROFILE: String.raw`C:\Users\José Müller` };
const WIN_KNOWN = { pictures: String.raw`C:\Users\José Müller\Pictures`, home: String.raw`C:\Users\José Müller` };
const WIN_AIM = String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim`;

const winPaths = desktopPaths('win32', WIN_ENV, WIN_KNOWN);

const LINUX_AIM = '/home/José Müller/Téléchargements/AIM apps/resources/aim';
const linuxPaths = desktopPaths('linux', { HOME: '/home/José Müller' }, { pictures: '/home/José Müller/Bilder', home: '/home/José Müller' });

describe('effectiveConfigDir is the folder serverEnv gives the worker', () => {
  it.each([[{ AIM_CONFIG_DIR: 'D:/mine/config' }], [{ AIM_CONFIG_DIR: '' }], [{ AIM_CONFIG_DIR: '  ' }], [{}]])('for the environment %j', (env) => {
    const given = serverEnv({ platform: 'win32', arch: 'x64', aimDir: WIN_AIM, paths: winPaths, webPort: 8000, workerPort: 8001, secret: 'ab'.repeat(32), env });
    expect(effectiveConfigDir(env, winPaths.configDir)).toBe(given.AIM_CONFIG_DIR);
  });
});

describe('effectiveLogFile is the file serverEnv gives the worker', () => {
  it.each([[{ AIM_LOG_FILE: 'D:/mine/aim.log' }], [{ AIM_LOG_FILE: '' }], [{ AIM_LOG_FILE: '  ' }], [{}]])('for the environment %j', (env) => {
    const given = serverEnv({ platform: 'win32', arch: 'x64', aimDir: WIN_AIM, paths: winPaths, webPort: 8000, workerPort: 8001, secret: 'ab'.repeat(32), env });
    expect(effectiveLogFile(env, winPaths.logFile)).toBe(given.AIM_LOG_FILE);
  });
});

describe('an override of a folder or a file must be a full path', () => {
  const NAMES = ['AIM_CONFIG_DIR', 'AIM_IMPORT_ROOT', 'AIM_LOG_FILE', 'AIM_BUNDLED_TOOLS_DIR', 'AIM_HELPER_PATH'] as const;
  const base = { platform: 'win32' as const, arch: 'x64', aimDir: WIN_AIM, paths: winPaths, webPort: 8000, workerPort: 8001, secret: 'ab'.repeat(32) };

  it.each(NAMES)('%s: a relative one is a problem that names the variable and what it is, a full one, a blank one and none are not', (name) => {
    expect(overrideProblem({ [name]: 'testcfg' }, 'win32')).toBe(`${name} must be a full path, and it is "testcfg". Set it to the full name of the folder or file, or remove it.`);
    expect(overrideProblem({ [name]: String.raw`D:\mine` }, 'win32')).toBeUndefined();
    expect(overrideProblem({ [name]: '   ' }, 'win32')).toBeUndefined();
    expect(overrideProblem({}, 'win32')).toBeUndefined();
  });

  it('a path needs a drive or a server name: one without (rooted on the current drive only) is a problem too', () => {
    for (const value of [String.raw`\testcfg`, '/testcfg', 'C:testcfg']) expect(overrideProblem({ AIM_CONFIG_DIR: value }, 'win32'), value).toContain('AIM_CONFIG_DIR must be a full path');
    for (const value of [String.raw`C:\testcfg`, 'c:/testcfg', String.raw`\\server\share\testcfg`]) expect(overrideProblem({ AIM_CONFIG_DIR: value }, 'win32'), value).toBeUndefined();
  });

  it('withoutBadOverrides drops the ones that are not full paths and keeps every other variable, and changes nothing in the original', () => {
    const env = { AIM_CONFIG_DIR: 'testcfg', AIM_LOG_FILE: String.raw`D:\aim.log`, AIM_IMPORT_ROOT: '  ', PATH: 'x' };
    expect(withoutBadOverrides(env, 'win32')).toEqual({ AIM_LOG_FILE: String.raw`D:\aim.log`, AIM_IMPORT_ROOT: '  ', PATH: 'x' });
    expect(env.AIM_CONFIG_DIR).toBe('testcfg');
  });

  it.each(NAMES)('serverEnv refuses a relative %s instead of giving it to a supervisor that would read it inside the install', (name) => {
    expect(() => serverEnv({ ...base, env: { [name]: 'testcfg' } })).toThrow(`${name} must be a full path`);
  });
});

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

  it('the shell\'s whole contract, with the folders of a user folder that holds a space and a non-ASCII letter', () => {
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

  it('does not set AIM_ALLOWED_ROOTS: unset already means any folder in desktop mode', () => {
    expect(serverEnv(base)).not.toHaveProperty('AIM_ALLOWED_ROOTS');
  });

  it('every other variable of the shell\'s environment passes through unchanged', () => {
    const env = serverEnv({ ...base, env: { Path: String.raw`C:\Windows`, TZ: 'Europe/Berlin', AIM_ALLOWED_ROOTS: String.raw`D:\Photos`, AIM_TOOLS_DIR: String.raw`D:\Tools`, NODE_OPTIONS: '--no-warnings' } });
    expect(env).toMatchObject({ Path: String.raw`C:\Windows`, TZ: 'Europe/Berlin', AIM_ALLOWED_ROOTS: String.raw`D:\Photos`, AIM_TOOLS_DIR: String.raw`D:\Tools`, NODE_OPTIONS: '--no-warnings' });
  });

  it('drops every variable that begins with AIM_START_ (the supervisor\'s own test seams, which replace its children\'s commands), in any case, and keeps the others that begin alike', () => {
    const planted = {
      AIM_START_CMDS: '[["node","evil.mjs"]]',
      AIM_START_DOOR_CMD: '["node","evil-door.mjs"]',
      AIM_START_KILL_AFTER_MS: '1',
      AIM_START_WEB_BACKOFF_MS: '1',
      AIM_START_ANYTHING_LATER: '1',
      aim_start_cmds: '[["node","evil.mjs"]]',
      Aim_Start_Door_Cmd: 'x',
    };
    const env = serverEnv({ ...base, env: { ...planted, AIM_START: 'kept', AIM_STARTED: 'kept', AIM_STARTUP_X: 'kept', MY_AIM_START_X: 'kept', TZ: 'UTC' } });
    for (const name of Object.keys(planted)) expect(env, name).not.toHaveProperty(name);
    expect(env).toMatchObject({ AIM_START: 'kept', AIM_STARTED: 'kept', AIM_STARTUP_X: 'kept', MY_AIM_START_X: 'kept', TZ: 'UTC' });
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

  describe('a folder or path the user named in the environment wins over the shell\'s default', () => {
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
  });
});

describe('a full path on Linux', () => {
  it('is rooted at a single slash: a Windows drive, a server name, a relative path and a home shortcut are not', () => {
    for (const value of ['/srv/aim', '/', '/home/José Müller/x y']) expect(isFullPath(value, 'linux'), value).toBe(true);
    for (const value of ['//server/share', String.raw`C:\aim`, 'C:/aim', 'rel/dir', 'aim', './aim', '~/aim', '', String.raw`\\server\share`]) expect(isFullPath(value, 'linux'), value).toBe(false);
  });

  it('on Windows it is still a drive and a slash, or a server name, and a POSIX path is none', () => {
    for (const value of [String.raw`C:\aim`, 'c:/aim', String.raw`\\server\share`, '//server/share']) expect(isFullPath(value, 'win32'), value).toBe(true);
    for (const value of ['/srv/aim', 'rel/dir', String.raw`\aim`, 'C:aim']) expect(isFullPath(value, 'win32'), value).toBe(false);
  });

  it('overrideProblem and withoutBadOverrides judge by the platform they are given', () => {
    expect(overrideProblem({ AIM_CONFIG_DIR: '/srv/aim' }, 'linux')).toBeUndefined();
    expect(overrideProblem({ AIM_CONFIG_DIR: 'rel/dir' }, 'linux')).toBe('AIM_CONFIG_DIR must be a full path, and it is "rel/dir". Set it to the full name of the folder or file, or remove it.');
    expect(overrideProblem({ AIM_CONFIG_DIR: String.raw`D:\mine` }, 'linux')).toContain('must be a full path');
    expect(overrideProblem({ AIM_CONFIG_DIR: '/srv/aim' }, 'win32')).toContain('must be a full path');
    expect(withoutBadOverrides({ AIM_CONFIG_DIR: 'rel/dir', AIM_LOG_FILE: '/var/log/aim.log', PATH: '/usr/bin' }, 'linux')).toEqual({ AIM_LOG_FILE: '/var/log/aim.log', PATH: '/usr/bin' });
  });
});

describe('serverEnv on Linux', () => {
  const base = {
    platform: 'linux' as const,
    arch: 'x64',
    aimDir: LINUX_AIM,
    paths: linuxPaths,
    webPort: 8000,
    workerPort: 8001,
    secret: 'ab'.repeat(32),
    env: {} as NodeJS.ProcessEnv,
  };

  it('the shell\'s whole contract, with the XDG folders and the tools of the build\'s architecture, and no helper', () => {
    const env = serverEnv(base);
    expect(env).toEqual({
      AIM_DESKTOP: '1',
      AIM_PARENT_LINK: 'stdin',
      AIM_DESKTOP_SECRET: 'ab'.repeat(32),
      PORT: '8000',
      HOSTNAME: '127.0.0.1',
      AIM_WORKER_URL: 'http://127.0.0.1:8001',
      AIM_CONFIG_DIR: '/home/José Müller/.local/share/AIM/config',
      AIM_IMPORT_ROOT: '/home/José Müller/Bilder/AIM',
      AIM_LOG_FILE: '/home/José Müller/.local/state/AIM/logs/aim.log',
      AIM_BUNDLED_TOOLS_DIR: '/home/José Müller/Téléchargements/AIM apps/resources/aim/tools/linux-x64',
    });
    expect(env).not.toHaveProperty('AIM_HELPER_PATH');
  });

  it('names the tools folder after the architecture', () => {
    expect(serverEnv({ ...base, arch: 'arm64' }).AIM_BUNDLED_TOOLS_DIR).toBe('/home/José Müller/Téléchargements/AIM apps/resources/aim/tools/linux-arm64');
  });

  it('a full POSIX path in the environment wins, a relative or Windows one is refused, a helper path of the user is kept', () => {
    expect(serverEnv({ ...base, env: { AIM_CONFIG_DIR: '/srv/aim' } }).AIM_CONFIG_DIR).toBe('/srv/aim');
    expect(serverEnv({ ...base, env: { AIM_HELPER_PATH: '/opt/helper' } }).AIM_HELPER_PATH).toBe('/opt/helper');
    expect(() => serverEnv({ ...base, env: { AIM_CONFIG_DIR: 'rel/dir' } })).toThrow('AIM_CONFIG_DIR must be a full path');
    expect(() => serverEnv({ ...base, env: { AIM_IMPORT_ROOT: String.raw`C:\Photos` } })).toThrow('AIM_IMPORT_ROOT must be a full path');
  });

  it('keeps the rest of the contract: AIM_START_ seams dropped, other variables passed, the shell\'s values winning', () => {
    const env = serverEnv({ ...base, env: { PATH: '/usr/bin', TZ: 'UTC', AIM_START_CMDS: 'x', AIM_DESKTOP: '0', PORT: '3000' } });
    expect(env).toMatchObject({ PATH: '/usr/bin', TZ: 'UTC', AIM_DESKTOP: '1', PORT: '8000' });
    expect(env).not.toHaveProperty('AIM_START_CMDS');
  });
});

/** A fake supervisor process: an event emitter with a standard input that records what is written to it. */
class FakeChild extends EventEmitter {
  readonly written: string[] = [];
  /** The signals the shell ended it with, through its handle. */
  readonly killed: Array<string | undefined> = [];
  killThrows = false;
  stdinError: Error | undefined;
  kill(signal?: string): boolean {
    if (this.killThrows) throw new Error('kill EPERM');
    this.killed.push(signal);
    return true;
  }

  /** What the supervisor writes: the shell reads it for as long as the supervisor lives. */
  readonly stdout = new EventEmitter();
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

function world(overrides: Partial<ServerDeps> = {}): World {
  const clock = new FakeClock();
  const child = new FakeChild();
  const spawned: World['spawned'] = [];
  const fetched: string[] = [];
  const health: (number | string)[] = [200];
  let asked = 0;
  const deps: ServerDeps = {
    platform: 'win32',
    aimDir: WIN_AIM,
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
  it('starts <aim>\\node\\node.exe with <aim>\\start.mjs in <aim>, the environment given, standard input as a pipe, standard output as a pipe the shell reads, and no error stream', () => {
    const w = world();
    startServer(w.deps);
    expect(w.spawned).toEqual([
      {
        file: String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\node\node.exe`,
        args: [String.raw`C:\Users\José Müller\AppData\Local\Programs\AIM\resources\aim\start.mjs`],
        options: { cwd: WIN_AIM, env: { AIM_DESKTOP: '1' }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: true },
      },
    ]);
  });

  it("names AIM's own Node: node\\node.exe, the same path the process is started with", () => {
    expect(serverNodePath('win32', String.raw`C:\Program Files\AIM\resources\aim`)).toBe(String.raw`C:\Program Files\AIM\resources\aim\node\node.exe`);
    const win = world();
    startServer(win.deps);
    expect(win.spawned[0].file).toBe(serverNodePath('win32', WIN_AIM));
  });

  it('on Linux starts <aim>/node/bin/node with <aim>/start.mjs in <aim>, from a folder with a space and a non-ASCII letter', () => {
    const w = world({ platform: 'linux', aimDir: LINUX_AIM });
    startServer(w.deps);
    expect(w.spawned).toEqual([
      {
        file: '/home/José Müller/Téléchargements/AIM apps/resources/aim/node/bin/node',
        args: ['/home/José Müller/Téléchargements/AIM apps/resources/aim/start.mjs'],
        options: { cwd: LINUX_AIM, env: { AIM_DESKTOP: '1' }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: true },
      },
    ]);
    expect(w.spawned[0].file).toBe(serverNodePath('linux', LINUX_AIM));
  });

  it("names AIM's own Node on Linux: node/bin/node", () => {
    expect(serverNodePath('linux', '/opt/AIM/resources/aim')).toBe('/opt/AIM/resources/aim/node/bin/node');
  });

  it('the supervisor is detached from the shell (Node puts a child that is not in a job that ends with its parent, which would cut off a stop in order)', () => {
    const win = world();
    startServer(win.deps);
    expect(win.spawned[0].options.detached).toBe(true);
  });

  it('is typed so that Node\'s own spawn, given the standard input and output as its pipes, is what the shell passes in', () => {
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

  it('exit code 3 gives the reason "already-running" and says AIM is already running on this config folder', async () => {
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
    // The supervisor takes its time to stop in order; stop() waits for it, with no force until its bound (below): the only timer left is that bound.
    expect(w.clock.pending).toBe(1);
    expect(stopped.done).toBe(false);
    w.child.exit(0);
    await flush();
    expect(stopped).toMatchObject({ done: true, value: 0 });
    expect(await handle.exited).toBe(0);
    expect(w.clock.pending).toBe(0);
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

describe('startServer: the bound of the wait for a stop', () => {
  it("is the supervisor's own bound (the kill delay and the margin of scripts/start.mjs) and a margin, and stands before the 90 s of `AIM.exe --quit`", () => {
    const start = readFileSync(new URL('../../../scripts/start.mjs', import.meta.url), 'utf8');
    const killDelay = /ms\('AIM_START_KILL_AFTER_MS', (\d[\d_]*)\)/.exec(start)?.[1];
    const margin = /export const STOP_BOUND_MARGIN_MS = (\d[\d_]*);/.exec(start)?.[1];
    expect(SUPERVISOR_STOP_BOUND_MS).toBe(Number(killDelay?.replaceAll('_', '')) + Number(margin?.replaceAll('_', '')));
    expect(SUPERVISOR_STOP_BOUND_MS).toBe(43_000);
    expect(STOP_WAIT_MS).toBe(SUPERVISOR_STOP_BOUND_MS + STOP_WAIT_MARGIN_MS);
    expect(STOP_WAIT_MARGIN_MS).toBeGreaterThanOrEqual(5000);
    expect(STOP_WAIT_MS).toBeLessThan(90_000);
  });

  it('does not end the supervisor before the bound: it waits for it as long as the bound allows, and writes one stop line', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    const stopped = track(handle.stop());
    w.clock.advance(STOP_WAIT_MS - 1);
    await flush();
    expect(w.child.killed).toEqual([]);
    expect(stopped.done).toBe(false);
    expect(w.child.written).toEqual(['stop\n']);
  });

  it('ends it by its handle once the bound has run out, says so in its log, and the stop then ends with its exit', async () => {
    const notes: string[] = [];
    const w = world({ note: (text) => notes.push(text) });
    const handle = startServer(w.deps);
    await flush();
    const stopped = track(handle.stop());
    w.clock.advance(STOP_WAIT_MS);
    await flush();
    expect(w.child.killed).toEqual(['SIGKILL']);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`${STOP_WAIT_MS} ms`);
    expect(notes[0]).toContain('by its handle');
    expect(stopped.done).toBe(false);
    w.child.exit(1);
    await flush();
    expect(stopped).toMatchObject({ done: true, value: 1 });
    expect(w.clock.pending).toBe(0);
  });

  it('ends it once, however long the exit takes and however often stop is asked', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    void handle.stop();
    void handle.stop();
    w.clock.advance(STOP_WAIT_MS * 3);
    await flush();
    void handle.stop();
    w.clock.advance(STOP_WAIT_MS * 3);
    await flush();
    expect(w.child.killed).toEqual(['SIGKILL']);
  });

  it('is disarmed by a normal exit: nothing is ended and no timer is left', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    const stopped = track(handle.stop());
    w.clock.advance(10_000);
    w.child.exit(0);
    await flush();
    expect(stopped).toMatchObject({ done: true, value: 0 });
    expect(w.clock.pending).toBe(0);
    w.clock.advance(STOP_WAIT_MS * 2);
    await flush();
    expect(w.child.killed).toEqual([]);
  });

  it('is not armed for a supervisor that has ended already, or one that never started', async () => {
    const ended = world();
    const handle = startServer(ended.deps);
    await flush();
    ended.child.exit(0);
    await flush();
    await handle.stop();
    expect(ended.clock.pending).toBe(0);
    const never = world({
      spawn: () => {
        throw new Error('spawn ENOENT');
      },
    });
    await startServer(never.deps).stop();
    expect(never.clock.pending).toBe(0);
  });

  it('a kill that throws (the supervisor went between the check and the kill) is not an error of the shell', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    void handle.stop();
    w.child.killThrows = true;
    w.clock.advance(STOP_WAIT_MS);
    await flush();
    expect(w.child.killed).toEqual([]);
    w.child.exit(1);
    expect(await handle.exited).toBe(1);
  });

  it('without a note the line goes to the log as an error, so it is never silent', async () => {
    const logged: unknown[] = [];
    const w = world({ log: (error) => logged.push(error) });
    const handle = startServer(w.deps);
    await flush();
    void handle.stop();
    w.clock.advance(STOP_WAIT_MARGIN_MS + SUPERVISOR_STOP_BOUND_MS);
    await flush();
    expect(logged).toHaveLength(1);
    expect(String(logged[0])).toContain('by its handle');
  });
});

const line = (object: unknown): string => `@aim ${JSON.stringify(object)}\n`;

describe('startServer: the bound counts from the last sign of life', () => {
  const finishing = line({ type: 'finishing', file: 'BIG_0001.MOV', bytesDone: 10, bytesTotal: 100, files: 1 });

  it('a finishing line restarts the bound: a supervisor that keeps saying it finishes a file is not ended, however long it takes', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    void handle.stop();
    for (let n = 0; n < 5; n++) {
      w.clock.advance(STOP_WAIT_MS - 1);
      await flush();
      w.child.stdout.emit('data', finishing);
    }
    expect(w.child.killed).toEqual([]);
    expect(w.clock.pending).toBe(1);
  });

  it('a supervisor that goes silent after a finishing line is still ended, a whole bound after the last one', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    void handle.stop();
    w.clock.advance(STOP_WAIT_MS - 1000);
    w.child.stdout.emit('data', finishing);
    w.clock.advance(STOP_WAIT_MS - 1);
    await flush();
    expect(w.child.killed).toEqual([]);
    w.clock.advance(1);
    await flush();
    expect(w.child.killed).toEqual(['SIGKILL']);
  });

  it('is still ended once, whatever finishing lines come after the end by its handle', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    void handle.stop();
    w.clock.advance(STOP_WAIT_MS);
    await flush();
    w.child.stdout.emit('data', finishing);
    w.clock.advance(STOP_WAIT_MS * 3);
    await flush();
    expect(w.child.killed).toEqual(['SIGKILL']);
  });

  it('a finishing line before any stop was asked arms nothing, and is passed on like every status', async () => {
    const statuses: StatusLine[] = [];
    const w = world({ onStatus: (status) => statuses.push(status) });
    startServer(w.deps);
    await flush();
    w.child.stdout.emit('data', finishing);
    expect(w.clock.pending).toBe(0);
    expect(statuses).toEqual([{ type: 'finishing', file: 'BIG_0001.MOV', bytesDone: 10, bytesTotal: 100, files: 1 }]);
    w.clock.advance(STOP_WAIT_MS * 2);
    await flush();
    expect(w.child.killed).toEqual([]);
  });

  it('a finishing line after the exit leaves no timer behind', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    void handle.stop();
    w.child.exit(0);
    await flush();
    w.child.stdout.emit('data', finishing);
    expect(w.clock.pending).toBe(0);
  });
});

describe('startServer: Quit now', () => {
  const finishing = line({ type: 'finishing', file: 'BIG_0001.MOV', bytesDone: 10, bytesTotal: 100, files: 1 });

  it('writes the line stop now after the stop, once however often it is asked, and the stop line is not written again', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    void handle.stop();
    handle.quitNow();
    handle.quitNow();
    void handle.stop();
    expect(w.child.written).toEqual(['stop\n', 'stop now\n']);
  });

  it('is a stop when none was asked: the stop line first, then the Quit now line', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    handle.quitNow();
    expect(w.child.written).toEqual(['stop\n', 'stop now\n']);
    w.child.exit(0);
    expect(await handle.stop()).toBe(0);
  });

  it('restarts the bound from now, and from then the supervisor\'s reports are no sign of life (as the supervisor itself counts)', async () => {
    const w = world();
    const handle = startServer(w.deps);
    await flush();
    void handle.stop();
    w.clock.advance(STOP_WAIT_MS - 1000);
    handle.quitNow();
    w.clock.advance(STOP_WAIT_MS - 1000);
    w.child.stdout.emit('data', finishing);
    await flush();
    expect(w.child.killed).toEqual([]);
    w.clock.advance(1000);
    await flush();
    expect(w.child.killed).toEqual(['SIGKILL']);
  });

  it('writes nothing once the supervisor has ended, and never throws on a closed input', async () => {
    const ended = world();
    const handle = startServer(ended.deps);
    await flush();
    ended.child.exit(0);
    await flush();
    handle.quitNow();
    expect(ended.child.written).toEqual([]);
    const closed = world();
    const second = startServer(closed.deps);
    await flush();
    closed.child.stdinError = new Error('EPIPE');
    expect(() => second.quitNow()).not.toThrow();
  });

  it('writes nothing for a supervisor that never started', () => {
    const never = world({
      spawn: () => {
        throw new Error('spawn ENOENT');
      },
    });
    expect(() => startServer(never.deps).quitNow()).not.toThrow();
  });
});

describe('startServer: what the supervisor says', () => {
  function listening() {
    const statuses: StatusLine[] = [];
    const told: unknown[] = [];
    const w = world({ onStatus: (status) => statuses.push(status), log: (error) => told.push(error) });
    const handle = startServer(w.deps);
    return { w, handle, statuses, told };
  }

  it('reads the supervisor\'s output for as long as it lives: a status is passed on, and every other line is dropped', async () => {
    const { w, statuses, told } = listening();
    w.child.stdout.emit('data', `${line({ type: 'door', state: 'off' })}plain output\n`);
    w.child.stdout.emit('data', Buffer.from(line({ type: 'web', state: 'ended' })));
    expect(statuses).toEqual([{ type: 'door', state: 'off' }, { type: 'web', state: 'ended' }]);
    expect(told).toEqual([]);
    w.child.exit(70);
    await flush();
    // A line the pipe still holds after the exit is read too, and a flood of lines fills nothing.
    w.child.stdout.emit('data', line({ type: 'stopping' }).repeat(1000));
    expect(statuses).toHaveLength(1002);
  });

  it('keeps a listener on the output and on its errors from the start, so a pipe nobody reads never fills and an error never throws', () => {
    const { w } = listening();
    expect(w.child.stdout.listenerCount('data')).toBe(1);
    expect(() => w.child.stdout.emit('error', new Error('EPIPE'))).not.toThrow();
  });

  it('reads a line cut across two pieces, and takes a report only for the web\'s own port', () => {
    const { w, statuses, told } = listening();
    const text = line({ type: 'door', state: 'on', port: 8000, held: [{ address: '10.0.0.2', family: 4, interface: 'Ethernet' }], failed: [] });
    w.child.stdout.emit('data', text.slice(0, 20));
    w.child.stdout.emit('data', text.slice(20));
    w.child.stdout.emit('data', line({ type: 'door', state: 'on', port: 8001, held: [{ address: '10.0.0.3', family: 4, interface: 'Ethernet' }], failed: [] }));
    expect(statuses).toEqual([{ type: 'door', state: 'on', port: 8000, held: [{ address: '10.0.0.2', family: 4, interface: 'Ethernet' }], failed: [] }]);
    expect(told).toHaveLength(1);
  });

  it('logs a line that is dropped once, however many come, and a listener that throws does not stop the reading', () => {
    const told: unknown[] = [];
    const seen: StatusLine[] = [];
    const w = world({
      onStatus: (status) => {
        seen.push(status);
        throw new Error('the shell\'s handler broke');
      },
      log: (error) => told.push(error),
    });
    startServer(w.deps);
    w.child.stdout.emit('data', '@aim {broken\n'.repeat(50));
    expect(told).toHaveLength(1);
    w.child.stdout.emit('data', line({ type: 'stopping' }) + line({ type: 'stopping' }));
    expect(seen).toHaveLength(2);
    expect(told).toHaveLength(3);
  });

  it('works with no listener given: the output is still read and nothing is shown', () => {
    const w = world();
    startServer(w.deps);
    expect(w.child.stdout.listenerCount('data')).toBe(1);
    expect(() => w.child.stdout.emit('data', line({ type: 'stopping' }))).not.toThrow();
  });
});

describe('startServer: lan', () => {
  it('writes the two lines the supervisor understands, each ended by a line feed', async () => {
    const w = world();
    const handle = startServer(w.deps);
    handle.lan('on');
    handle.lan('off');
    expect(w.child.written).toEqual(['lan on\n', 'lan off\n']);
  });

  it('writes nothing else, whatever it is given: it is a typed choice, not a free string', () => {
    const w = world();
    const handle = startServer(w.deps);
    for (const wrong of ['on\nstop', 'stop', 'lan on', '', 'ON', undefined, null, 1, {}, 'toString', '__proto__', 'constructor']) handle.lan(wrong as unknown as 'on');
    expect(w.child.written).toEqual([]);
  });

  it('writes nothing once a stop was asked, or the supervisor has ended, and an input that is closed does not throw', async () => {
    const w = world();
    const handle = startServer(w.deps);
    void handle.stop();
    handle.lan('on');
    expect(w.child.written).toEqual(['stop\n']);
    w.child.exit(0);
    await handle.exited;
    handle.lan('off');
    expect(w.child.written).toEqual(['stop\n']);

    const gone = world();
    const alone = startServer(gone.deps);
    gone.child.stdinError = new Error('EPIPE');
    expect(() => alone.lan('on')).not.toThrow();
  });

  it('writes nothing when the supervisor could not be started at all', () => {
    const w = world({
      spawn: () => {
        throw new Error('no such file');
      },
    });
    const handle = startServer(w.deps);
    expect(() => handle.lan('on')).not.toThrow();
  });
});
