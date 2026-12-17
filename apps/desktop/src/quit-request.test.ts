import { describe, expect, it, vi } from 'vitest';
import { BOUNDED_ARGUMENT, QUIT_ARGUMENT, QUIT_POLL_MS, QUIT_WAIT_MS, isBoundedQuit, isQuitRequest, waitForOtherInstance } from './quit-request.ts';
import type { QuitDeps } from './quit-request.ts';
import { lockIsHeld } from './lock-reader.ts';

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

/**
 * Deps on a clock of their own: the single-instance lock is taken for `takenFor` asks and free after, each ask costing `askMs` (a real ask that notifies a busy instance can block);
 * the config folder's lock is held for `configHeldFor` looks (a server that still holds its files after the shell has gone) and free after.
 */
function deps(takenFor: number, askMs = 0, configHeldFor = 0, programsFor = 0) {
  let asks = 0;
  let looks = 0;
  let listings = 0;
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
    programsRunning: vi.fn(() => {
      listings += 1;
      events.push('list');
      return Promise.resolve(listings <= programsFor);
    }),
    configLockHeld: vi.fn(() => {
      looks += 1;
      events.push('look');
      return Promise.resolve(looks <= configHeldFor);
    }),
    sleep: vi.fn(async (ms: number) => {
      time += ms;
      events.push(`sleep ${ms}`);
    }),
    // No AIM is finishing a file unless a case says so; the wait is the unbounded one (the installer's, not the silent one).
    finishing: vi.fn(() => Promise.resolve(false)),
    bounded: false,
    now: () => time,
  };
  return { quitDeps, events, asks: () => asks, looks: () => looks, listings: () => listings, elapsed: () => time - 1_000 };
}

