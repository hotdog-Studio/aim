// Tests for the parts of scripts/start.mjs that make a native Windows run stoppable: the
// config folder the script finds on its own, the web's listen address, the job helper's client, the request the supervisor posts and
// `node start.mjs stop`. Everything that touches the system is injected, so both platforms' branches run on both machines; the one
// pin to the product code is the table that holds `defaultConfigDir` to the core's `configDirOf`. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setImmediate } from 'node:timers';
import { configDirOf, defaultConfigDirOf } from '../packages/core/src/platform.ts';
import {
  HELPER_SPAWN_OPTIONS,
  ownToolEnv,
  bufferStopSignals,
  childEnv,
  defaultConfigDir,
  requestWorkerStop,
  spawnHelper,
  startJobHelper,
  stopCommand,
  supervisorHelperPath,
  workerUrlOf,
} from './start.mjs';

const FAKE_HELPER = join(import.meta.dirname, '..', 'apps', 'worker', 'test', 'fixtures', 'fake-win-helper.mjs');

let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-stop-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('defaultConfigDir', () => {
  const rows = [
    ['linux', {}],
    ['linux', { AIM_CONFIG_DIR: '/data/aim' }],
    ['linux', { AIM_CONFIG_DIR: '' }],
    ['linux', { ProgramData: 'D:\\PD' }],
    ['win32', {}],
    ['win32', { ProgramData: 'D:\\PD' }],
    ['win32', { ProgramData: '' }],
    ['win32', { ProgramData: 'D:\\PD\\', SystemDrive: 'E:' }],
    ['win32', { AIM_CONFIG_DIR: 'E:\\aim-config', ProgramData: 'D:\\PD' }],
    ['darwin', { AIM_CONFIG_DIR: '/Users/x/aim' }],
    ['darwin', {}],
  ];

  for (const [platform, env] of rows) {
    it(`gives what packages/core/src/platform.ts gives for ${platform} ${JSON.stringify(env)}`, () => {
      let expected;
      let expectedError;
      try {
        expected = configDirOf(env, platform);
      } catch (e) {
        expectedError = e;
      }
      if (expectedError === undefined) {
        assert.equal(defaultConfigDir(platform, env), expected);
      } else {
        assert.throws(() => defaultConfigDir(platform, env), /AIM_CONFIG_DIR/);
      }
    });
  }
});

describe('defaultConfigDir on a Linux desktop without a usable HOME: the system\'s home, as the core says', () => {
  const homedir = () => '/home/from-passwd';
  for (const HOME of [undefined, '', 'relative/home', '~']) {
    it(`HOME ${JSON.stringify(HOME)} gives the system's home`, () => {
      const env = { AIM_DESKTOP: '1', HOME };
      assert.equal(defaultConfigDir('linux', env, homedir), '/home/from-passwd/.local/share/AIM/config');
      assert.equal(defaultConfigDirOf('linux', env, homedir), '/home/from-passwd/.local/share/AIM/config');
    });
  }

  it('the real os.homedir() is the default of both', () => {
    const env = { AIM_DESKTOP: '1' };
    assert.equal(defaultConfigDir('linux', env), configDirOf(env, 'linux'));
  });

  it('an absolute XDG_DATA_HOME needs no home at all', () => {
    const noHome = () => assert.fail('the home is not asked for');
    assert.equal(defaultConfigDir('linux', { AIM_DESKTOP: '1', XDG_DATA_HOME: '/data' }, noHome), '/data/AIM/config');
  });
});

describe('workerUrlOf', () => {
  it('is AIM_WORKER_URL without trailing slashes, else the loopback default', () => {
    assert.equal(workerUrlOf({}), 'http://127.0.0.1:8001');
    assert.equal(workerUrlOf({ AIM_WORKER_URL: '' }), 'http://127.0.0.1:8001');
    assert.equal(workerUrlOf({ AIM_WORKER_URL: 'http://127.0.0.1:9001' }), 'http://127.0.0.1:9001');
    assert.equal(workerUrlOf({ AIM_WORKER_URL: 'http://127.0.0.1:9001//' }), 'http://127.0.0.1:9001');
  });
});

