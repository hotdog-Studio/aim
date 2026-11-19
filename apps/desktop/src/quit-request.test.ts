import { describe, expect, it, vi } from 'vitest';
import { QUIT_ARGUMENT, QUIT_POLL_MS, QUIT_WAIT_MS, isQuitRequest, waitForOtherInstance } from './quit-request.ts';
import type { QuitDeps } from './quit-request.ts';

describe('isQuitRequest', () => {
  it('is the argument --quit exactly, wherever it is among the others', () => {
    expect(QUIT_ARGUMENT).toBe('--quit');
    expect(isQuitRequest(['C:\\AIM\\AIM.exe', '--quit'])).toBe(true);
    expect(isQuitRequest(['/opt/AIM/aim', '--no-sandbox', '--quit'])).toBe(true);
    expect(isQuitRequest(['/opt/AIM/aim', '--quit', '--no-sandbox'])).toBe(true);
    expect(isQuitRequest(['node', '.', '--quit'])).toBe(true);
  });

  it('is false for a launch without it, and for anything that only looks like it', () => {
    expect(isQuitRequest(['AIM.exe'])).toBe(false);
    expect(isQuitRequest([])).toBe(false);
    for (const other of ['--quit=1', '--Quit', '-quit', 'quit', '--quit-now', '--quiet', ' --quit', '--quit ']) {
      expect(isQuitRequest(['AIM.exe', other]), other).toBe(false);
    }
  });

  it('reads no argument after a --, which ends the options (a file or a link that was handed over after it is data)', () => {
    expect(isQuitRequest(['AIM.exe', '--', '--quit'])).toBe(false);
    expect(isQuitRequest(['AIM.exe', '--quit', '--', 'x'])).toBe(true);
    expect(isQuitRequest(['AIM.exe', 'a', '--', 'b', '--quit'])).toBe(false);
  });

  it('does not read the program\'s own name (the first item) as an argument', () => {
    expect(isQuitRequest(['--quit'])).toBe(false);
  });
});

/** Deps on a clock of their own: a lock that is taken for `takenFor` asks and free after, each ask costing `askMs` (a real ask that notifies a busy instance can block). */
function deps(takenFor: number, askMs = 0) {
  let asks = 0;
  let time = 1_000;
  const events: string[] = [];
  const quitDeps: QuitDeps = {
    tryLock: vi.fn(() => {
      asks += 1;
      time += askMs;
      events.push('ask');
      return asks > takenFor;
    }),
    releaseLock: vi.fn(() => events.push('release')),
    sleep: vi.fn(async (ms: number) => {
      time += ms;
      events.push(`sleep ${ms}`);
    }),
    now: () => time,
  };
  return { quitDeps, events, asks: () => asks, elapsed: () => time - 1_000 };
}

describe('waitForOtherInstance (what the installer runs: 0 = no AIM is running now, 1 = AIM is still running)', () => {
  it('exits 0 at once when no instance is running, starting nothing and waiting for nothing', async () => {
    const d = deps(0);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(0);
    expect(d.events).toEqual(['ask', 'release']);
    expect(d.quitDeps.sleep).not.toHaveBeenCalled();
  });

  it('waits while another instance holds the lock, asks again at an interval and exits 0 when it has gone', async () => {
    const d = deps(5);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(0);
    expect(d.asks()).toBe(6);
    expect(d.quitDeps.sleep).toHaveBeenCalledTimes(5);
    expect(vi.mocked(d.quitDeps.sleep).mock.calls.every(([ms]) => ms === QUIT_POLL_MS)).toBe(true);
    expect(d.events.at(-1)).toBe('release');
    expect(d.events.filter((event) => event === 'release')).toHaveLength(1);
  });

  it('exits 1 when the instance is still there after the bound, which covers an import\'s own 30 seconds and the supervisor\'s bound', async () => {
    expect(QUIT_WAIT_MS).toBe(90_000);
    expect(QUIT_POLL_MS).toBe(500);
    const d = deps(Number.POSITIVE_INFINITY);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(1);
    expect(d.elapsed()).toBe(QUIT_WAIT_MS);
    expect(d.quitDeps.sleep).toHaveBeenCalledTimes(QUIT_WAIT_MS / QUIT_POLL_MS);
    expect(d.quitDeps.releaseLock).not.toHaveBeenCalled();
  });

  it('measures the bound in elapsed time, not in sleeps: an ask that itself blocks uses up the wait', async () => {
    const d = deps(Number.POSITIVE_INFINITY, 2_000);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(1);
    // Each round is a pause and an ask: 2 500 ms. The wait ends in the first round that finds the bound passed.
    expect(d.elapsed()).toBeGreaterThanOrEqual(QUIT_WAIT_MS);
    expect(d.elapsed()).toBeLessThan(QUIT_WAIT_MS + QUIT_POLL_MS + 2_000);
    expect(d.quitDeps.sleep).toHaveBeenCalledTimes(Math.ceil((QUIT_WAIT_MS - 2_000) / 2_500));
  });

  it('exits 0 when the instance goes away on the very last ask inside the bound', async () => {
    const d = deps(QUIT_WAIT_MS / QUIT_POLL_MS - 1);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(0);
    expect(d.elapsed()).toBeLessThan(QUIT_WAIT_MS);
  });

  it('has no way to end the other instance: it only asks for the lock', () => {
    const d = deps(0);
    expect(Object.keys(d.quitDeps).sort()).toEqual(['now', 'releaseLock', 'sleep', 'tryLock']);
  });
});
