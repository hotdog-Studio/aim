// Tests for the container supervisor (scripts/start.mjs): real child processes, real signals. The
// first command is the worker (its end ends the container), every later one is a web process the
// supervisor restarts with back-off. These cases only check the wiring to real processes
// and signals and wait on conditions, never on a wall-clock margin; the back-off arithmetic (doubling,
// the ceiling, the stable reset, a stop during a back-off) is pinned with a fake clock in
// scripts/start-supervisor.test.mjs.
// Run with `node --test scripts/start.test.mjs` (`corepack pnpm test:scripts` runs every
// scripts/*.test.mjs). Windows cannot deliver a catchable SIGTERM, so the cases that need one
// run on POSIX only (the Linux preflight and the image build box); their Windows twins, driven through
// `node start.mjs stop` and a worker that serves `POST /shutdown`, are in scripts/start-native.test.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ANNOUNCE_SOURCE, knownAliveWhenWritten, readyPid, stillOurs } from './test-processes.mjs';

// The waits below have no deadline of their own: the runner's timeout of the case that calls one ends the case. A wait that is still going when its case has timed out ends when the
// file's cases are over (it would otherwise keep this file's process running for ever).
const fileOver = new globalThis.AbortController();
after(() => fileOver.abort());

const START = join(import.meta.dirname, 'start.mjs');
const POSIX_ONLY = process.platform === 'win32' && 'POSIX only: Windows has no catchable SIGTERM (its stops are tested in start-stop, start-console and start-job)';
const AUTH_OFF_WARNING = 'Login is disabled (AIM_AUTH=off or an empty AIM_USERNAME)';
// The code the process that dies exits with. Node uses 1 to 14 for its own failures (1 for an
// uncaught exception, which is also the supervisor's fallback), a signal gives 128 + its number
// and a shell 126 or 127: the supervisor can only exit 37 by passing this one on.
const DIED = 37;
// The SIGKILL delay (AIM_START_KILL_AFTER_MS) the escalation test gives the supervisor instead of 38 s.
const KILL_AFTER_MS = 500;
// A short web restart delay so the real-process case does not wait a second, and one no case waits out:
// the supervisor must act on a signal while a restart is pending.
const BACKOFF = { AIM_START_WEB_BACKOFF_MS: '20', AIM_START_WEB_BACKOFF_MAX_MS: '80' };
const SLOW_BACKOFF = { AIM_START_WEB_BACKOFF_MS: '60000', AIM_START_WEB_BACKOFF_MAX_MS: '60000' };

// The fixtures. Each one also exits once its test's directory is gone: afterEach removes it, which
// ends whatever a test left running, whether or not its supervisor was there to stop it.
//
// Writes `<marker>.ready` with its pid once its handler is in place, then waits. On SIGTERM it
// writes `<marker>` and exits with the given code: 0 like the worker after its shutdown, 143 like
// the Next server after its cleanup. With `ignore` it stays, so only a SIGKILL ends it.
const SLEEPER = `
import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
${ANNOUNCE_SOURCE}
const [marker, code = '0'] = process.argv.slice(2);
process.on('SIGTERM', () => {
  writeFileSync(marker, 'SIGTERM');
  if (code !== 'ignore') process.exit(Number(code));
});
announce(marker + '.ready', String(process.pid));
setInterval(() => existsSync(dirname(marker)) || process.exit(0), 50);
`;
// Exits with the given code once the file `<ready>` exists, so the other process's handler is in
// place before the supervisor signals it.
const EXITER = `
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
const [code, ready] = process.argv.slice(2);
setInterval(() => {
  if (existsSync(ready)) process.exit(Number(code));
  if (!existsSync(dirname(ready))) process.exit(0);
}, 20);
`;

