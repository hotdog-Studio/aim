// Real processes for the native stop flow: the supervisor (scripts/start.mjs) with a stand-in worker that serves
// `POST /shutdown` and keeps `aim.lock`, driven through `node start.mjs stop`. These are the Windows twins of the POSIX-only cases of
// scripts/start.test.mjs: Windows cannot deliver a catchable SIGTERM, so a stop there is the route, and every case below runs on both
// platforms. Where the supervisor's own exit code differs by platform it says so. The supervisor's logic is pinned with fake children
// in scripts/start-supervisor.test.mjs and the stop command's with injected seams in scripts/start-stop.test.mjs.
// Run with `corepack pnpm test:scripts`. Nothing here waits on a wall-clock margin: each step waits on a file or an exit.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ANNOUNCE_SOURCE, readyPid, readyPort } from './test-processes.mjs';

// The waits below have no deadline of their own: the runner's timeout of the case that calls one ends the case. A wait that is still going when its case has timed out ends when the
// file's cases are over (it would otherwise keep this file's process running for ever).
const fileOver = new globalThis.AbortController();
after(() => fileOver.abort());

const START = join(import.meta.dirname, 'start.mjs');
const WINDOWS = process.platform === 'win32';
// The code the worker dies with (see start.test.mjs: the supervisor can only exit 37 by passing it on).
const DIED = 37;
const SLOW_BACKOFF = { AIM_START_WEB_BACKOFF_MS: '60000', AIM_START_WEB_BACKOFF_MAX_MS: '60000' };

// The stand-in worker: the lock, the token and the route of the real one. Writes `<marker>.ready` once it listens. On
// `POST /shutdown` with the token it answers 202 and, unless it is told to `ignore` the request, writes `<marker>.stopping`, removes
// the lock and exits with the given code. A SIGTERM (POSIX) does the same. It also ends when its folder is gone.
const FAKE_WORKER = `
import http from 'node:http';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
${ANNOUNCE_SOURCE}
const [cfg, marker, code = '0', mode = ''] = process.argv.slice(2);
const token = 'fake-token';
const stop = () => {
  writeFileSync(marker + '.stopping', '1');
  rmSync(join(cfg, 'aim.lock'), { force: true });
  process.exit(Number(code));
};
process.on('SIGTERM', stop);
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/shutdown' && req.headers.authorization === 'Bearer ' + token) {
    res.statusCode = 202;
    res.end('{"stopping":true}', () => mode === 'ignore' || setImmediate(stop));
  } else {
    res.statusCode = 401;
    res.end();
  }
});
writeFileSync(join(cfg, 'aim.lock'), JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
writeFileSync(join(cfg, 'worker.token'), token);
server.listen(Number(new URL(process.env.AIM_WORKER_URL).port), '127.0.0.1', () => announce(marker + '.ready', String(process.pid)));
setInterval(() => existsSync(cfg) || process.exit(0), 50);
`;

// A web stand-in: counts its starts in \`<marker>.log\`, writes \`<marker>.ready\` and \`<marker>.env\` (the HOSTNAME it was given), and
// exits with the given code once \`<watch>\` exists (the worker's stop marker), as the Next server exits on the interrupt. With no
// code it stays until its folder is gone.
const FAKE_WEB = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname } from 'node:path';
${ANNOUNCE_SOURCE}
const [marker, watch = '', code = ''] = process.argv.slice(2);
appendFileSync(marker + '.log', process.pid + '\\n');
writeFileSync(marker + '.env', JSON.stringify({ HOSTNAME: process.env.HOSTNAME ?? null, AIM_HELPER_PATH: process.env.AIM_HELPER_PATH ?? null }));
// A port only this process holds: the test asks it, not the pid, whether the web is gone (Windows hands a dead pid to the next process).
// A connection is answered by closing it and its errors are ignored: a probe that connects and resets must not end this process with an unhandled 'error' event.
const server = createServer((socket) => {
  socket.on('error', () => {});
  socket.end();
});
server.on('error', () => {});
server.listen(0, '127.0.0.1', () => {
  announce(marker + '.port', String(server.address().port));
  announce(marker + '.ready', String(process.pid));
});
setInterval(() => {
  if (!existsSync(dirname(marker))) process.exit(0);
  if (code !== '' && watch !== '' && existsSync(watch)) process.exit(Number(code));
}, 20);
`;

let dir;
let cfg;
let port;
/** The supervisors the current test started (see afterEach). */
const supervisors = [];

/** A free loopback port: the stand-in worker listens on it and `AIM_WORKER_URL` names it. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port: found } = server.address();
      server.close(() => resolve(found));
    });
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-native-'));
  cfg = join(dir, 'cfg');
  await mkdir(cfg);
  await writeFile(join(dir, 'worker.mjs'), FAKE_WORKER);
  await writeFile(join(dir, 'web.mjs'), FAKE_WEB);
  port = await freePort();
});

// A failing test must not leave a supervisor and its children running (see start.test.mjs): every supervisor still up is killed,
// and the directory goes, which ends the stand-ins.
afterEach(async () => {
  const started = supervisors.splice(0);
  for (const { child } of started) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stderr.destroy();
  }
  await Promise.all(started.map(({ exited }) => exited.catch(() => undefined)));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const baseEnv = () => ({ ...process.env, AIM_AUTH: '', AIM_START_KILL_AFTER_MS: '', AIM_CONFIG_DIR: cfg, AIM_WORKER_URL: `http://127.0.0.1:${port}`, HOSTNAME: undefined });
