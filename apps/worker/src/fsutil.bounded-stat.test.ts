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

  it('asks the stat for the root it was given', async () => {
    const asked: string[] = [];
    await boundedStat('Z:\\', (root) => {
      asked.push(root);
      return Promise.resolve(1);
    }, 1000, () => () => {});
    expect(asked).toEqual(['Z:\\']);
  });

  it('with the default timer times out after the bound, and clears its timer when the stat answers first', async () => {
    vi.useFakeTimers();
    const slow = boundedStat('Q:\\', () => new Promise(() => {}), 5000);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(slow).resolves.toEqual({ kind: 'timeout' });
    const quick = boundedStat('E:\\', () => Promise.resolve(1), 5000);
    await expect(quick).resolves.toEqual({ kind: 'answered', value: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });
});