// Writes `<marker>.ready`, then follows a script of lifetimes: start number N (counted in `<marker>.log`, one
// line per start with its pid) lives `lifetimes[N]` ms and exits with the given code; once the list is used up
// it stays like the sleeper (SIGTERM exits 0). A list of zeros is a web that crashes at once.
const FLAKY = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
${ANNOUNCE_SOURCE}
const [marker, code, list] = process.argv.slice(2);
const lifetimes = JSON.parse(list);
appendFileSync(marker + '.log', process.pid + '\\n');
const start = readFileSync(marker + '.log', 'utf8').split('\\n').length - 2;
announce(marker + '.ready', String(process.pid));
process.on('SIGTERM', () => process.exit(0));
if (start < lifetimes.length) setTimeout(() => process.exit(Number(code)), lifetimes[start]);
setInterval(() => existsSync(dirname(marker)) || process.exit(0), 50);
`;

let dir;
/** The supervisors the current test started (see afterEach). */
const supervisors = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-start-'));
  await writeFile(join(dir, 'sleeper.mjs'), SLEEPER);
  await writeFile(join(dir, 'exiter.mjs'), EXITER);
  await writeFile(join(dir, 'flaky.mjs'), FLAKY);
});

// A test that fails before its supervisor has exited leaves the supervisor and its children
// running, and `node --test` would wait for them for ever: a red `test:scripts` would hang the
// Jenkins stage instead of failing it. So every supervisor still running is killed, and the
// directory goes, which ends its children.
afterEach(async () => {
  const started = supervisors.splice(0);
  for (const { child } of started) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stderr.destroy();
  }
  await Promise.all(started.map(({ exited }) => exited.catch(() => undefined)));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const sleeper = (name, code = 0) => [process.execPath, join(dir, 'sleeper.mjs'), join(dir, name), String(code)];
/** Exits with `code` once the sleeper `after` is ready. */
const exiter = (code, after) => [process.execPath, join(dir, 'exiter.mjs'), String(code), join(dir, `${after}.ready`)];
/** A web that lives `lifetimes[n]` ms on its n-th start and exits DIED, then stays up. */
const flaky = (name, lifetimes) => [process.execPath, join(dir, 'flaky.mjs'), join(dir, name), String(DIED), JSON.stringify(lifetimes)];
/** How many times `flaky(name, …)` has been started. */
const starts = (name) => (existsSync(join(dir, `${name}.log`)) ? readFileSync(join(dir, `${name}.log`), 'utf8').trim().split('\n').length : 0);

/** Starts start.mjs with these commands; `exited` resolves with its code, stderr and run time. */
function startSupervisor(cmds, env = {}) {
  const started = Date.now();
  const child = spawn(process.execPath, [START], {
    env: { ...process.env, AIM_AUTH: '', AIM_START_KILL_AFTER_MS: '', ...env, AIM_START_CMDS: JSON.stringify(cmds) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stderr, ms: Date.now() - started }));
  });
  supervisors.push({ child, exited });
  return { child, exited, stderr: () => stderr };
}

/** The back-off delays the supervisor has announced so far, in ms. */
const delaysOf = (stderr) => [...stderr.matchAll(/restarting in (\d+) ms/g)].map((m) => Number(m[1]));

// The two waits below have no deadline of their own: the runner's timeout of the case that calls them ends a wait that never comes true.
async function waitUntil(check) {
  while (!check()) await sleep(20, undefined, { signal: fileOver.signal }); // NOSONAR S9382: a poll
}

async function waitFor(file) {
  while (!existsSync(file)) await sleep(20, undefined, { signal: fileOver.signal }); // NOSONAR S9382: a poll
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('start.mjs', () => {
  it('stops the web and exits with the code of the worker when the worker dies', { timeout: 20_000 }, async () => {
    const { exited } = startSupervisor([exiter(DIED, 'a'), sleeper('a')]);
    await waitFor(join(dir, 'a.ready'));
    const pid = await readyPid(join(dir, 'a.ready'));
    // Windows gives a dead pid to the next process, so the pid alone cannot show the web is gone: it counts as gone unless the process
    // holding the pid now was created before the web wrote its ready file.
    const web = knownAliveWhenWritten([pid], join(dir, 'a.ready'));

    const result = await exited;
    assert.equal(result.code, DIED);
    assert.deepEqual(await stillOurs(web), []);
    assert.ok(result.stderr.includes(`exited with ${DIED}; stopping the rest`), result.stderr);
    assert.ok(!result.stderr.includes(AUTH_OFF_WARNING));
    assert.equal(delaysOf(result.stderr).length, 0, 'a web stopped with the worker is not restarted');
    // On Windows the stop is a plain kill: the sleeper's handler never runs.
    if (process.platform !== 'win32') assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'SIGTERM');
  });

  it('stops the web and exits 1 when the worker cannot be started', { timeout: 30_000 }, async () => {
    const { exited } = startSupervisor([['aim-no-such-command'], sleeper('a')]);

    const result = await exited;
    assert.equal(result.code, 1);
    // The line tells this apart from the supervisor crashing, which also exits 1.
    assert.ok(
      result.stderr.includes('start: aim-no-such-command could not start (spawn aim-no-such-command ENOENT); stopping the rest'),
      result.stderr,
    );
  });

  it('forwards SIGTERM to both processes and exits 0 when both stop cleanly', { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
    const { child, exited } = startSupervisor([sleeper('a'), sleeper('b')]);
    await waitFor(join(dir, 'a.ready'));
    await waitFor(join(dir, 'b.ready'));

    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 0);
    assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'SIGTERM');
    assert.equal(await readFile(join(dir, 'b'), 'utf8'), 'SIGTERM');
  });

  it('counts 143 after a forwarded SIGTERM as a clean stop, as the Next server exits', { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
    const { child, exited } = startSupervisor([sleeper('a'), sleeper('b', 143)]);
    await waitFor(join(dir, 'a.ready'));
    await waitFor(join(dir, 'b.ready'));

    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 0);
    assert.equal(await readFile(join(dir, 'b'), 'utf8'), 'SIGTERM');
  });

  it('passes a failed shutdown on after a forwarded SIGTERM', { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
    const { child, exited } = startSupervisor([sleeper('a', DIED), sleeper('b')]);
    await waitFor(join(dir, 'a.ready'));
    await waitFor(join(dir, 'b.ready'));

    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, DIED);
  });

  it('kills a process that ignores SIGTERM once the kill delay is up', { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
    const { exited } = startSupervisor([exiter(DIED, 'a'), sleeper('a', 'ignore')], {
      AIM_START_KILL_AFTER_MS: String(KILL_AFTER_MS),
    });
    await waitFor(join(dir, 'a.ready'));
    const pid = await readyPid(join(dir, 'a.ready'));

    const result = await exited;
    assert.equal(result.code, DIED);
    // It was asked to stop first, stayed, and was gone once the delay was up.
    assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'SIGTERM');
    assert.ok(result.ms >= KILL_AFTER_MS, `took ${result.ms} ms`);
    assert.equal(isRunning(pid), false);
  });

  it('restarts a web that died while the worker keeps running', { timeout: 20_000 }, async () => {
    const sup = startSupervisor([sleeper('worker'), flaky('web', [0])], BACKOFF);
    await waitFor(join(dir, 'worker.ready'));
    const workerPid = await readyPid(join(dir, 'worker.ready'));

    await waitUntil(() => starts('web') >= 2);
    // The first web is dead, the second is up, and nothing else was touched.
    assert.equal(isRunning(workerPid), true);
    assert.equal(sup.child.exitCode, null);
    assert.equal(existsSync(join(dir, 'worker')), false, 'the worker was never asked to stop');
    assert.ok(sup.stderr().includes(`exited with ${DIED}; restarting in 20 ms`), sup.stderr());
    assert.ok(!sup.stderr().includes('stopping the rest'));

    if (process.platform !== 'win32') {
      // The second web logs its start before it installs its SIGTERM handler, and writes `.ready` after the log: wait for the ready file of THAT start, or the signal can arrive
      // first and kill it (a code of null, which the supervisor turns into 1). It was a race of this test on the base too.
      await waitUntil(() => existsSync(join(dir, 'web.ready')) && readFileSync(join(dir, 'web.ready'), 'utf8') === readFileSync(join(dir, 'web.log'), 'utf8').trim().split('\n').at(-1));
      sup.child.kill('SIGTERM');
      const result = await sup.exited;
      assert.equal(result.code, 0);
      assert.equal(isRunning(workerPid), false);
    }
  });

  it('exits 0 on SIGTERM while the web waits to restart', { skip: POSIX_ONLY, timeout: 20_000 }, async () => {
    const sup = startSupervisor([sleeper('worker'), flaky('web', [0])], SLOW_BACKOFF);
    await waitUntil(() => delaysOf(sup.stderr()).length >= 1);
    // The web has died at once, long before a slow worker (a loaded machine) has installed its SIGTERM handler: a worker that the signal reaches first is killed, its code is
    // null and the supervisor exits 1. That was a race of this test on the base too; the signal is sent when the worker is ready.
    await waitFor(join(dir, 'worker.ready'));
    sup.child.kill('SIGTERM');
    const result = await sup.exited;
    assert.equal(result.code, 0);
    assert.equal(starts('web'), 1);
  });

  it('warns about an AIM_START_KILL_AFTER_MS it cannot use and still supervises', { timeout: 30_000 }, async () => {
    const { exited } = startSupervisor([exiter(DIED, 'a'), sleeper('a')], { AIM_START_KILL_AFTER_MS: '-5' });
    const result = await exited;
    assert.equal(result.code, DIED);
    assert.ok(result.stderr.includes('AIM_START_KILL_AFTER_MS=-5 is not a positive whole number of milliseconds; using 38000'), result.stderr);
  });

  it('warns at start that AIM_AUTH=off disables login', { timeout: 30_000 }, async () => {
    const { exited } = startSupervisor([exiter(DIED, 'a'), sleeper('a')], { AIM_AUTH: 'off' });
    const result = await exited;
    assert.equal(result.code, DIED);
    assert.equal(result.stderr.split(AUTH_OFF_WARNING).length - 1, 1, result.stderr);
  });

  it('warns at start that an empty AIM_USERNAME disables login', { timeout: 30_000 }, async () => {
    const { exited } = startSupervisor([exiter(DIED, 'a'), sleeper('a')], { AIM_USERNAME: '' });
    const result = await exited;
    assert.equal(result.code, DIED);
    assert.equal(result.stderr.split(AUTH_OFF_WARNING).length - 1, 1, result.stderr);
  });
});
