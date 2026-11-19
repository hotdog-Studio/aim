import { renameRetry as workerRenameRetry, RENAME_RETRY_CODES as WORKER_CODES, RENAME_RETRY_WAITS_MS as WORKER_WAITS } from '../../worker/src/fsutil.ts';
import { describe, expect, it } from 'vitest';
import { RENAME_RETRY_CODES, RENAME_RETRY_WAITS_MS, renameRetry, retryRefused } from './rename-retry.ts';

const refusal = (code: string): Error => Object.assign(new Error(`${code}: refused`), { code });

/** A rename that fails with `codes` in turn and then works; `calls` counts its attempts, `waits` what was waited. */
function fake(codes: (string | undefined)[]) {
  const state = { calls: 0, waits: [] as number[] };
  return {
    state,
    rename: (): Promise<void> => {
      const index = state.calls++;
      if (index >= codes.length) return Promise.resolve();
      const code = codes[index];
      return Promise.reject(code === undefined ? new Error('no code') : refusal(code));
    },
    wait: (ms: number): Promise<void> => {
      state.waits.push(ms);
      return Promise.resolve();
    },
  };
}

describe('the shell\'s rename retry is the worker\'s, pinned', () => {
  it('has the same codes and the same waits as apps/worker/src/fsutil.ts', () => {
    expect([...RENAME_RETRY_CODES].sort((a, b) => a.localeCompare(b))).toEqual([...WORKER_CODES].sort((a, b) => a.localeCompare(b)));
    expect([...RENAME_RETRY_WAITS_MS]).toEqual([...WORKER_WAITS]);
    expect(RENAME_RETRY_WAITS_MS).toEqual([20, 40, 80, 160, 320, 400]);
  });

  it.each([
    ['every code, always refused: the sixth retry fails', ['EPERM', 'EBUSY', 'EACCES', 'EPERM', 'EBUSY', 'EACCES', 'EPERM', 'EPERM']],
    ['refused three times and then allowed', ['EBUSY', 'EBUSY', 'EPERM']],
    ['allowed at once', []],
    ['a code outside the list', ['EXDEV']],
    ['an error with no code', [undefined]],
    ['refused, then a code outside the list', ['EBUSY', 'ENOSPC']],
  ])('does what the worker\'s does with the same renames: %s', async (_name, codes) => {
    const mine = fake(codes as (string | undefined)[]);
    const theirs = fake(codes as (string | undefined)[]);
    const outcome = (run: () => Promise<unknown>) => run().then(() => 'landed', (error: Error) => error.message);
    const a = await outcome(() => renameRetry('a', 'b', { rename: mine.rename, wait: mine.wait }));
    const b = await outcome(() => workerRenameRetry('a', 'b', { rename: theirs.rename, wait: theirs.wait }));
    expect(a).toBe(b);
    expect(mine.state).toEqual(theirs.state);
  });
});

describe('renameRetry', () => {
  it('lands a rename that is refused once and then allowed, after one wait of 20 ms', async () => {
    const run = fake(['EBUSY']);
    await renameRetry('tmp', 'file', { rename: run.rename, wait: run.wait });
    expect(run.state).toEqual({ calls: 2, waits: [20] });
  });

  it('retries EPERM, EBUSY and EACCES, with the waits it was given and no real sleep', async () => {
    const run = fake(['EPERM', 'EBUSY', 'EACCES', 'EPERM', 'EBUSY', 'EACCES']);
    await renameRetry('tmp', 'file', { rename: run.rename, wait: run.wait });
    expect(run.state).toEqual({ calls: 7, waits: [20, 40, 80, 160, 320, 400] });
  });

  it('refused past the schedule, throws the original error after the sixth retry', async () => {
    const run = fake(Array.from({ length: 10 }, () => 'EBUSY'));
    await expect(renameRetry('tmp', 'file', { rename: run.rename, wait: run.wait })).rejects.toThrow('EBUSY: refused');
    expect(run.state).toEqual({ calls: 7, waits: [20, 40, 80, 160, 320, 400] });
  });

  it('a code outside the list, or none, fails at once with no retry and no wait', async () => {
    for (const code of ['ENOENT', 'EXDEV', undefined]) {
      const run = fake([code]);
      await expect(renameRetry('tmp', 'file', { rename: run.rename, wait: run.wait })).rejects.toThrow();
      expect(run.state).toEqual({ calls: 1, waits: [] });
    }
  });
});

describe('retryRefused: the same schedule for any one try, such as a read', () => {
  it('runs the operation again after a refusal, and gives back what it gave', async () => {
    const waits: number[] = [];
    let calls = 0;
    const value = await retryRefused(
      () => (++calls < 3 ? Promise.reject(refusal('EBUSY')) : Promise.resolve('text')),
      (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    );
    expect(value).toBe('text');
    expect(waits).toEqual([20, 40]);
  });

  it('throws at once for a code outside the list', async () => {
    const waits: number[] = [];
    const wait = (ms: number): Promise<void> => {
      waits.push(ms);
      return Promise.resolve();
    };
    await expect(retryRefused(() => Promise.reject(refusal('EISDIR')), wait)).rejects.toThrow('EISDIR');
    expect(waits).toEqual([]);
  });
});
