// Tests for scripts/with-loop-lock.sh (the loop host lock, R839): the real script and real flock, so Linux only
// (the Linux preflight and the image build box); Windows has neither flock nor a POSIX sh.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const SCRIPT = join(import.meta.dirname, 'with-loop-lock.sh');
const SKIP = process.platform === 'win32' && 'POSIX only: needs /bin/sh and flock (the loop host lock of the Linux preflights)';
// The script's own exit codes.
const WAIT_OVER = 213;
const NO_FLOCK = 214;
const NO_COMMAND = 215;

let dir;
/** The holders a test started (see afterEach). */
const holders = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-loop-lock-'));
});
afterEach(async () => {
  for (const holder of holders.splice(0)) {
    holder.kill('SIGKILL');
    holder.stderr.destroy();
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** The script's environment: its lock under `dir` unless a test says otherwise, never the real Jenkins home. */
const envFor = (extra = {}) => ({ ...process.env, JENKINS_HOME: '', AIM_LOOP_LOCK_DIR: dir, TMPDIR: dir, AIM_LOOP_LOCK_WAIT_S: '1', ...extra });
const runScript = (args, extra) => spawnSync('/bin/sh', [SCRIPT, ...args], { env: envFor(extra), encoding: 'utf8' });

describe('with-loop-lock.sh', { skip: SKIP }, () => {
  it('runs the command under a free lock, says who holds it, and passes its exit code on', () => {
    const out = runScript([process.execPath, '-e', 'process.exit(3)']);
    assert.equal(out.status, 3, out.stderr);
    assert.ok(out.stderr.includes(`holds ${join(dir, 'aim-loop.lock')}`), out.stderr);
    assert.ok(out.stderr.includes('waits up to 1s for'), out.stderr);
  });

  it('gives up with its own code, without running the command, while another run holds the lock', async () => {
    const holder = spawn('/bin/sh', [SCRIPT, 'sleep', '10'], { env: envFor({ AIM_LOOP_LOCK_WAIT_S: '10' }), stdio: ['ignore', 'ignore', 'pipe'] });
    holders.push(holder);
    let holderLog = '';
    holder.stderr.setEncoding('utf8').on('data', (chunk) => {
      holderLog += chunk;
    });
    for (let i = 0; i < 500 && !holderLog.includes(' holds '); i += 1) await sleep(20); // NOSONAR: waits on the holder's own line, no clock bound
    assert.ok(holderLog.includes(' holds '), holderLog);

    const marker = join(dir, 'ran');
    const out = runScript([process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`]);
    assert.equal(out.status, WAIT_OVER, out.stderr);
    assert.ok(out.stderr.includes('stayed locked by another loop run for 1s'), out.stderr);
    assert.equal(existsSync(marker), false, 'the command must not run');
  });

  it('hands SIGTERM to the command itself, so its trap runs, and frees the lock for the next run', { timeout: 20_000 }, async () => {
    const ready = join(dir, 'ready');
    const trapped = join(dir, 'trapped');
    const command = `const fs = require('node:fs'); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(trapped)}, 'x'); process.exit(7); }); fs.writeFileSync(${JSON.stringify(ready)}, 'x'); setInterval(() => {}, 1000);`;
    const holder = spawn('/bin/sh', [SCRIPT, process.execPath, '-e', command], { env: envFor({ AIM_LOOP_LOCK_WAIT_S: '10' }), stdio: 'ignore' });
    holders.push({ kill: (signal) => holder.kill(signal), stderr: { destroy: () => undefined } });
    const exited = new Promise((resolve) => holder.on('exit', (code, signal) => resolve({ code, signal })));
    for (let i = 0; i < 500 && !existsSync(ready); i += 1) await sleep(20); // NOSONAR: waits on the command's ready file, no clock bound
    assert.equal(existsSync(ready), true, 'the command never started');

    holder.kill('SIGTERM');
    const result = await exited;
    assert.equal(existsSync(trapped), true, "the command's SIGTERM trap did not run");
    assert.deepEqual(result, { code: 7, signal: null });
    // The lock went with the command: the next run takes it within its 1 s wait.
    assert.equal(runScript(['true']).status, 0);
  });

  it('takes the lock again once the holder is gone', () => {
    assert.equal(runScript(['true']).status, 0);
    assert.equal(runScript(['true']).status, 0);
  });

  it('falls back to TMPDIR when the lock directory does not exist', async () => {
    const fallback = join(dir, 'fallback');
    await mkdir(fallback);
    const out = runScript(['true'], { AIM_LOOP_LOCK_DIR: join(dir, 'no-such-directory'), TMPDIR: fallback });
    assert.equal(out.status, 0, out.stderr);
    assert.ok(out.stderr.includes(`holds ${join(fallback, 'aim-loop.lock')}`), out.stderr);
  });

  it('uses JENKINS_HOME when it is a writable directory and AIM_LOOP_LOCK_DIR is not set', async () => {
    const home = join(dir, 'home');
    await mkdir(home);
    const out = runScript(['true'], { AIM_LOOP_LOCK_DIR: '', JENKINS_HOME: home });
    assert.ok(out.stderr.includes(`holds ${join(home, 'aim-loop.lock')}`), out.stderr);
  });

  it('falls back to TMPDIR when JENKINS_HOME is set to a directory this machine does not have', async () => {
    const out = runScript(['true'], { AIM_LOOP_LOCK_DIR: '', JENKINS_HOME: join(dir, '/var/jenkins_home') });
    assert.equal(out.status, 0, out.stderr);
    assert.ok(out.stderr.includes(`holds ${join(dir, 'aim-loop.lock')}`), out.stderr);
  });

  it('fails at once with its own code when flock is not installed', () => {
    const out = spawnSync('/bin/sh', [SCRIPT, 'true'], { env: { PATH: '' }, encoding: 'utf8' });
    assert.equal(out.status, NO_FLOCK, out.stderr);
    assert.ok(out.stderr.includes('flock (util-linux) is not installed'), out.stderr);
  });

  it('fails with its own code when no command is given', () => {
    assert.equal(runScript([]).status, NO_COMMAND);
  });
});