describe('ownToolEnv (the programs the supervisor starts for itself: the job helper, taskkill, PowerShell)', () => {
  it("is the environment it was given without the desktop window's secret, and does not change the given one", () => {
    const env = { AIM_DESKTOP_SECRET: 'ab'.repeat(32), PATH: 'x', AIM_AUTH: 'off' };
    const out = ownToolEnv(env);
    assert.equal('AIM_DESKTOP_SECRET' in out, false);
    assert.deepEqual(out, { PATH: 'x', AIM_AUTH: 'off' });
    assert.equal(env.AIM_DESKTOP_SECRET, 'ab'.repeat(32));
    assert.deepEqual(ownToolEnv({ PATH: 'x' }), { PATH: 'x' });
  });

  it("reads this process's environment by default", () => {
    process.env.AIM_DESKTOP_SECRET = 'ab'.repeat(32);
    try {
      const out = ownToolEnv();
      assert.equal('AIM_DESKTOP_SECRET' in out, false);
      // The copy keeps the name the variable has (`Path` under Jenkins' `bat` on Windows), which `process.env` itself reads under any case there.
      const name = Object.keys(out).find((key) => key.toUpperCase() === 'PATH');
      assert.notEqual(name, undefined, 'the copy holds no PATH variable');
      assert.equal(out[name], process.env.PATH);
    } finally {
      delete process.env.AIM_DESKTOP_SECRET;
    }
  });
});

describe('childEnv', () => {
  it('gives the web HOSTNAME=127.0.0.1 when none is set, on every platform', () => {
    assert.equal(childEnv({ role: 'web', env: {}, helperPath: undefined }).HOSTNAME, '127.0.0.1');
  });

  it('leaves an empty HOSTNAME as it is: the server then listens as it always did, and a native run cannot have one', () => {
    assert.equal(childEnv({ role: 'web', env: { HOSTNAME: '' }, helperPath: undefined }).HOSTNAME, '');
  });

  it('keeps a HOSTNAME that is set (the image sets 0.0.0.0)', () => {
    assert.equal(childEnv({ role: 'web', env: { HOSTNAME: '0.0.0.0' }, helperPath: undefined }).HOSTNAME, '0.0.0.0');
    assert.equal(childEnv({ role: 'web', env: { HOSTNAME: 'aim.lan' }, helperPath: undefined }).HOSTNAME, 'aim.lan');
  });

  it('gives the web PORT=8000 when none is set, the port the image sets, so a build folder and the image share an address', () => {
    assert.equal(childEnv({ role: 'web', env: {}, helperPath: undefined }).PORT, '8000');
  });

  it('keeps a PORT that is set, an empty one included, and the image values untouched', () => {
    assert.equal(childEnv({ role: 'web', env: { PORT: '3100' }, helperPath: undefined }).PORT, '3100');
    assert.equal(childEnv({ role: 'web', env: { PORT: '' }, helperPath: undefined }).PORT, '');
    const image = childEnv({ role: 'web', env: { PORT: '8000', HOSTNAME: '0.0.0.0' }, helperPath: undefined });
    assert.deepEqual([image.PORT, image.HOSTNAME], ['8000', '0.0.0.0']);
  });

  it('adds no PORT to the worker', () => {
    assert.equal('PORT' in childEnv({ role: 'worker', env: {}, helperPath: undefined }), false);
  });

  it('adds no HOSTNAME to the worker', () => {
    assert.equal('HOSTNAME' in childEnv({ role: 'worker', env: {}, helperPath: undefined }), false);
    assert.equal(childEnv({ role: 'worker', env: { HOSTNAME: 'x' }, helperPath: undefined }).HOSTNAME, 'x');
  });

  it('passes the helper path it found to both children as AIM_HELPER_PATH, and nothing when it found none', () => {
    const file = 'C:\\aim\\helper\\aim-helper.exe';
    for (const role of ['worker', 'web']) {
      assert.equal(childEnv({ role, env: {}, helperPath: file }).AIM_HELPER_PATH, file, role);
      assert.equal('AIM_HELPER_PATH' in childEnv({ role, env: {}, helperPath: undefined }), false, role);
    }
  });

  it("the window's secret reaches the web only: the worker starts user scripts and tools, and any of them could act as the signed-in window", () => {
    const env = { AIM_DESKTOP_SECRET: 'ab'.repeat(32), PATH: 'x' };
    assert.equal(childEnv({ role: 'web', env, helperPath: undefined }).AIM_DESKTOP_SECRET, 'ab'.repeat(32));
    const worker = childEnv({ role: 'worker', env, helperPath: undefined });
    assert.equal('AIM_DESKTOP_SECRET' in worker, false);
    assert.equal(worker.PATH, 'x');
    assert.equal(env.AIM_DESKTOP_SECRET, 'ab'.repeat(32), "the supervisor's own environment is not changed");
    assert.equal('AIM_DESKTOP_SECRET' in childEnv({ role: 'worker', env: {}, helperPath: undefined }), false);
  });

  it('copies the rest of the environment and does not change the one it was given', () => {
    const env = { PATH: 'x', AIM_AUTH: 'off' };
    const out = childEnv({ role: 'web', env, helperPath: undefined });
    assert.equal(out.PATH, 'x');
    assert.equal(out.AIM_AUTH, 'off');
    assert.deepEqual(env, { PATH: 'x', AIM_AUTH: 'off' });
  });
});

