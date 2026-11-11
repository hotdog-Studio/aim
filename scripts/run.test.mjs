// Tests for the local runners' command runner (scripts/run.mjs). Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { runner } from './run.mjs';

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
