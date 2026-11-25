// The wait for the worker of a start to take the config folder's lock (or its supervisor to end because it could not): the lock's token must change from what it was before the
// start. Every case runs on fakes.
import { describe, expect, it, vi } from 'vitest';
import { WORKER_LOCK_POLL_MS, WORKER_LOCK_WAIT_MS, waitForWorkerLock } from './worker-lock.ts';
import type { WorkerLockDeps } from './worker-lock.ts';

/** A lock whose token is `tokens[look]` (the last repeats); each pause is counted and ends at once, or rejects when the signal aborts. */
function world(tokens: Array<string | undefined>, over: Partial<WorkerLockDeps> = {}) {
  let looks = 0;
  const read = vi.fn(() => Promise.resolve(tokens[Math.min(looks++, tokens.length - 1)]));
  const pauses: number[] = [];
  const sleep = vi.fn((ms: number, signal: AbortSignal) => {
    pauses.push(ms);
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) reject(new Error('aborted'));
      else resolve();
    });
  });
  const exited = Promise.withResolvers<number>();
  const deps: WorkerLockDeps = { before: 'old', read, sleep, exited: exited.promise, live: () => true, ...over };
  return { deps, read, pauses, exited };
}

describe('waitForWorkerLock', () => {
  it('is "taken" at once when the lock already names another token than before (the worker was quick)', async () => {
    const w = world(['new']);
    expect(await waitForWorkerLock(w.deps)).toBe('taken');
    expect(w.pauses).toEqual([]);
  });

  it('keeps looking while the lock is the old one (the old worker still holds it) or none, and is "taken" when a token that is not the old one appears', async () => {
    const w = world(['old', 'old', undefined, 'new']);
    expect(await waitForWorkerLock(w.deps)).toBe('taken');
    expect(w.read).toHaveBeenCalledTimes(4);
    expect(w.pauses).toEqual([WORKER_LOCK_POLL_MS, WORKER_LOCK_POLL_MS, WORKER_LOCK_POLL_MS]);
  });

  it('any token is new when there was no lock before', async () => {
    const w = world([undefined, 'first'], { before: undefined });
    expect(await waitForWorkerLock(w.deps)).toBe('taken');
  });

  it('is "exited" when the supervisor ends first: the worker could not take the folder, and the caller reads the exit code', async () => {
    const w = world(['old']);
    w.deps.sleep = vi.fn(() => {
      w.exited.resolve(3);
      return Promise.resolve();
    });
    expect(await waitForWorkerLock(w.deps)).toBe('exited');
  });

  it('is "timeout" after the whole wait with the lock never changing (a start goes on as it always did)', async () => {
    const w = world(['old']);
    expect(await waitForWorkerLock(w.deps)).toBe('timeout');
    expect(w.pauses.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(WORKER_LOCK_WAIT_MS);
    expect(w.pauses.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(WORKER_LOCK_WAIT_MS + WORKER_LOCK_POLL_MS);
  });

  it('is "stopped" when the start is not the live one any more (a stop, or a start again replaced it)', async () => {
    let live = true;
    const w = world(['old']);
    w.deps.live = () => live;
    w.deps.sleep = vi.fn(() => {
      live = false;
      return Promise.resolve();
    });
    expect(await waitForWorkerLock(w.deps)).toBe('stopped');
  });

  it('a lock that cannot be read counts as "no token yet": it is looked at again, and never throws', async () => {
    const w = world(['old'], { read: vi.fn().mockRejectedValueOnce(new Error('EBUSY')).mockResolvedValue('new') });
    expect(await waitForWorkerLock(w.deps)).toBe('taken');
  });
});