describe('supervisorHelperPath', () => {
  const beside = win32.join('C:\\aim', 'helper', 'aim-helper.exe');

  it('is the helper beside start.mjs when it exists, on win32 and nowhere else', () => {
    const exists = (file) => file === beside;
    assert.deepEqual(supervisorHelperPath({ platform: 'win32', env: {}, dir: 'C:\\aim', exists }), { file: beside, fromEnv: false });
    assert.equal(supervisorHelperPath({ platform: 'linux', env: {}, dir: '/app', exists: () => true }), undefined);
    assert.equal(supervisorHelperPath({ platform: 'darwin', env: { AIM_HELPER_PATH: '/x/h' }, dir: '/app', exists: () => true }), undefined);
  });

  it('is nothing when the file is not there', () => {
    assert.equal(supervisorHelperPath({ platform: 'win32', env: {}, dir: 'C:\\aim', exists: () => false }), undefined);
  });

  it('is AIM_HELPER_PATH when that is set (an absolute path), marked as from the environment', () => {
    const file = 'D:\\tools\\aim-helper.exe';
    assert.deepEqual(supervisorHelperPath({ platform: 'win32', env: { AIM_HELPER_PATH: file }, dir: 'C:\\aim', exists: () => true }), { file, fromEnv: true });
    assert.equal(supervisorHelperPath({ platform: 'win32', env: { AIM_HELPER_PATH: file }, dir: 'C:\\aim', exists: () => false }), undefined);
  });

  it('refuses a relative AIM_HELPER_PATH, as the worker does', () => {
    assert.equal(supervisorHelperPath({ platform: 'win32', env: { AIM_HELPER_PATH: 'aim-helper.exe' }, dir: 'C:\\aim', exists: () => true }), undefined);
  });

  it('treats an empty AIM_HELPER_PATH as unset', () => {
    assert.deepEqual(supervisorHelperPath({ platform: 'win32', env: { AIM_HELPER_PATH: '' }, dir: 'C:\\aim', exists: () => true }), { file: beside, fromEnv: false });
  });
});

