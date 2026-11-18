// scripts/web-entry.mjs (Task 211, design 6.2): the file the supervisor starts for the web on every platform. With `AIM_PARENT_WATCH=1` it exits when its standard input
// ends (the supervisor, which holds the other end of the pipe, is gone); otherwise it never reads standard input and only loads Next's standalone server, found from its
// own folder. The first block drives `main` with fakes; the second runs the real file, copied beside a stub `web/apps/web/server.js`, on both machines.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { SERVER_FILE, main, watchInputEnd, watchesParent } from './web-entry.mjs';

describe('web-entry.mjs with fakes', () => {
  it('the watch is on only for AIM_PARENT_WATCH=1', () => {
    assert.equal(watchesParent({ AIM_PARENT_WATCH: '1' }), true);
    for (const value of [undefined, '', '0', 'true', '11']) assert.equal(watchesParent({ AIM_PARENT_WATCH: value }), false, String(value));
  });

  it('watchInputEnd calls back once, however the input says it ended, and throws away what arrives', () => {
    const input = new PassThrough();
    let ended = 0;
    watchInputEnd(input, () => {
      ended += 1;
    });
    input.write('whatever the pipe carries');
    assert.equal(ended, 0);
    input.end();
    input.emit('close');
    input.emit('error', new Error('EPIPE'));
    assert.equal(ended, 1);
  });

  it('an input that fails is an end too', () => {
    const input = new EventEmitter();
    input.resume = () => undefined;
    let ended = 0;
    watchInputEnd(input, () => {
      ended += 1;
    });
    input.emit('error', new Error('EPIPE'));
    assert.equal(ended, 1);
  });

  it('with the variable it exits 0 when the input ends, and loads the server file beside it', async () => {
    const input = new PassThrough();
    const loaded = [];
    const exits = [];
    await main({ env: { AIM_PARENT_WATCH: '1' }, dir: join(tmpdir(), 'folder'), inputOf: () => input, exit: (code) => exits.push(code), load: (file) => loaded.push(file) });
    assert.deepEqual(loaded, [join(tmpdir(), 'folder', SERVER_FILE)]);
    assert.deepEqual(exits, []);
    const ended = new Promise((resolve) => input.on('end', resolve));
    input.end();
    await ended;
    assert.deepEqual(exits, [0]);
  });

  it('without the variable standard input is never read (a closed one stops nothing) and the server is still loaded', async () => {
    const input = new PassThrough();
    const loaded = [];
    const exits = [];
    let asked = 0;
    const inputOf = () => {
      asked += 1;
      return input;
    };
    await main({ env: {}, dir: join(tmpdir(), 'folder'), inputOf, exit: (code) => exits.push(code), load: (file) => loaded.push(file) });
    await main({ env: { AIM_PARENT_WATCH: '0' }, dir: join(tmpdir(), 'folder'), inputOf, exit: (code) => exits.push(code), load: (file) => loaded.push(file) });
    input.end();
    input.emit('close');
    assert.equal(asked, 0, 'standard input is not even evaluated');
    assert.equal(input.listenerCount('end'), 0, 'no listener');
    assert.equal(input.isPaused(), false);
    assert.deepEqual(exits, []);
    assert.deepEqual(loaded, [join(tmpdir(), 'folder', SERVER_FILE), join(tmpdir(), 'folder', SERVER_FILE)]);
  });

  it('the server is the standalone one, relative to the folder of web-entry.mjs', () => {
    assert.equal(SERVER_FILE, join('web', 'apps', 'web', 'server.js'));
  });
});

// The server stand-in is what Next's `server.js` is to web-entry.mjs: a file it loads. It records that it ran and its environment, and stays until `<ready>.quit` exists,
// when it exits 7: a code the watch never gives, so an exit by the watch and an exit of the server can be told apart.
const SERVER_STUB = `
import { existsSync, writeFileSync } from 'node:fs';
const ready = process.env.STUB_READY;
writeFileSync(ready, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
setInterval(() => existsSync(ready + '.quit') && process.exit(7), 20);
`;