describe('waitForOtherInstance (what the installer runs: 0 = no AIM is running now, 1 = AIM is still running)', () => {
  it('exits 0 at once when no instance is running, starting nothing and waiting for nothing', async () => {
    const d = deps(0);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(0);
    expect(d.events).toEqual(['ask', 'look', 'list', 'release']);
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
    expect(d.looks()).toBe(1);
  });

  it('exits 1 when the instance is still there after the bound, which covers the supervisor\'s own bound for a stop', async () => {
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

  it('exits 0 when the instance goes away on the very last ask, the one made at exactly the bound', async () => {
    const d = deps(QUIT_WAIT_MS / QUIT_POLL_MS);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(0);
    expect(d.elapsed()).toBe(QUIT_WAIT_MS);
  });

  it('has no way to end the other instance: it only asks for the lock', () => {
    const d = deps(0);
    expect(Object.keys(d.quitDeps).sort()).toEqual(['bounded', 'configLockHeld', 'finishing', 'now', 'programsRunning', 'releaseLock', 'sleep', 'tryLock']);
  });
});

describe('isBoundedQuit (the silent installer: it never waits without end)', () => {
  it('is the argument --bounded, read only together with --quit and by the same rules', () => {
    expect(BOUNDED_ARGUMENT).toBe('--bounded');
    expect(isBoundedQuit(['AIM.exe', '--quit', '--bounded'])).toBe(true);
    expect(isBoundedQuit(['AIM.exe', '--bounded', '--quit'])).toBe(true);
    expect(isBoundedQuit(['AIM.exe', '--quit'])).toBe(false);
    expect(isBoundedQuit(['AIM.exe', '--bounded'])).toBe(false);
    expect(isBoundedQuit(['AIM.exe', '--quit', '--', '--bounded'])).toBe(false);
    expect(isBoundedQuit(['--bounded', '--quit'])).toBe(false);
    expect(isBoundedQuit(['AIM.exe', '--quit', '--bounded=1'])).toBe(false);
  });

  it('is still a quit request, whether or not the argument is there', () => {
    expect(isQuitRequest(['AIM.exe', '--quit', '--bounded'])).toBe(true);
  });
});

describe('waitForOtherInstance waits as long as the running AIM is finishing a file (D156) and keeps its bound otherwise', () => {
  /** The AIM is finishing a file for `finishingMs` of the wait (its mark is fresh), then it is quiet: a stop that has nothing more to do. */
  function finishingFor(finishingMs: number, takenFor = Number.POSITIVE_INFINITY, bounded = false) {
    const d = deps(takenFor);
    const quitDeps: QuitDeps = { ...d.quitDeps, bounded, finishing: vi.fn(() => Promise.resolve(d.elapsed() < finishingMs)) };
    return { d, quitDeps };
  }

  it('waits past the bound while the mark is fresh, and for the bound again after the last time it was seen', async () => {
    const { d, quitDeps } = finishingFor(10 * 60_000);
    await expect(waitForOtherInstance(quitDeps)).resolves.toBe(1);
    // The file was being finished for ten minutes; the bound ran from the last time the mark was fresh.
    expect(d.elapsed()).toBeGreaterThanOrEqual(10 * 60_000 + QUIT_WAIT_MS - QUIT_POLL_MS);
    expect(d.elapsed()).toBeLessThan(10 * 60_000 + QUIT_WAIT_MS + 2 * QUIT_POLL_MS);
  });

  it('exits 0 when the AIM has gone after a long finish', async () => {
    const { quitDeps } = finishingFor(5 * 60_000, 5 * 60_000 / QUIT_POLL_MS);
    await expect(waitForOtherInstance(quitDeps)).resolves.toBe(0);
  });

  it('keeps the 90 seconds when no AIM is finishing a file', async () => {
    const { d, quitDeps } = finishingFor(0);
    await expect(waitForOtherInstance(quitDeps)).resolves.toBe(1);
    expect(d.elapsed()).toBe(QUIT_WAIT_MS);
  });

  it('keeps the 90 seconds when it is bounded (the silent installer), however long the AIM goes on finishing', async () => {
    const { d, quitDeps } = finishingFor(10 * 60_000, Number.POSITIVE_INFINITY, true);
    await expect(waitForOtherInstance(quitDeps)).resolves.toBe(1);
    expect(d.elapsed()).toBe(QUIT_WAIT_MS);
    expect(quitDeps.finishing).not.toHaveBeenCalled();
  });

  it('counts a look at the mark that fails as no mark: the bound is kept', async () => {
    const d = deps(Number.POSITIVE_INFINITY);
    const quitDeps: QuitDeps = { ...d.quitDeps, finishing: vi.fn(() => Promise.reject(new Error('access denied'))) };
    await expect(waitForOtherInstance(quitDeps)).resolves.toBe(1);
    expect(d.elapsed()).toBe(QUIT_WAIT_MS);
  });

  it('does not look at the mark when no AIM is running (the answer is 0 at once)', async () => {
    const d = deps(0);
    await waitForOtherInstance(d.quitDeps);
    expect(d.quitDeps.finishing).not.toHaveBeenCalled();
  });
});

describe("waitForOtherInstance also waits for the config folder's lock (D2): the server may still hold the install folder's files after the shell has gone", () => {
  it('does not answer 0 while the instance lock is free but the config lock is held: the lock is given back between looks, and 0 comes when the server has let go', async () => {
    const d = deps(0, 0, 4);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(0);
    expect(d.looks()).toBe(5);
    expect(d.quitDeps.sleep).toHaveBeenCalledTimes(4);
    // Every look at the config lock is made holding the instance lock and ends with its release: a launch of AIM is never refused by a quit that sleeps.
    const round = ['ask', 'look', 'release', 'sleep 500'];
    expect(d.events).toEqual([...round, ...round, ...round, ...round, 'ask', 'look', 'list', 'release']);
  });

  it('answers 0 only when BOTH are free: the instance goes first, the server later', async () => {
    const d = deps(3, 0, 2);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(0);
    // Asks 1 to 3 find the instance lock taken (no look); asks 4 and 5 hold it and find the config lock held, 6 finds both free.
    expect(d.asks()).toBe(6);
    expect(d.looks()).toBe(3);
  });

  it('answers 1 when the server still holds the config lock at the bound, as an instance still running does', async () => {
    const d = deps(0, 0, Number.POSITIVE_INFINITY);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(1);
    expect(d.elapsed()).toBe(QUIT_WAIT_MS);
    expect(d.quitDeps.sleep).toHaveBeenCalledTimes(QUIT_WAIT_MS / QUIT_POLL_MS);
    expect(d.quitDeps.releaseLock).toHaveBeenCalledTimes(d.looks());
  });

  it('a look at the config lock that fails counts as held, never as free: the wait goes on and ends with 1', async () => {
    const d = deps(0);
    vi.mocked(d.quitDeps.configLockHeld).mockRejectedValue(new Error('the lock cannot be read'));
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(1);
    expect(d.quitDeps.releaseLock).toHaveBeenCalled();
  });

  it('measures the bound in elapsed time here too: a look that itself takes long uses up the wait', async () => {
    const d = deps(0);
    let time = 0;
    const slow: QuitDeps = {
      ...d.quitDeps,
      now: () => time,
      sleep: (ms: number) => {
        time += ms;
        return Promise.resolve();
      },
      configLockHeld: () => {
        time += 5_000;
        return Promise.resolve(true);
      },
    };
    await expect(waitForOtherInstance(slow)).resolves.toBe(1);
    expect(time).toBeGreaterThanOrEqual(QUIT_WAIT_MS);
    expect(time).toBeLessThan(QUIT_WAIT_MS + QUIT_POLL_MS + 5_000);
  });
});

describe('waitForOtherInstance also waits for the programs of the install folder (M1) and reads a stale lock as free (I1)', () => {
  it('does not answer 0 while a program still runs from resources/aim (the supervisor, the web, the helper): the lock is given back between looks', async () => {
    const d = deps(0, 0, 0, 3);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(0);
    expect(d.listings()).toBe(4);
    expect(d.quitDeps.sleep).toHaveBeenCalledTimes(3);
    expect(d.events.filter((event) => event === 'release')).toHaveLength(4);
  });

  it('asks for the programs only when both locks are free (a listing costs a second)', async () => {
    const d = deps(2, 0, 1);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(0);
    // Two asks find the instance lock taken; the third finds the config lock held; the fourth finds both free and lists once.
    expect(d.asks()).toBe(4);
    expect(d.listings()).toBe(1);
  });

  it('answers 1 when a program still runs at the bound, or when the listing cannot be made (it counts as running)', async () => {
    const d = deps(0, 0, 0, Number.POSITIVE_INFINITY);
    await expect(waitForOtherInstance(d.quitDeps)).resolves.toBe(1);
    expect(d.elapsed()).toBe(QUIT_WAIT_MS);
    const failing = deps(0);
    vi.mocked(failing.quitDeps.programsRunning).mockResolvedValue(true);
    await expect(waitForOtherInstance(failing.quitDeps)).resolves.toBe(1);
  });

  it('a stale lock whose pid some other program took (its pipe does not exist) answers 0 at once, with no wait, through the shell\'s one lock reader', async () => {
    const d = deps(0);
    const stale = JSON.stringify({ pid: 4242, started: '2026-11-20T10:00:00.000Z', token: '0b9c1f64-3d7e-4a52-9c8e-6f1a2b3c4d5e', proof: 'pipe' });
    const configLockHeld = () => lockIsHeld({ read: () => Promise.resolve(stale), isAlive: () => true, pipeAnswers: () => Promise.resolve(false) });
    await expect(waitForOtherInstance({ ...d.quitDeps, configLockHeld })).resolves.toBe(0);
    expect(d.quitDeps.sleep).not.toHaveBeenCalled();
    expect(d.elapsed()).toBe(0);
  });
});
