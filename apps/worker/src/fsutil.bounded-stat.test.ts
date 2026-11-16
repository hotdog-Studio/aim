import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundedStat } from './fsutil.ts';

// The one bounded stat (R1055), as the card readers' lister uses it (Task 193): its three ends, and that it leaves no timer behind.
afterEach(() => {
  vi.useRealTimers();
});

describe('boundedStat', () => {
  it('is the answer when the stat answers in time', async () => {
    const cancelled: number[] = [];
    const timer = (_fn: () => void, ms: number) => () => {
      cancelled.push(ms);
    };
    await expect(boundedStat('E:\\', () => Promise.resolve({ dev: 7 }), 1234, timer)).resolves.toEqual({ kind: 'answered', value: { dev: 7 } });
    expect(cancelled).toEqual([1234]);
  });

  it('is a refusal when the stat rejects, whatever the error', async () => {
    for (const code of ['ENOENT', 'UNKNOWN', 'EPERM']) {
      await expect(boundedStat('E:\\', () => Promise.reject(Object.assign(new Error(code), { code })), 1000, () => () => {}), code).resolves.toEqual({ kind: 'refused' });
    }
  });

  it('is a timeout when the timer fires first, and the stat that never settles is left behind', async () => {
    const fire: Array<() => void> = [];
    const result = boundedStat('Q:\\', () => new Promise(() => {}), 5000, (fn) => {
      fire.push(fn);
      return () => {};
    });
    fire[0]!();
    await expect(result).resolves.toEqual({ kind: 'timeout' });
  });

  it('D94: a stat whose answer arrives in the turn after its timer fired is the answer, not a timeout', async () => {
    const fire: Array<() => void> = [];
    let settle: (v: { dev: number }) => void = () => {};
    const result = boundedStat('C:\\', () => new Promise<{ dev: number }>((resolve) => (settle = resolve)), 5000, (fn) => {
      fire.push(fn);
      return () => {};
    });
    // Node runs a due timer before it delivers the file-system calls that finished while the loop was held: the timer is first, the answer follows.
    fire[0]!();
    settle({ dev: 3 });
    await expect(result).resolves.toEqual({ kind: 'answered', value: { dev: 3 } });
  });

  it('D94: a stat that has not answered by the turn after its timer is a timeout', async () => {
    const fire: Array<() => void> = [];
    const result = boundedStat('Q:\\', () => new Promise(() => {}), 5000, (fn) => {
      fire.push(fn);
      return () => {};
    });
    fire[0]!();
    let ended = false;
    void result.then(() => {
      ended = true;
    });
    // Many microtask turns later it is still undecided: the timeout waits for the next macrotask (the old code decided at once, within a few microtasks).
    for (let turn = 0; turn < 50; turn++) await Promise.resolve(); // NOSONAR S9382: each turn must follow the one before
    expect(ended).toBe(false);
    await expect(result).resolves.toEqual({ kind: 'timeout' });
    expect(ended).toBe(true);
  });

  it('asks the stat for the root it was given', async () => {
    const asked: string[] = [];
    await boundedStat('Z:\\', (root) => {
      asked.push(root);
      return Promise.resolve(1);
    }, 1000, () => () => {});
    expect(asked).toEqual(['Z:\\']);
  });

  it('with the default timer times out after the bound, and clears its timer when the stat answers first', async () => {
    // Only the timeout is faked: the one turn the timer gives the stat is a real `setImmediate`.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const slow = boundedStat('Q:\\', () => new Promise(() => {}), 5000);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(slow).resolves.toEqual({ kind: 'timeout' });
    const quick = boundedStat('E:\\', () => Promise.resolve(1), 5000);
    await expect(quick).resolves.toEqual({ kind: 'answered', value: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });
});