describe('startJobHelper (the fake helper speaks the real protocol)', () => {
  const fake = (...args) => () => spawn(process.execPath, [FAKE_HELPER, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  const requestsIn = async (file) =>
    (await readFile(file, 'utf8'))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line));

  it('says hello, adopts the pid it is given, and only then returns', { timeout: 20_000 }, async () => {
    const log = join(dir, 'helper.log');
    const lines = [];
    const job = await startJobHelper({ file: 'x', pid: 4242, spawnHelper: fake(`--log=${log}`), log: (l) => lines.push(l) });
    assert.ok(job);
    assert.deepEqual(
      (await requestsIn(log)).map(({ cmd, pid }) => (pid === undefined ? cmd : `${cmd}:${pid}`)),
      ['hello', 'job.adopt:4242'],
    );
    assert.deepEqual(lines, []);
    await job.release();
  });

  it('sends job.release after the adoption and before it closes the helper, which then ends', { timeout: 20_000 }, async () => {
    const log = join(dir, 'helper.log');
    let child;
    const job = await startJobHelper({
      file: 'x',
      pid: 7,
      spawnHelper: () => {
        child = fake(`--log=${log}`)();
        return child;
      },
      log: () => undefined,
    });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    await job.release();
    assert.deepEqual(
      (await requestsIn(log)).map((r) => r.cmd),
      ['hello', 'job.adopt', 'job.release'],
    );
    assert.equal(await exited, 0, 'the helper ends with its stdin');
  });

  it('skips job.release when the helper does not list it, and still closes it', { timeout: 20_000 }, async () => {
    const log = join(dir, 'helper.log');
    let child;
    const job = await startJobHelper({
      file: 'x',
      pid: 7,
      spawnHelper: () => {
        child = fake(`--log=${log}`, '--no-release')();
        return child;
      },
      log: () => undefined,
    });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    await job.release();
    assert.deepEqual(
      (await requestsIn(log)).map((r) => r.cmd),
      ['hello', 'job.adopt'],
    );
    assert.equal(await exited, 0);
  });

  it('logs a release the helper refuses and still closes it', { timeout: 20_000 }, async () => {
    const lines = [];
    let child;
    const job = await startJobHelper({
      file: 'x',
      pid: 7,
      spawnHelper: () => {
        child = fake('--fail-release')();
        return child;
      },
      log: (l) => lines.push(l),
    });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    await job.release();
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('did not release the job') && lines[0].includes('FAILED'), lines[0]);
    assert.equal(await exited, 0);
  });

  it('goes on without a job, with one line, when the helper cannot be started', { timeout: 20_000 }, async () => {
    const lines = [];
    const job = await startJobHelper({
      file: 'x',
      pid: 7,
      spawnHelper: () => {
        throw new Error('spawn EACCES');
      },
      log: (l) => lines.push(l),
    });
    assert.equal(job, undefined);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('The Windows helper could not be started (spawn EACCES)'), lines[0]);
    assert.ok(lines[0].includes('tools may be left running after a crash'), lines[0]);
  });

  it('goes on without a job when the helper exits at once', { timeout: 20_000 }, async () => {
    const lines = [];
    const job = await startJobHelper({ file: 'x', pid: 7, spawnHelper: fake('--exit-on-start'), log: (l) => lines.push(l) });
    assert.equal(job, undefined);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('The Windows helper could not be started (the helper exited'), lines[0]);
  });

  it('goes on without a job when the helper refuses the adoption, and closes it', { timeout: 20_000 }, async () => {
    const lines = [];
    let child;
    const job = await startJobHelper({
      file: 'x',
      pid: 0,
      spawnHelper: () => {
        child = fake()();
        return child;
      },
      log: (l) => lines.push(l),
    });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    assert.equal(job, undefined);
    assert.ok(lines[0].includes('BAD_REQUEST'), lines[0]);
    assert.equal(await exited, 0);
  });

  it('gives up on a helper that never answers, by an injected timer', { timeout: 20_000 }, async () => {
    const lines = [];
    const never = {
      stdin: { write: () => true, end: () => undefined, on: () => undefined },
      stdout: { setEncoding: () => undefined, on: () => undefined },
      on: () => undefined,
    };
    const timers = [];
    const pending = startJobHelper({
      file: 'x',
      pid: 7,
      spawnHelper: () => never,
      log: (l) => lines.push(l),
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timers.length, 1);
    timers[0].fn();
    assert.equal(await pending, undefined);
    assert.ok(lines[0].includes('no answer to hello'), lines[0]);
  });

  it('ignores event lines and noise between the request and its reply', { timeout: 20_000 }, async () => {
    const chunks = [];
    const handlers = {};
    const child = {
      stdin: {
        write: (text) => {
          chunks.push(JSON.parse(text));
          const { id, cmd } = chunks.at(-1);
          const reply = cmd === 'hello' ? { id, ok: true, version: 'x', commands: ['job.adopt'] } : { id, ok: true };
          // The reply arrives split across two chunks, after a noise line and an event for another id.
          const text2 = `not json\n${JSON.stringify({ id: 99, event: 'file' })}\n${JSON.stringify(reply)}\n`;
          setImmediate(() => handlers.data(text2.slice(0, 5)));
          setImmediate(() => handlers.data(text2.slice(5)));
          return true;
        },
        end: () => undefined,
        on: () => undefined,
      },
      stdout: { setEncoding: () => undefined, on: (_event, fn) => (handlers.data = fn) },
      on: () => undefined,
    };
    const job = await startJobHelper({ file: 'x', pid: 7, spawnHelper: () => child, log: () => undefined });
    assert.ok(job);
    assert.deepEqual(
      chunks.map((c) => c.cmd),
      ['hello', 'job.adopt'],
    );
  });
});

