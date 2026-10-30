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
const AUTH_OFF_WARNING = 'AIM_AUTH=off disables login';

// Writes `<marker>.ready` with its pid once its handler is in place, then waits; on SIGTERM it
// writes `<marker>` and exits with the given code: 0 like the worker after its shutdown, 143 like
// the Next server after its cleanup.
const SLEEPER = `
import { writeFileSync } from 'node:fs';
const [marker, code = '0'] = process.argv.slice(2);
process.on('SIGTERM', () => {
  writeFileSync(marker, 'SIGTERM');
  process.exit(Number(code));
});
writeFileSync(marker + '.ready', String(process.pid));
setInterval(() => {}, 1000);
`;
const EXITS_3 = `setTimeout(() => process.exit(3), 200);`;

let dir;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-start-'));
  await writeFile(join(dir, 'sleeper.mjs'), SLEEPER);
  await writeFile(join(dir, 'exits-3.mjs'), EXITS_3);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const sleeper = (name, code = 0) => [process.execPath, join(dir, 'sleeper.mjs'), join(dir, name), String(code)];
const exits3 = () => [process.execPath, join(dir, 'exits-3.mjs')];

/** Starts start.mjs with these commands; `exited` resolves with its code, stderr and run time. */
function startSupervisor(cmds, env = {}) {
  const started = Date.now();
  const child = spawn(process.execPath, [START], {
    env: { ...process.env, AIM_AUTH: '', ...env, AIM_START_CMDS: JSON.stringify(cmds) },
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
    const { exited } = startSupervisor([sleeper('a'), exits3()]);
    await waitFor(join(dir, 'a.ready'));
    const pid = Number(await readFile(join(dir, 'a.ready'), 'utf8'));

    const result = await exited;
    assert.equal(result.code, 3);
    assert.ok(result.ms < 2000, `took ${result.ms} ms`);
    assert.equal(isRunning(pid), false);
    assert.ok(!result.stderr.includes(AUTH_OFF_WARNING));
    // On Windows the stop is a plain kill: the sleeper's handler never runs.
    if (process.platform !== 'win32') assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'SIGTERM');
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
    const { child, exited } = startSupervisor([sleeper('a', 1), sleeper('b')]);
    await waitFor(join(dir, 'a.ready'));
    await waitFor(join(dir, 'b.ready'));

    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 1);
  });

  it('warns at start that AIM_AUTH=off disables login', { timeout: 10_000 }, async () => {
    const { exited } = startSupervisor([sleeper('a'), exits3()], { AIM_AUTH: 'off' });
    const result = await exited;
    assert.equal(result.code, 3);
    assert.equal(result.stderr.split(AUTH_OFF_WARNING).length - 1, 1, result.stderr);
  });
});
