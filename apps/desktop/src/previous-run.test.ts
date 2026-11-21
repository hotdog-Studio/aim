// The wait for a previous run that is still stopping: the lock is looked at every poll for a bound, and a stop ends the wait at once. Every case runs on fakes.
import { describe, expect, it, vi } from 'vitest';
import { PREVIOUS_RUN_POLL_MS, PREVIOUS_RUN_WAIT_MS, waitForPreviousRun } from './previous-run.ts';

/** A lock held for `heldFor` looks, then free; each pause is counted and rejects when the signal aborts, as the real clock's does. */
function world(heldFor: number, controller = new AbortController()) {
  let looks = 0;
  const lockHeld = vi.fn(() => Promise.resolve(looks++ < heldFor));
  const pauses: number[] = [];
  const sleep = vi.fn((ms: number, signal: AbortSignal) => {
    pauses.push(ms);
    return new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      resolve();
    });
  });
  return { deps: { lockHeld, sleep, signal: controller.signal }, lockHeld, pauses, controller };
}

describe('waitForPreviousRun', () => {
  it('a lock that is free needs no wait', async () => {
    const w = world(0);
    expect(await waitForPreviousRun(w.deps)).toBe('free');
    expect(w.pauses).toEqual([]);
  });

  it('looks every poll until the lock is free', async () => {
    const w = world(5);
    expect(await waitForPreviousRun(w.deps)).toBe('free');
    expect(w.lockHeld).toHaveBeenCalledTimes(6);
    expect(w.pauses).toEqual(Array.from({ length: 5 }, () => PREVIOUS_RUN_POLL_MS));
  });

  it('gives up when the lock is still held at the bound, after the whole wait and not before', async () => {
    const w = world(Number.POSITIVE_INFINITY);
    expect(await waitForPreviousRun(w.deps)).toBe('held');
    const waited = w.pauses.reduce((sum, ms) => sum + ms, 0);
    expect(waited).toBeGreaterThanOrEqual(PREVIOUS_RUN_WAIT_MS);
    expect(waited).toBeLessThan(PREVIOUS_RUN_WAIT_MS + PREVIOUS_RUN_POLL_MS + 1);
  });

  it('takes its bound and its poll from the caller', async () => {
    const w = world(Number.POSITIVE_INFINITY);
    expect(await waitForPreviousRun({ ...w.deps, waitMs: 1000, pollMs: 400 })).toBe('held');
    expect(w.pauses).toEqual([400, 400, 400]);
  });

  it('a stop that was already asked ends it before any look', async () => {
    const controller = new AbortController();
    controller.abort();
    const w = world(3, controller);
    expect(await waitForPreviousRun(w.deps)).toBe('stopped');
    expect(w.lockHeld).not.toHaveBeenCalled();
  });

  it('a stop during a pause ends the wait at once: no further look', async () => {
    const controller = new AbortController();
    const w = world(Number.POSITIVE_INFINITY, controller);
    w.deps.sleep.mockImplementationOnce(() => {
      controller.abort();
      return Promise.reject(new Error('aborted'));
    });
    expect(await waitForPreviousRun(w.deps)).toBe('stopped');
    expect(w.lockHeld).toHaveBeenCalledTimes(1);
  });
});