describe('the helper process', () => {
  it('is spawned with all three streams piped and never inherited, so it gets a console of its own', () => {
    assert.deepEqual(HELPER_SPAWN_OPTIONS.stdio, ['pipe', 'pipe', 'pipe']);
    assert.equal(HELPER_SPAWN_OPTIONS.windowsHide, true);
  });

  it("does not hand the desktop window's secret to the helper (no other process may hold it)", async () => {
    process.env.AIM_DESKTOP_SECRET = 'ab'.repeat(32);
    try {
      const seen = [];
      const child = spawnHelper(process.execPath, ['-e', 'process.stderr.write("secret=" + (process.env.AIM_DESKTOP_SECRET ?? "none") + " path=" + (process.env.PATH ? "kept" : "lost"))'], (chunk) => seen.push(String(chunk)));
      await new Promise((resolve) => child.on('close', resolve));
      assert.equal(seen.join(''), 'secret=none path=kept');
    } finally {
      delete process.env.AIM_DESKTOP_SECRET;
    }
  });

  it('has its stderr forwarded to where the supervisor writes its own', async () => {
    const seen = [];
    const child = spawnHelper(process.execPath, ['-e', "process.stderr.write('aim-helper: boo')"], (chunk) => seen.push(String(chunk)));
    assert.notEqual(child.stderr, null);
    await new Promise((resolve) => child.on('close', resolve));
    assert.equal(seen.join(''), 'aim-helper: boo');
  });

  it('survives a closed output pipe: a write that throws while its stderr is forwarded is swallowed and told once, never thrown out of the supervisor', async () => {
    const told = [];
    let writes = 0;
    const closed = () => {
      writes += 1;
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    };
    const script = "process.stderr.write('first\\n', () => setTimeout(() => process.stderr.write('second\\n'), 50))";
    const child = spawnHelper(process.execPath, ['-e', script], closed, (error) => told.push(error.code));
    const uncaught = [];
    const onUncaught = (error) => uncaught.push(error);
    process.on('uncaughtException', onUncaught);
    try {
      await new Promise((resolve) => child.on('close', resolve));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    assert.ok(writes >= 1, 'the forward was tried');
    assert.deepEqual(told, ['EPIPE'], 'said once, however many writes failed');
    assert.deepEqual(uncaught, []);
  });
});

describe('bufferStopSignals', () => {
  it('holds the first stop that arrives before the supervisor exists and hands it over; later ones go straight through', () => {
    const handlers = new Map();
    const on = (signal, fn) => handlers.set(signal, fn);
    const codeOf = (signal) => ({ SIGINT: 130, SIGBREAK: 149 })[signal];
    const buffer = bufferStopSignals(['SIGINT', 'SIGBREAK'], on, codeOf);
    handlers.get('SIGBREAK')();
    handlers.get('SIGINT')();
    const forwarded = [];
    assert.deepEqual(buffer.attach((signal, code) => forwarded.push([signal, code])), { signal: 'SIGBREAK', code: 149 });
    assert.deepEqual(forwarded, []);
    handlers.get('SIGINT')();
    assert.deepEqual(forwarded, [['SIGINT', 130]]);
  });

  it('hands over nothing when no stop came early', () => {
    const buffer = bufferStopSignals(['SIGINT'], () => undefined, () => 130);
    assert.equal(buffer.attach(() => undefined), undefined);
  });
});

describe('requestWorkerStop', () => {
  it('posts /shutdown to the worker with the bearer token read from the config folder', async () => {
    const calls = [];
    const reads = [];
    await requestWorkerStop({
      platform: 'win32',
      env: { ProgramData: 'D:\\PD', AIM_WORKER_URL: 'http://127.0.0.1:9001/' },
      readFile: (file) => {
        reads.push(file);
        return Promise.resolve('tok123\n');
      },
      fetchFn: (url, init) => {
        calls.push({ url, method: init.method, auth: init.headers.Authorization });
        return Promise.resolve({ status: 202 });
      },
    });
    assert.deepEqual(reads, ['D:\\PD\\AIM\\worker.token']);
    assert.deepEqual(calls, [{ url: 'http://127.0.0.1:9001/shutdown', method: 'POST', auth: 'Bearer tok123' }]);
  });

  it('rejects when the worker does not answer 202, and when the token cannot be read', async () => {
    const env = { AIM_CONFIG_DIR: '/c' };
    await assert.rejects(
      requestWorkerStop({ platform: 'linux', env, readFile: () => Promise.resolve('t'), fetchFn: () => Promise.resolve({ status: 401 }) }),
      /the worker answered 401/,
    );
    await assert.rejects(
      requestWorkerStop({ platform: 'linux', env, readFile: () => Promise.reject(new Error('ENOENT')), fetchFn: () => Promise.resolve({ status: 202 }) }),
      /ENOENT/,
    );
  });
});

describe('node start.mjs stop', () => {
  /** A world of files, processes and a worker, with a clock the polls advance. */
  function world({ lock, token = 'tok', alive = [], answer = { status: 202 }, releasedAfterPolls, platform = 'linux', env = { AIM_CONFIG_DIR: '/c' }, configDir = env.AIM_CONFIG_DIR, state } = {}) {
    const out = [];
    const err = [];
    const posts = [];
    const gets = [];
    let clock = 0;
    let polls = 0;
    const lockFile = (platform === 'win32' ? win32 : posix).join(configDir ?? '', 'aim.lock');
    const readFile = (file) => {
      if (file === lockFile) {
        if (lock === undefined || (releasedAfterPolls !== undefined && polls >= releasedAfterPolls)) return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        return Promise.resolve(lock);
      }
      if (file.endsWith('worker.token')) {
        return token === null ? Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })) : Promise.resolve(token);
      }
      return Promise.reject(new Error(`unexpected read ${file}`));
    };
    const fetchFn = (url, init) => {
      // GET /state: the running jobs, as the worker's state snapshot has them (`state(clock)` says what; none given, the route answers 404).
      if (init.method === 'GET') {
        gets.push({ url, at: clock, auth: init.headers.Authorization });
        if (state === undefined) return Promise.resolve({ status: 404 });
        const body = state(clock);
        return body instanceof Error ? Promise.reject(body) : Promise.resolve({ status: 200, json: () => Promise.resolve(body) });
      }
      posts.push({ url, method: init.method, auth: init.headers.Authorization });
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve(answer);
    };
    const deps = {
      platform,
      env,
      readFile,
      fetchFn,
      isAlive: (pid) => alive.includes(pid),
      sleep: (ms) => {
        clock += ms;
        polls += 1;
        return Promise.resolve();
      },
      now: () => clock,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    };
    return { deps, out, err, posts, gets, clock: () => clock };
  }

  const LOCK = JSON.stringify({ pid: 4321, started: '2026-11-13T10:00:00.000Z', token: 'x' });

  it('says AIM is not running, exit 1, when there is no lock', async () => {
    const w = world({});
    assert.equal(await stopCommand(w.deps), 1);
    assert.deepEqual(w.err, ['AIM is not running']);
    assert.deepEqual(w.posts, []);
  });

  it('says AIM is not running when the lock names a process that is gone, or is not a lock', async () => {
    for (const lock of [LOCK, 'not json', '{"pid":"x"}', '{"pid":0}', '[]']) {
      const w = world({ lock, alive: [] });
      assert.equal(await stopCommand(w.deps), 1, lock);
      assert.deepEqual(w.err, ['AIM is not running'], lock);
      assert.deepEqual(w.posts, [], lock);
    }
  });

  it('says AIM is not running when the connection is refused', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8001'), { code: 'ECONNREFUSED' }) });
    const w = world({ lock: LOCK, alive: [4321], answer: refused });
    assert.equal(await stopCommand(w.deps), 1);
    assert.deepEqual(w.err, ['AIM is not running']);
  });

  it('posts /shutdown with the token, waits for the lock to go, says AIM stopped and exits 0', async () => {
    const w = world({ lock: LOCK, alive: [4321], releasedAfterPolls: 3, token: 'abc\n' });
    assert.equal(await stopCommand(w.deps), 0);
    assert.deepEqual(w.posts, [{ url: 'http://127.0.0.1:8001/shutdown', method: 'POST', auth: 'Bearer abc' }]);
    assert.deepEqual(w.out, ['AIM stopped']);
    assert.deepEqual(w.err, []);
    assert.ok(w.clock() < 45_000);
  });

  it('counts a lock whose process has died as released', async () => {
    const w = world({ lock: LOCK, alive: [4321] });
    const isAlive = w.deps.isAlive;
    let polls = 0;
    w.deps.isAlive = (pid) => {
      polls += 1;
      return polls < 4 && isAlive(pid);
    };
    assert.equal(await stopCommand(w.deps), 0);
    assert.deepEqual(w.out, ['AIM stopped']);
  });

  it('gives up after 45 s with "AIM did not stop within 45 s", exit 1', async () => {
    const w = world({ lock: LOCK, alive: [4321] });
    assert.equal(await stopCommand(w.deps), 1);
    assert.deepEqual(w.err, ['AIM did not stop within 45 s']);
    assert.deepEqual(w.out, []);
    assert.ok(w.clock() >= 45_000 && w.clock() < 46_000, String(w.clock()));
  });

  /** A job that is copying a file it names: what `stop` takes for a file being finished. */
  const COPYING = { id: 7, phase: 'copying', current_file: 'DCIM/CLIP0001.MP4' };
  const STOPPING_SAID = 'AIM is still stopping a running import. Ctrl+C stops waiting here; AIM goes on stopping.';
  const FINISHING_SAID = 'AIM is finishing the file it is copying, which can take a while. Ctrl+C stops waiting here; AIM goes on stopping.';

  it('while a job is running it goes on waiting past 45 s, says so once, and ends with "AIM stopped" when the lock goes', async () => {
    const w = world({ lock: LOCK, alive: [4321], releasedAfterPolls: 1500, state: () => ({ jobs: [COPYING] }) });
    assert.equal(await stopCommand(w.deps), 0);
    assert.deepEqual(w.out, [FINISHING_SAID, 'AIM stopped']);
    assert.deepEqual(w.err, []);
    assert.ok(w.clock() >= 300_000, `waited five minutes: ${w.clock()}`);
    assert.equal(w.posts.length, 1, 'the stop was asked once');
    assert.ok(w.gets.every((get) => get.url === 'http://127.0.0.1:8001/state' && get.auth === 'Bearer tok'), JSON.stringify(w.gets));
  });

  it('a job that names no file being copied (it is scanning, or has the last file it touched) is not "finishing the file": it says the import is still stopping, and the 45 s are not extended (the worker ends it itself after 30 s)', async () => {
    for (const job of [{ id: 7 }, { id: 7, phase: 'scanning', current_file: 'DCIM/A.JPG' }, { id: 7, phase: 'copying' }, { id: 7, phase: 'copying', current_file: '' }]) {
      const w = world({ lock: LOCK, alive: [4321], state: () => ({ jobs: [job] }) });
      assert.equal(await stopCommand(w.deps), 1, JSON.stringify(job));
      assert.deepEqual(w.out, [STOPPING_SAID], JSON.stringify(job));
      assert.deepEqual(w.err, ['AIM did not stop within 45 s']);
      assert.ok(w.clock() >= 45_000 && w.clock() < 46_000, String(w.clock()));
    }
  });

  it('says AIM stopped without a word about files when the lock goes while a job with no file is still listed', async () => {
    const w = world({ lock: LOCK, alive: [4321], releasedAfterPolls: 100, state: () => ({ jobs: [{ id: 7, phase: 'mounting' }] }) });
    assert.equal(await stopCommand(w.deps), 0);
    assert.deepEqual(w.out, [STOPPING_SAID, 'AIM stopped']);
  });

  it('gives up 45 s after the last time it saw a job running, and says what it said', async () => {
    const w = world({ lock: LOCK, alive: [4321], state: (clock) => ({ jobs: clock < 100_000 ? [COPYING] : [] }) });
    assert.equal(await stopCommand(w.deps), 1);
    assert.deepEqual(w.out, [FINISHING_SAID]);
    assert.deepEqual(w.err, ['AIM did not stop within 45 s']);
    assert.ok(w.clock() >= 145_000 - 6000 && w.clock() < 151_000, String(w.clock()));
  });

  it('does not ask for the state before a stop has taken 2 s, then every 5 s: a stop that is quick is as it was', async () => {
    const quick = world({ lock: LOCK, alive: [4321], releasedAfterPolls: 3, state: () => ({ jobs: [COPYING] }) });
    assert.equal(await stopCommand(quick.deps), 0);
    assert.deepEqual(quick.gets, []);
    assert.deepEqual(quick.out, ['AIM stopped']);

    const slow = world({ lock: LOCK, alive: [4321], releasedAfterPolls: 60, state: () => ({ jobs: [] }) });
    assert.equal(await stopCommand(slow.deps), 0);
    assert.deepEqual(slow.gets.map((get) => get.at), [2000, 7000]);
  });

  it('a state that cannot be read, or has no job running, is not "finishing": the 45 s are as before', async () => {
    for (const state of [undefined, () => new Error('socket hang up'), () => ({}), () => ({ jobs: 'x' }), () => ({ jobs: [] })]) {
      const w = world({ lock: LOCK, alive: [4321], state });
      assert.equal(await stopCommand(w.deps), 1);
      assert.deepEqual(w.out, []);
      assert.deepEqual(w.err, ['AIM did not stop within 45 s']);
      assert.ok(w.clock() >= 45_000 && w.clock() < 46_000, String(w.clock()));
    }
  });

  it('reports a worker that refuses the request, and one whose token cannot be read, with exit 1', async () => {
    const refused = world({ lock: LOCK, alive: [4321], answer: { status: 401 } });
    assert.equal(await stopCommand(refused.deps), 1);
    assert.deepEqual(refused.err, ['The worker answered 401 to the stop request']);
    const noToken = world({ lock: LOCK, alive: [4321], token: null });
    assert.equal(await stopCommand(noToken.deps), 1);
    assert.equal(noToken.err.length, 1);
    assert.ok(noToken.err[0].startsWith('Could not read the worker token'), noToken.err[0]);
  });

  it('reports any other failure of the request with exit 1', async () => {
    const w = world({ lock: LOCK, alive: [4321], answer: new Error('socket hang up') });
    assert.equal(await stopCommand(w.deps), 1);
    assert.deepEqual(w.err, ['Could not ask AIM to stop: socket hang up']);
  });

  it('finds the Windows config folder and the worker URL the way the worker does', async () => {
    const env = { ProgramData: 'D:\\PD', AIM_WORKER_URL: 'http://127.0.0.1:9100' };
    const w = world({ lock: LOCK, alive: [4321], releasedAfterPolls: 1, platform: 'win32', env, configDir: 'D:\\PD\\AIM' });
    assert.equal(await stopCommand(w.deps), 0);
    assert.equal(w.posts[0].url, 'http://127.0.0.1:9100/shutdown');
  });

  it('names the variable when there is no config folder to look in (macOS without AIM_CONFIG_DIR)', async () => {
    const w = world({ platform: 'darwin', env: {} });
    assert.equal(await stopCommand(w.deps), 1);
    assert.equal(w.err.length, 1);
    assert.ok(w.err[0].includes('AIM_CONFIG_DIR'), w.err[0]);
  });
});

