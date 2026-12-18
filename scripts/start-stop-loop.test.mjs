// The design's "to verify" for the stop flow (the Windows compatibility design, 5.6): the worker's own interrupt
// handling and the supervisor's stop request, arriving together on Ctrl+C, end in exit code 0 and no `.dirty-shutdown` marker every
// time. The REAL worker (apps/worker/src/main.ts) runs under the REAL supervisor with a stand-in web, 20 times in a row.
//
// Windows cannot deliver a console interrupt to another process (`process.kill(pid, 'SIGINT')` ends it outright), so there the
// interrupt reaches the worker's own SIGINT/SIGBREAK handler through the test hook `POST /test/interrupt`, sent together with the
// stop request the supervisor would post (`POST /shutdown`). On Linux the interrupt is a real SIGINT to the supervisor, the worker and
// the web, as a terminal sends it to its foreground processes, together with the same request. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ANNOUNCE_SOURCE, knownAlive, readyPid, stillOurs } from './test-processes.mjs';

const { AbortController, fetch } = globalThis;
const START = join(import.meta.dirname, 'start.mjs');
const WORKER_MAIN = join(import.meta.dirname, '..', 'apps', 'worker', 'src', 'main.ts');
const ROUNDS = 20;
const WINDOWS = process.platform === 'win32';

// A web stand-in that, like the Next server, exits 0 on the interrupt it shares with the supervisor and the worker.
const WEB = `
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
${ANNOUNCE_SOURCE}
const [marker] = process.argv.slice(2);
process.on('SIGINT', () => process.exit(0));
announce(marker + '.ready', String(process.pid));
setInterval(() => existsSync(dirname(marker)) || process.exit(0), 50);
`;

let dir;
const supervisors = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-loop-'));
  await writeFile(join(dir, 'web.mjs'), WEB);
});

afterEach(async () => {
  const started = supervisors.splice(0);
  for (const { child } of started) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stderr.destroy();
  }
  await Promise.all(started.map(({ exited }) => exited.catch(() => undefined)));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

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

async function waitFor(check, what, ms = 60_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25); // NOSONAR S9382: a poll
  }
}

/**
 * SIGINT to `pid`, as a terminal sends it to each of its foreground processes. The supervisor, signalled first, forwards the interrupt to
 * its children off win32, and the stand-in web exits on it at once: when this process is descheduled between two kills (a loaded CI host,
 * Jenkins build 63), a target can be gone before its own SIGINT (the web by the forwarded interrupt, the worker by the stop request sent
 * just before). ESRCH is not an error here: the round's checks (exit 0, no marker, no lock, nothing of ours left) still judge how it ended.
 */
function interruptUnlessGone(pid) {
  try {
    process.kill(pid, 'SIGINT');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

/** One round: a fresh config folder, the real worker and a stand-in web under the supervisor, then the stop together with an interrupt. */
async function round(n, port) {
  const cfg = join(dir, `cfg${n}`);
  const fake = join(dir, `fake${n}`);
  const imports = join(dir, `import${n}`);
  await Promise.all([mkdir(cfg), mkdir(fake), mkdir(imports)]);
  const env = {
    ...process.env,
    AIM_AUTH: '',
    AIM_CONFIG_DIR: cfg,
    AIM_ALLOWED_ROOTS: imports,
    AIM_FAKE_DEVICES: fake,
    AIM_TEST_HOOKS: '1',
    AIM_WORKER_URL: `http://127.0.0.1:${port}`,
    AIM_START_CMDS: JSON.stringify([[process.execPath, WORKER_MAIN], [process.execPath, join(dir, 'web.mjs'), join(dir, `web${n}`)]]),
    HOSTNAME: undefined,
  };
  const child = spawn(process.execPath, [START], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  supervisors.push({ child, exited });

  const token = await waitFor(() => readFile(join(cfg, 'worker.token'), 'utf8').then((t) => t.trim() || undefined, () => undefined), 'the worker token');
  const auth = { Authorization: `Bearer ${token}` };
  const url = `http://127.0.0.1:${port}`;
  await waitFor(() => fetch(`${url}/health`, { headers: auth }).then((r) => r.ok, () => false), 'the worker to answer');
  await waitFor(() => existsSync(join(dir, `web${n}.ready`)), 'the web');
  const lock = JSON.parse(await readFile(join(cfg, 'aim.lock'), 'utf8'));
  const webPid = await readyPid(join(dir, `web${n}.ready`));
  // Both alive now: gone later means no process created by this moment holds the pid (Windows gives a dead pid to the next process, R1109).
  const known = knownAlive([lock.pid, webPid]);

  // Together: the request the supervisor posts on Ctrl+C, and the interrupt every process of the console receives.
  const stop = fetch(`${url}/shutdown`, { method: 'POST', headers: auth }).then((r) => r.status);
  let interrupt;
  if (WINDOWS) {
    interrupt = fetch(`${url}/test/interrupt`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ signal: n % 2 === 0 ? 'SIGINT' : 'SIGBREAK' }) }).then((r) => r.status);
  } else {
    for (const pid of [child.pid, lock.pid, webPid]) interruptUnlessGone(pid);
    interrupt = Promise.resolve(204);
  }
  const answers = await Promise.all([stop, interrupt]).catch(() => 'the requests were cut off by the shutdown');
  const giveUp = new AbortController();
  const result = await Promise.race([exited, sleep(60_000, undefined, { signal: giveUp.signal }).then(
      () => ({ code: 'timeout', signal: null }),
      () => undefined,
    )]);
  giveUp.abort();
  return {
    n,
    answers,
    code: result.code,
    marker: existsSync(join(cfg, '.dirty-shutdown')),
    lock: existsSync(join(cfg, 'aim.lock')),
    left: await stillOurs(known),
    stderr,
  };
}

describe('Ctrl+C: the worker interrupt and the supervisor stop request together (design 5.6, "to verify")', () => {
  it(`ends in exit 0 and no .dirty-shutdown marker, ${ROUNDS} times out of ${ROUNDS}`, { timeout: 900_000 }, async () => {
    const port = await freePort();
    const bad = [];
    for (let n = 1; n <= ROUNDS; n += 1) {
      const r = await round(n, port); // NOSONAR S9382: the rounds share the worker port and run one after the other
      const ok = r.code === 0 && !r.marker && !r.lock && r.left.length === 0;
      if (!ok) bad.push(`round ${n}: code ${r.code}, marker ${r.marker}, lock ${r.lock}, still running ${r.left.join(',') || 'none'}, answers ${JSON.stringify(r.answers)}\n${r.stderr}`);
    }
    assert.deepEqual(bad, [], `${ROUNDS - bad.length}/${ROUNDS} rounds ended cleanly:\n${bad.join('\n')}`);
  });
});
