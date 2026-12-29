// The real supervisor (start.mjs) over stand-in children of real processes, for the stop that waits for the file in flight, on both machines: a worker that says over
// its channel that it is finishing is not ended when the kill delay passes, one that goes silent is, and the parent's line `stop now` (Quit now) reaches the worker through its
// route. The logic on fake children is in scripts/start-finish.test.mjs. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import process from 'node:process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

// The waits below have no deadline of their own: the runner's timeout of the case that calls one ends the case. A wait that is still going when its case has timed out ends when the
// file's cases are over (it would otherwise keep this file's process running for ever).
const fileOver = new globalThis.AbortController();
after(() => fileOver.abort());

const START = join(import.meta.dirname, 'start.mjs');

// The stand-in worker: the lock, the token and the route of the real one, and its channel to the supervisor. Its mode (the third argument) says what it does once asked to stop:
// `finish` reports once every 100 ms for 2.5 s, then ends (the file lands); `silent` takes the request and sends nothing, ever; `endless` reports until it is told to quit now,
// which it answers by ending. A SIGTERM (POSIX) or POST /shutdown starts it; the body { "now": true } is Quit now. It writes `<marker>.stopping`, `<marker>.done` (landed) and `<marker>.quit`.
const FAKE_WORKER = `
import http from 'node:http';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [cfg, marker, mode] = process.argv.slice(2);
const token = 'fake-token';
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
let finishing = false;
let sent = 0;
const end = () => {
  rmSync(join(cfg, 'aim.lock'), { force: true });
  process.exit(0);
};
const report = () => process.send?.({ type: 'finishing', file: 'CLIP0001.MP4', bytesDone: (sent += 1000), bytesTotal: 100000000, files: 1 }, () => {});
const begin = () => {
  if (finishing) return;
  finishing = true;
  writeFileSync(marker + '.stopping', '1');
  if (mode === 'silent') return;
  report();
  setInterval(report, 100);
  if (mode === 'finish') {
    setTimeout(() => {
      writeFileSync(marker + '.done', '1');
      end();
    }, 2500);
  }
};
process.on('SIGTERM', begin);
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    if (req.method !== 'POST' || req.url !== '/shutdown' || req.headers.authorization !== 'Bearer ' + token) {
      res.statusCode = 401;
      res.end();
      return;
    }
    const now = body !== '' && JSON.parse(body).now === true;
    res.statusCode = 202;
    res.end('{"stopping":true}', () =>
      setImmediate(() => {
        begin();
        if (now) {
          writeFileSync(marker + '.quit', '1');
          end();
        }
      }),
    );
  });
});
writeFileSync(join(cfg, 'aim.lock'), JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
writeFileSync(join(cfg, 'worker.token'), token);
server.listen(Number(new URL(process.env.AIM_WORKER_URL).port), '127.0.0.1', () => writeFileSync(marker + '.ready', String(process.pid)));
setInterval(() => process.exit(0), 60_000).unref();
`;

// A web stand-in: exits 143 on SIGTERM as the Next server does and ends when the test's folder is gone.
const FAKE_WEB = `
import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const [marker] = process.argv.slice(2);
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
process.on('SIGTERM', () => process.exit(143));
writeFileSync(marker + '.ready', String(process.pid));
setInterval(() => existsSync(dirname(marker)) || process.exit(0), 50);
`;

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

