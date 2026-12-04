// Tests for the local runners' command runner (scripts/run.mjs). Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { resolveCommand, runner } from './run.mjs';

let dir;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aim-run-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('run.mjs run()', () => {
  it('settles once when a child reports both an error and an exit (the log file is closed once)', async () => {
    const child = Object.assign(new EventEmitter(), { stdout: null });
    const { run } = runner(dir, {}, { spawn: () => child, log: () => undefined });
    const log = join(dir, 'out.log');

    const pending = run('aim-no-such-command', [], { toFile: log });
    // A second close of the same descriptor throws EBADF out of the listener, and so out of emit().
    assert.doesNotThrow(() => {
      child.emit('error', new Error('spawn aim-no-such-command ENOENT'));
      child.emit('exit', 1, null);
    });
    assert.equal((await pending).code, 1);
  });

  it('resolves with code 1 and logs one "could not start" line when the command cannot start', async () => {
    const lines = [];
    const { run } = runner(dir, process.env, { log: (line) => lines.push(line) });
    assert.equal((await run('aim-no-such-command', [], { toFile: join(dir, 'out.log') })).code, 1);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith('aim-no-such-command could not start: '), lines[0]);
  });

  it('writes both streams to the file and resolves with the exit code', async () => {
    const { run } = runner(dir, process.env);
    const log = join(dir, 'out.log');
    const script = "console.log('to out'); console.error('to err'); process.exit(3)";
    assert.equal((await run(process.execPath, ['-e', script], { toFile: log })).code, 3);
    const text = await readFile(log, 'utf8');
    assert.ok(text.includes('to out') && text.includes('to err'), text);
  });

  it('hands back the captured stdout', async () => {
    const { run } = runner(dir, process.env);
    const result = await run(process.execPath, ['-e', "console.log('hello')"], { capture: true });
    assert.deepEqual(result, { code: 0, output: 'hello' });
  });
});

describe('run.mjs runSync() timeout (Task 197: a tool that never exits must not hang the native gate)', () => {
  it('hands the timeout to spawnSync, and none when none is given', () => {
    const seen = [];
    const { runSync } = runner(dir, {}, { spawnSync: (command, args, options) => (seen.push(options), { status: 0, stdout: '', stderr: '' }) });
    runSync('tool', ['--version'], { timeout: 1234 });
    runSync('tool', ['--version']);
    assert.equal(seen[0].timeout, 1234);
    assert.equal(seen[1].timeout, undefined);
  });

  it('kills a command that is still running at the timeout and reports ETIMEDOUT (a real child that sleeps)', { timeout: 20_000 }, () => {
    const { runSync } = runner(dir, process.env);
    const started = Date.now();
    const res = runSync(process.execPath, ['-e', 'setTimeout(() => undefined, 60000)'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 300 });
    assert.equal(res.error?.code, 'ETIMEDOUT');
    assert.ok(Date.now() - started < 15_000, 'the call returned long after its timeout');
  });
});

describe('resolveCommand', () => {
  it('starts a program directly, and a Windows .cmd shim through cmd.exe with an argument array', () => {
    assert.deepEqual(resolveCommand(['corepack', 'pnpm', 'preflight'], 'linux'), { file: 'corepack', args: ['pnpm', 'preflight'] });
    const comSpec = String.raw`C:\sys\cmd.exe`;
    assert.deepEqual(resolveCommand(['corepack', 'pnpm', 'preflight'], 'win32', { ComSpec: comSpec }), {
      file: comSpec,
      args: ['/d', '/s', '/c', 'corepack', 'pnpm', 'preflight'],
    });
    assert.deepEqual(resolveCommand([process.execPath, 'x.mjs'], 'win32'), { file: process.execPath, args: ['x.mjs'] });
    assert.equal(resolveCommand(['corepack', 'pnpm'], 'win32', { ComSpec: '' }).file, 'cmd.exe', 'an empty ComSpec is the same as an unset one');
    assert.equal(resolveCommand(['corepack', 'pnpm'], 'win32', {}).file, 'cmd.exe');
  });
});