describe('the entry point', () => {
  it('prints a usage line and exits 2 for an argument it does not know', async () => {
    const child = spawn(process.execPath, [join(import.meta.dirname, 'start.mjs'), 'frobnicate'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 2);
    assert.ok(stderr.includes('Usage: node start.mjs [stop]'), stderr);
  });

  it('stop without a running AIM says so and exits 1 (a config folder with no lock)', { timeout: 20_000 }, async () => {
    const child = spawn(process.execPath, [join(import.meta.dirname, 'start.mjs'), 'stop'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, AIM_CONFIG_DIR: dir },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 1);
    assert.equal(stderr.trim(), 'AIM is not running');
    assert.equal(existsSync(join(dir, 'aim.lock')), false);
    await writeFile(join(dir, 'unused'), '');
  });
});

describe('defaultConfigDir in desktop mode: the twin of the core per-user folders', () => {
  const user = { USERPROFILE: 'C:\\Users\\José Müller', LOCALAPPDATA: 'C:\\Users\\José Müller\\AppData\\Local', HOME: '/home/jose' };
  // [platform, env, the folder, or undefined for a refusal]
  const rows = [
    ['win32', { AIM_DESKTOP: '1', ...user }, 'C:\\Users\\José Müller\\AppData\\Local\\AIM\\config'],
    ['win32', { AIM_DESKTOP: '1', USERPROFILE: 'D:\\Users\\a' }, 'D:\\Users\\a\\AppData\\Local\\AIM\\config'],
    ['win32', { AIM_DESKTOP: '1', LOCALAPPDATA: '', USERPROFILE: 'D:\\Users\\a' }, 'D:\\Users\\a\\AppData\\Local\\AIM\\config'],
    ['win32', { AIM_DESKTOP: '1', LOCALAPPDATA: 'D:\\L\\', ProgramData: 'E:\\PD' }, 'D:\\L\\AIM\\config'],
    ['win32', { AIM_DESKTOP: '1' }, undefined],
    ['win32', { AIM_DESKTOP: '1', AIM_CONFIG_DIR: 'E:\\mine', ...user }, 'E:\\mine'],
    ['win32', { AIM_DESKTOP: '0', ...user, ProgramData: 'D:\\PD' }, 'D:\\PD\\AIM'],
    ['win32', { AIM_DESKTOP: 'true', ...user }, 'C:\\ProgramData\\AIM'],
    ['linux', { AIM_DESKTOP: '1', HOME: '/home/jose' }, '/home/jose/.local/share/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', HOME: '/home/ana' }, '/home/ana/.local/share/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', HOME: '/home/ana/' }, '/home/ana/.local/share/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', HOME: '/home/jose', XDG_DATA_HOME: '/data/xdg' }, '/data/xdg/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', HOME: '/home/ana', XDG_DATA_HOME: '/data' }, '/data/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', HOME: '/home/jose', XDG_DATA_HOME: '/data/xdg/' }, '/data/xdg/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', HOME: '/home/jose', XDG_DATA_HOME: 'rel' }, '/home/jose/.local/share/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', HOME: '/home/jose', XDG_DATA_HOME: '' }, '/home/jose/.local/share/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', HOME: '/home/José Müller', XDG_DATA_HOME: '/mnt/Données AIM' }, '/mnt/Données AIM/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', HOME: '/home/José Müller' }, '/home/José Müller/.local/share/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', XDG_DATA_HOME: '/data/xdg' }, '/data/xdg/AIM/config'],
    ['linux', { AIM_DESKTOP: '1', AIM_CONFIG_DIR: '/mine', HOME: '/home/jose' }, '/mine'],
    // Without AIM_DESKTOP=1 a Linux start is the server: /config, whatever else is set.
    ['linux', { AIM_DESKTOP: '', HOME: '/home/jose', XDG_DATA_HOME: '/data/xdg' }, '/config'],
    ['linux', { AIM_DESKTOP: '0', HOME: '/home/jose' }, '/config'],
    ['linux', { HOME: '/home/jose' }, '/config'],
    ['darwin', { AIM_DESKTOP: '1', HOME: '/Users/x' }, undefined],
    ['darwin', { AIM_DESKTOP: '1', AIM_CONFIG_DIR: '/Users/x/aim' }, '/Users/x/aim'],
  ];

  for (const [platform, env, expected] of rows) {
    it(`${platform} ${JSON.stringify(env)} is ${expected === undefined ? 'a refusal' : expected}, as the core says`, () => {
      if (expected === undefined) {
        assert.throws(() => defaultConfigDir(platform, env), /AIM_CONFIG_DIR/);
        assert.throws(() => configDirOf(env, platform), /AIM_CONFIG_DIR/);
      } else {
        assert.equal(defaultConfigDir(platform, env), expected);
        assert.equal(configDirOf(env, platform), expected);
      }
    });
  }
});
