// Tests for the container supervisor (scripts/start.mjs): real child processes, real signals.
// Run with `node --test scripts/start.test.mjs` (`corepack pnpm test:scripts` runs every
// scripts/*.test.mjs). Windows cannot deliver a catchable SIGTERM, so the cases that need one
// run on POSIX only (the Linux preflight and the image build box).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const START = join(import.meta.dirname, 'start.mjs');
const POSIX_ONLY = process.platform === 'win32' && 'Windows has no catchable SIGTERM';
const AUTH_OFF_WARNING = 'Login is disabled (AIM_AUTH=off or an empty AIM_USERNAME)';
// The code the process that dies exits with. Node uses 1 to 14 for its own failures (1 for an
// uncaught exception, which is also the supervisor's fallback), a signal gives 128 + its number
// and a shell 126 or 127: the supervisor can only exit 37 by passing this one on.
const DIED = 37;
// The SIGKILL delay (AIM_START_KILL_AFTER_MS) the escalation test gives the supervisor instead of 38 s.
const KILL_AFTER_MS = 500;

// The fixtures. Each one also exits once its test's directory is gone: afterEach removes it, which
// ends whatever a test left running, whether or not its supervisor was there to stop it.
//
// Writes `<marker>.ready` with its pid once its handler is in place, then waits. On SIGTERM it
// writes `<marker>` and exits with the given code: 0 like the worker after its shutdown, 143 like
// the Next server after its cleanup. With `ignore` it stays, so only a SIGKILL ends it.
const SLEEPER = `
import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const [marker, code = '0'] = process.argv.slice(2);
process.on('SIGTERM', () => {
  writeFileSync(marker, 'SIGTERM');
  if (code !== 'ignore') process.exit(Number(code));
});
writeFileSync(marker + '.ready', String(process.pid));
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

let dir;
/** The supervisors the current test started (see afterEach). */
const supervisors = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-start-'));
  await writeFile(join(dir, 'sleeper.mjs'), SLEEPER);
  await writeFile(join(dir, 'exiter.mjs'), EXITER);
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
  return { child, exited };
}

async function waitFor(file, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
    await sleep(20);
  }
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
  it('stops the other process and exits with the code of the one that died', { timeout: 10_000 }, async () => {
    const { exited } = startSupervisor([sleeper('a'), exiter(DIED, 'a')]);
    await waitFor(join(dir, 'a.ready'));
    const pid = Number(await readFile(join(dir, 'a.ready'), 'utf8'));

    const result = await exited;
    assert.equal(result.code, DIED);
    assert.ok(result.ms < 2000, `took ${result.ms} ms`);
    assert.equal(isRunning(pid), false);
    assert.ok(result.stderr.includes(`exited with ${DIED}; stopping the rest`), result.stderr);
    assert.ok(!result.stderr.includes(AUTH_OFF_WARNING));
    // On Windows the stop is a plain kill: the sleeper's handler never runs.
    if (process.platform !== 'win32') assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'SIGTERM');
  });

  it('stops the other process and exits 1 when a command cannot be started', { timeout: 10_000 }, async () => {
    const { exited } = startSupervisor([sleeper('a'), ['aim-no-such-command']]);

    const result = await exited;
    assert.equal(result.code, 1);
    assert.ok(result.ms < 2000, `took ${result.ms} ms`);
    // The line tells this apart from the supervisor crashing, which also exits 1.
    assert.ok(
      result.stderr.includes('start: aim-no-such-command could not start (spawn aim-no-such-command ENOENT); stopping the rest'),
      result.stderr,
    );
  });

  it('forwards SIGTERM to both processes and exits 0 when both stop cleanly', { skip: POSIX_ONLY, timeout: 10_000 }, async () => {
    const { child, exited } = startSupervisor([sleeper('a'), sleeper('b')]);
    await waitFor(join(dir, 'a.ready'));
    await waitFor(join(dir, 'b.ready'));

    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 0);
    assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'SIGTERM');
    assert.equal(await readFile(join(dir, 'b'), 'utf8'), 'SIGTERM');
  });

  it('counts 143 after a forwarded SIGTERM as a clean stop, as the Next server exits', { skip: POSIX_ONLY, timeout: 10_000 }, async () => {
    const { child, exited } = startSupervisor([sleeper('a'), sleeper('b', 143)]);
    await waitFor(join(dir, 'a.ready'));
    await waitFor(join(dir, 'b.ready'));

    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 0);
    assert.equal(await readFile(join(dir, 'b'), 'utf8'), 'SIGTERM');
  });

  it('passes a failed shutdown on after a forwarded SIGTERM', { skip: POSIX_ONLY, timeout: 10_000 }, async () => {
    const { child, exited } = startSupervisor([sleeper('a', DIED), sleeper('b')]);
    await waitFor(join(dir, 'a.ready'));
    await waitFor(join(dir, 'b.ready'));

    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, DIED);
  });

  it('kills a process that ignores SIGTERM once the kill delay is up', { skip: POSIX_ONLY, timeout: 10_000 }, async () => {
    const { exited } = startSupervisor([sleeper('a', 'ignore'), exiter(DIED, 'a')], {
      AIM_START_KILL_AFTER_MS: String(KILL_AFTER_MS),
    });
    await waitFor(join(dir, 'a.ready'));
    const pid = Number(await readFile(join(dir, 'a.ready'), 'utf8'));

    const result = await exited;
    assert.equal(result.code, DIED);
    // It was asked to stop first, stayed, and was gone once the delay was up.
    assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'SIGTERM');
    assert.ok(result.ms >= KILL_AFTER_MS, `took ${result.ms} ms`);
    assert.equal(isRunning(pid), false);
  });

  it('warns at start that AIM_AUTH=off disables login', { timeout: 10_000 }, async () => {
    const { exited } = startSupervisor([sleeper('a'), exiter(DIED, 'a')], { AIM_AUTH: 'off' });
    const result = await exited;
    assert.equal(result.code, DIED);
    assert.equal(result.stderr.split(AUTH_OFF_WARNING).length - 1, 1, result.stderr);
  });

  it('warns at start that an empty AIM_USERNAME disables login', { timeout: 10_000 }, async () => {
    const { exited } = startSupervisor([sleeper('a'), exiter(DIED, 'a')], { AIM_USERNAME: '' });
    const result = await exited;
    assert.equal(result.code, DIED);
    assert.equal(result.stderr.split(AUTH_OFF_WARNING).length - 1, 1, result.stderr);
  });
});
