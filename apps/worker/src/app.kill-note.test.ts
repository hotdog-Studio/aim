import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorker } from './app.ts';
import type { WorkerHandle } from './app.ts';
import { setTreeEnd, stream } from './sys.ts';

// The worker's log gets how any tool was ended (what was left running), through `setKillNote` that `createWorker` sets, and stops getting it
// once the worker has stopped (final review, re-review 2).
const NOTE = 'The process list could not be read: what it started may be left running.';
let dir: string;
let worker: WorkerHandle | undefined;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-app-killnote-'));
});
afterEach(async () => {
  setTreeEnd(null);
  await worker?.stop(1000).catch(() => undefined);
  worker = undefined;
  await rm(dir, { recursive: true, force: true });
});

/** A tool ended by its timeout through a killer that says `NOTE`, as one that could not read the process list does; resolves when it is over. */
async function endATool(): Promise<void> {
  setTreeEnd(async (_pid, opts) => {
    opts.warn?.(NOTE);
    opts.fallback?.('SIGKILL');
  });
  await stream(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { timeoutMs: 300 }).catch(() => undefined);
}

describe('createWorker and the worker-wide note of how a tool was ended', () => {
  it('writes it to the worker’s log while the worker runs, and stops once the worker has stopped', async () => {
    const lines: string[] = [];
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    worker = await createWorker({ configDir: dir, port: 0, log: (line) => lines.push(line), env: { AIM_FAKE_DEVICES: path.join(dir, 'fake') } });
    await endATool();
    expect(lines.filter((line) => line === NOTE)).toHaveLength(1);
    await worker.stop(1000);
    worker = undefined;
    await endATool();
    expect(lines.filter((line) => line === NOTE)).toHaveLength(1);
    stderr.mockRestore();
  }, 30_000);
});