describe('the real supervisor and a worker that is finishing the file in flight (both machines)', () => {
  let dir;
  let cfg;
  let port;
  const supervisors = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aim-finish-'));
    cfg = join(dir, 'cfg');
    await mkdir(cfg);
    await writeFile(join(dir, 'worker.mjs'), FAKE_WORKER);
    await writeFile(join(dir, 'web.mjs'), FAKE_WEB);
    port = await freePort();
  });

  afterEach(async () => {
    const started = supervisors.splice(0);
    for (const { child } of started) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      child.stderr.destroy();
      child.stdout.destroy();
    }
    await Promise.all(started.map(({ exited }) => exited.catch(() => undefined)));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Starts start.mjs under the parent link over the stand-ins; the worker's mode is `mode`, the kill delay 700 ms. */
  function supervise(mode) {
    const cmds = [
      [process.execPath, join(dir, 'worker.mjs'), cfg, join(dir, 'w'), mode],
      [process.execPath, join(dir, 'web.mjs'), join(dir, 'web')],
    ];
    const env = {
      ...process.env,
      AIM_AUTH: '',
      AIM_CONFIG_DIR: cfg,
      AIM_WORKER_URL: `http://127.0.0.1:${port}`,
      AIM_START_KILL_AFTER_MS: '700',
      AIM_PARENT_LINK: 'stdin',
      AIM_START_CMDS: JSON.stringify(cmds),
      HOSTNAME: undefined,
      AIM_LOG_FILE: undefined,
    };
    const child = spawn(process.execPath, [START], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let stdout = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stdin.on('error', () => undefined);
    const exited = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve({ code, signal, stderr, stdout }));
    });
    supervisors.push({ child, exited });
    return { child, exited, stdout: () => stdout, stderr: () => stderr };
  }

  // No deadline of its own: the runner's timeout of the case that calls it ends a file that never comes.
  async function waitFor(file) {
    while (!existsSync(file)) await sleep(20, undefined, { signal: fileOver.signal }); // NOSONAR S9382: a poll
  }
  const ready = async () => {
    await waitFor(join(dir, 'w.ready'));
    await waitFor(join(dir, 'web.ready'));
  };
  const finishingLines = (text) => text.split('\n').filter((line) => line.startsWith('@aim {"type":"finishing"'));

  it('a worker that says it is finishing is not ended when the kill delay passes: the file lands, the supervisor ends in order with exit 0, and the parent heard the reports', { timeout: 30_000 }, async () => {
    const sup = supervise('finish');
    await ready();
    sup.child.stdin.write('stop\n');
    const result = await sup.exited;
    assert.equal(result.code, 0, result.stderr);
    assert.ok(existsSync(join(dir, 'w.done')), 'the file landed: the worker ended by itself, 2.5 s after the stop, with a kill delay of 0.7 s');
    assert.doesNotMatch(result.stderr, /the kill delay .* ran out/);
    const lines = finishingLines(result.stdout);
    assert.ok(lines.length >= 2, result.stdout);
    assert.deepEqual(JSON.parse(lines[0].slice('@aim '.length)), { type: 'finishing', file: 'CLIP0001.MP4', bytesDone: 1000, bytesTotal: 100_000_000, files: 1 });
    assert.ok(lines.length <= 8, `at most twice a second over 2.5 s plus the first: ${lines.length}`);
  });

  it('a worker that gives no sign is ended after the kill delay, as before', { timeout: 30_000 }, async () => {
    const sup = supervise('silent');
    await ready();
    sup.child.stdin.write('stop\n');
    const result = await sup.exited;
    assert.match(result.stderr, /the kill delay \(700 ms\) ran out/);
    assert.equal(existsSync(join(dir, 'w.done')), false);
    assert.equal(finishingLines(result.stdout).length, 0);
  });

  it('the line "stop now" is Quit now: it reaches the worker through its route with { "now": true } and the worker ends at once, though it would never finish', { timeout: 30_000 }, async () => {
    const sup = supervise('endless');
    await ready();
    sup.child.stdin.write('stop\n');
    while (finishingLines(sup.stdout()).length === 0) await sleep(50, undefined, { signal: fileOver.signal }); // NOSONAR S9382: a poll: a report arrives, or the case's timeout ends it
    assert.equal(existsSync(join(dir, 'w.quit')), false, 'it is still finishing: nobody has said Quit now');
    // Longer than the kill delay: alive and finishing keeps it up.
    await sleep(1500);
    assert.equal(sup.child.exitCode, null, 'the supervisor waits');
    sup.child.stdin.write('stop now\n');
    const result = await sup.exited;
    assert.equal(result.code, 0, result.stderr);
    assert.ok(existsSync(join(dir, 'w.quit')), 'the route got { now: true }');
    assert.match(result.stderr, /Quit now/);
    assert.doesNotMatch(result.stderr, /the kill delay .* ran out/);
  });

  it('"stop now" as the first line is a stop as well', { timeout: 30_000 }, async () => {
    const sup = supervise('endless');
    await ready();
    sup.child.stdin.write('stop now\n');
    const result = await sup.exited;
    assert.equal(result.code, 0, result.stderr);
    assert.ok(existsSync(join(dir, 'w.stopping')));
    assert.ok(existsSync(join(dir, 'w.quit')));
  });
});