// A preload that records every evaluation of process.stdin (the stream is created by the first one) without evaluating it itself.
const HOOK = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const real = Object.getOwnPropertyDescriptor(process, 'stdin').get;
const marker = join(process.env.HOOK_DIR, 'touched');
Object.defineProperty(process, 'stdin', { configurable: true, get() { appendFileSync(marker, 'x'); return real.call(process); } });
`;

describe('the real web-entry.mjs beside a stub server (both machines)', () => {
  let dir;
  const started = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-web-entry-'));
    await mkdir(join(dir, 'web', 'apps', 'web'), { recursive: true });
    await copyFile(join(import.meta.dirname, 'web-entry.mjs'), join(dir, 'web-entry.mjs'));
    await writeFile(join(dir, 'web', 'apps', 'web', 'server.js'), SERVER_STUB);
    await writeFile(join(dir, 'hook.mjs'), HOOK);
  });
  afterEach(async () => {
    for (const child of started.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /**
   * `node web-entry.mjs` from a folder that is not its own, with a pipe as its standard input. With `watched` a preload makes every evaluation of `process.stdin`
   * append a byte to `<dir>/touched` (and still gives the real stream), so a test can tell whether the script ever touched standard input.
   */
  function run(env, { watched = false } = {}) {
    const preload = watched ? ['--import', pathToFileURL(join(dir, 'hook.mjs')).href] : [];
    const child = spawn(process.execPath, [...preload, join(dir, 'web-entry.mjs')], { cwd: tmpdir(), env: { ...process.env, STUB_READY: join(dir, 'ready'), HOOK_DIR: dir, AIM_PARENT_WATCH: undefined, ...env }, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.on('error', () => undefined);
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, stderr })));
    started.push(child);
    return { child, exited };
  }

  async function loaded(ms = 20_000) {
    const deadline = Date.now() + ms;
    while (!existsSync(join(dir, 'ready'))) {
      if (Date.now() > deadline) throw new Error('the stub server was not loaded');
      await sleep(20); // NOSONAR S9382: a poll
    }
    return JSON.parse(await readFile(join(dir, 'ready'), 'utf8'));
  }

  it('with AIM_PARENT_WATCH=1 it loads the server file it is pointed at, then exits 0 when its standard input ends', { timeout: 60_000 }, async () => {
    const { child, exited } = run({ AIM_PARENT_WATCH: '1' });
    await loaded();
    assert.equal(child.exitCode, null, 'it keeps running while the pipe is open');
    child.stdin.end();
    const result = await exited;
    assert.deepEqual({ code: result.code, signal: result.signal }, { code: 0, signal: null }, result.stderr);
  });

  it('without the variable a closed standard input ends nothing: the server runs until it ends itself', { timeout: 60_000 }, async () => {
    const { child, exited } = run({});
    await loaded();
    child.stdin.end();
    // The server stand-in exits 7 once told to; the watch would have exited 0 long before.
    await writeFile(join(dir, 'ready.quit'), '1');
    const result = await exited;
    assert.deepEqual({ code: result.code, signal: result.signal }, { code: 7, signal: null }, result.stderr);
  });

  it('without the variable the real script never evaluates process.stdin (not even to pass it along); with it, it does', { timeout: 20_000 }, async () => {
    const plain = run({}, { watched: true });
    await loaded();
    assert.equal(existsSync(join(dir, 'touched')), false, 'standard input was not touched');
    await writeFile(join(dir, 'ready.quit'), '1');
    assert.equal((await plain.exited).code, 7);

    await rm(join(dir, 'ready'));
    await rm(join(dir, 'ready.quit'));
    const watching = run({ AIM_PARENT_WATCH: '1' }, { watched: true });
    await loaded();
    assert.equal(existsSync(join(dir, 'touched')), true, 'the watch evaluates it');
    watching.child.stdin.end();
    assert.equal((await watching.exited).code, 0);
  });

  it('with the variable set to anything but 1 it does not watch either', { timeout: 60_000 }, async () => {
    const { child, exited } = run({ AIM_PARENT_WATCH: '0' });
    await loaded();
    child.stdin.end();
    await writeFile(join(dir, 'ready.quit'), '1');
    assert.equal((await exited).code, 7);
  });
});