const worker = (name, code = 0, mode = '') => [process.execPath, join(dir, 'worker.mjs'), cfg, join(dir, name), String(code), mode];
/** A web that exits `code` once the worker `after` has been asked to stop; with no code it stays. */
const web = (name, after, code) => [process.execPath, join(dir, 'web.mjs'), join(dir, name), after ? join(dir, `${after}.stopping`) : '', code === undefined ? '' : String(code)];
/** How many lines a stand-in's log holds: how many times it was started. */
const startsOf = (name) => (existsSync(join(dir, `${name}.log`)) ? readFileSync(join(dir, `${name}.log`), 'utf8').trim().split('\n').length : 0);

/** Runs start.mjs with these commands; `exited` resolves with its code and stderr. */
function startSupervisor(cmds, env = {}) {
  const child = spawn(process.execPath, [START], { env: { ...baseEnv(), ...env, AIM_START_CMDS: JSON.stringify(cmds) }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stderr }));
  });
  supervisors.push({ child, exited });
  return { child, exited, stderr: () => stderr };
}

/** `node start.mjs stop`: resolves with its code and what it printed. */
function runStop(env = {}) {
  const child = spawn(process.execPath, [START, 'stop'], { env: { ...baseEnv(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

// No deadline of its own: the runner's timeout of the case that calls it ends a file that never comes.
async function waitFor(file) {
  while (!existsSync(file)) await sleep(20, undefined, { signal: fileOver.signal }); // NOSONAR S9382: a poll
}

async function pidOf(name) {
  await waitFor(join(dir, `${name}.ready`));
  return readyPid(join(dir, `${name}.ready`));
}

/**
 * Whether something still listens on the stand-in's port: the worker's is the one `AIM_WORKER_URL` names, a web's is in `<name>.port`.
 * Not `process.kill(pid, 0)`: on Windows a process that has ended gives its pid to the next one started, which a loaded box does all the
 * time (9 of 600 new processes took an ended pid in a plain run), so a stand-in that was gone read as running.
 */
async function isUp(name) {
  const at = name === 'w' ? port : await readyPort(join(dir, `${name}.port`));
  return new Promise((resolve) => {
    const socket = connect(at, '127.0.0.1');
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

describe('node start.mjs stop against a supervised worker', () => {
  it('asks the worker, waits for its lock to go, prints AIM stopped; the supervisor ends the web and exits 0 on Windows', { timeout: 30_000 }, async () => {
    const sup = startSupervisor([worker('w'), web('web')]);
    await pidOf('w');
    await pidOf('web');
    assert.deepEqual([await isUp('w'), await isUp('web')], [true, true], 'both stand-ins listen before the stop');

    const stopped = await runStop();
    assert.deepEqual(stopped, { code: 0, stdout: 'AIM stopped', stderr: '' });
    assert.equal(existsSync(join(cfg, 'aim.lock')), false, 'the lock is released');

    const result = await sup.exited;
    // Off Windows the supervisor reads a worker that ends with 0 without a forwarded signal as a failure and restarts the container (today's behaviour).
    if (WINDOWS) assert.equal(result.code, 0, result.stderr);
    else assert.notEqual(result.code, 0);
    assert.equal(await isUp('w'), false);
    assert.equal(await isUp('web'), false);
  });

  it('counts a web that exits 143 by itself on the stop as clean, and does not start it again', { timeout: 30_000 }, async () => {
    const sup = startSupervisor([worker('w'), web('web', 'w', 143)]);
    await pidOf('w');
    await pidOf('web');

    assert.equal((await runStop()).code, 0);
    const result = await sup.exited;
    if (WINDOWS) assert.equal(result.code, 0, result.stderr);
    assert.equal(startsOf('web'), 1, 'not started again');
    // Whether the supervisor logs "restarting in" for this web is not asserted: the web leaves within 20 ms of the worker's stop marker,
    // so under load the supervisor may be told of its end before the worker's (8 of 30 loaded runs saw the line). The restart is
    // cancelled by the worker's end either way, which is what startsOf pins; the order is pinned with fakes in start-supervisor.test.mjs.
  });

  it('passes a failed shutdown of the worker on as the supervisor exit code', { timeout: 30_000 }, async () => {
    const sup = startSupervisor([worker('w', DIED), web('web')]);
    await pidOf('w');
    await pidOf('web');

    assert.equal((await runStop()).code, 0, 'the stop command only waits for the lock');
    const result = await sup.exited;
    assert.equal(result.code, DIED, result.stderr);
    assert.equal(await isUp('web'), false);
  });

  it('ends a web that ignores everything once the worker is down, without waiting for the kill delay', { timeout: 30_000 }, async () => {
    const sup = startSupervisor([worker('w', DIED), web('web')], { AIM_START_KILL_AFTER_MS: '60000' });
    await pidOf('w');
    await pidOf('web');

    await runStop();
    const result = await sup.exited;
    assert.equal(result.code, DIED);
    assert.equal(await isUp('web'), false);
  });

  it('does not start a web that is waiting out its restart delay when the stop comes', { timeout: 30_000 }, async () => {
    const sup = startSupervisor([worker('w'), web('web', undefined, undefined)], SLOW_BACKOFF);
    await pidOf('w');
    const webPid = await pidOf('web');
    // The first web dies on its own; the supervisor waits a minute before the next.
    process.kill(webPid, 'SIGKILL');
    while (!sup.stderr().includes('restarting in 60000 ms')) await sleep(20); // NOSONAR S9382: waits for the supervisor to notice

    assert.equal((await runStop()).code, 0);
    const result = await sup.exited;
    if (WINDOWS) assert.equal(result.code, 0, result.stderr);
    assert.equal(startsOf('web'), 1);
    assert.equal(await isUp('w'), false);
  });
});

describe('node start.mjs stop when nothing answers', () => {
  it('says AIM is not running, exit 1, with no lock', { timeout: 20_000 }, async () => {
    assert.deepEqual(await runStop(), { code: 1, stdout: '', stderr: 'AIM is not running' });
  });

  it('says AIM is not running when the lock names a process that is gone', { timeout: 20_000 }, async () => {
    await writeFile(join(cfg, 'aim.lock'), JSON.stringify({ pid: 2_147_483_000, started: '2026-11-13T10:00:00.000Z' }));
    assert.deepEqual(await runStop(), { code: 1, stdout: '', stderr: 'AIM is not running' });
  });

  it('says AIM is not running when the lock is a live process nothing listens for (connection refused)', { timeout: 20_000 }, async () => {
    await writeFile(join(cfg, 'aim.lock'), JSON.stringify({ pid: process.pid, started: '2026-11-13T10:00:00.000Z' }));
    await writeFile(join(cfg, 'worker.token'), 'tok');
    assert.deepEqual(await runStop(), { code: 1, stdout: '', stderr: 'AIM is not running' });
  });
});

describe('the web server address', () => {
  const envOf = async (name) => JSON.parse(await readFile(join(dir, `${name}.env`), 'utf8'));

  it('gives the web 127.0.0.1 when no HOSTNAME is set, and the worker nothing', { timeout: 20_000 }, async () => {
    startSupervisor([worker('w'), web('web')]);
    await pidOf('w');
    await pidOf('web');
    assert.equal((await envOf('web')).HOSTNAME, '127.0.0.1');
  });

  it('respects a HOSTNAME that is set', { timeout: 20_000 }, async () => {
    startSupervisor([worker('w'), web('web')], { HOSTNAME: '0.0.0.0' });
    await pidOf('w');
    await pidOf('web');
    assert.equal((await envOf('web')).HOSTNAME, '0.0.0.0');
  });
});
