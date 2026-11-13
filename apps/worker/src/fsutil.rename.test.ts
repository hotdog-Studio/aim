import fs from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyDir, renameRetry } from './fsutil.ts';

const refused = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: refused, rename`), { code });

/** An injected `rename` that fails `failures` times with `code`, then succeeds; `waits` records each injected wait. */
function flaky(failures: number, code: string) {
  const calls: Array<[string, string]> = [];
  const waits: number[] = [];
  const rename = async (src: string, dst: string): Promise<void> => {
    calls.push([src, dst]);
    if (calls.length <= failures) throw refused(code);
  };
  const wait = async (ms: number): Promise<void> => void waits.push(ms);
  return { calls, waits, deps: { rename, wait } };
}

describe('renameRetry (Task 185, design 5.3)', () => {
  it.each(['EPERM', 'EBUSY', 'EACCES'])('retries %s and succeeds once the rename goes through', async (code) => {
    const { calls, waits, deps } = flaky(2, code);
    await renameRetry('a', 'b', deps);
    expect(calls).toEqual([['a', 'b'], ['a', 'b'], ['a', 'b']]);
    expect(waits).toEqual([20, 40]);
  });

  it('renames at once, with no wait, when the first attempt works', async () => {
    const { calls, waits, deps } = flaky(0, 'EPERM');
    await renameRetry('a', 'b', deps);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('retries six times at 20, 40, 80, 160, 320 and 400 ms, then a seventh failure surfaces the original error', async () => {
    const { calls, waits, deps } = flaky(Infinity, 'EBUSY');
    await expect(renameRetry('a', 'b', deps)).rejects.toMatchObject({ code: 'EBUSY', message: 'EBUSY: refused, rename' });
    expect(waits).toEqual([20, 40, 80, 160, 320, 400]);
    expect(calls).toHaveLength(7);
  });

  it('succeeds on the sixth retry, the last one allowed', async () => {
    const { calls, deps } = flaky(6, 'EACCES');
    await renameRetry('a', 'b', deps);
    expect(calls).toHaveLength(7);
  });

  it.each(['ENOENT', 'EEXIST', 'ENOSPC', 'EXDEV', 'EISDIR'])('does not retry %s: it surfaces at once', async (code) => {
    const { calls, waits, deps } = flaky(Infinity, code);
    await expect(renameRetry('a', 'b', deps)).rejects.toMatchObject({ code });
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('does not retry an error that carries no code', async () => {
    const calls: number[] = [];
    const rename = async (): Promise<void> => {
      calls.push(1);
      throw new Error('boom');
    };
    await expect(renameRetry('a', 'b', { rename, wait: async () => undefined })).rejects.toThrow('boom');
    expect(calls).toHaveLength(1);
  });
});

describe('renameRetry keeps nothing once it is told not to (Task 202 fix round 2)', () => {
  it('does not rename at all when keep() is false from the start, and says so', async () => {
    const { calls, deps } = flaky(0, 'EPERM');
    expect(await renameRetry('a', 'b', { ...deps, keep: () => false })).toBe(false);
    expect(calls).toEqual([]);
  });

  it('does not retry a refused rename after keep() turned false in between: no rename lands after the abort', async () => {
    let kept = true;
    const { calls, waits, deps } = flaky(1, 'EPERM');
    const rename = async (src: string, dst: string): Promise<void> => {
      try {
        await deps.rename(src, dst);
      } finally {
        kept = false;
      }
    };
    expect(await renameRetry('a', 'b', { rename, wait: deps.wait, keep: () => kept })).toBe(false);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([20]);
  });

  it('says true when it renamed, with or without a keep()', async () => {
    expect(await renameRetry('a', 'b', { ...flaky(0, 'EPERM').deps, keep: () => true })).toBe(true);
    expect(await renameRetry('a', 'b', flaky(1, 'EBUSY').deps)).toBe(true);
  });
});

describe('renameRetry default wait', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits on a real timer when no wait is injected: 20 ms, then 40 ms (fake timers, no real sleeping)', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const rename = async (): Promise<void> => {
      calls += 1;
      if (calls <= 2) throw refused('EPERM');
    };
    const done = renameRetry('a', 'b', { rename });
    await vi.advanceTimersByTimeAsync(19);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(39);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(calls).toBe(3);
  });
});

describe('renameRetry with the real file system', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-rename-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('moves a file over another, using the defaults', async () => {
    await writeFile(path.join(dir, 'src'), 'new');
    await writeFile(path.join(dir, 'dst'), 'old');
    await renameRetry(path.join(dir, 'src'), path.join(dir, 'dst'));
    expect(await readFile(path.join(dir, 'dst'), 'utf8')).toBe('new');
    expect(await readdir(dir)).toEqual(['dst']);
  });

  it('surfaces ENOENT for a missing source without waiting', async () => {
    await expect(renameRetry(path.join(dir, 'missing'), path.join(dir, 'dst'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('emptyDir (Task 185)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('asks rm to retry five times, 100 ms apart, so a file a scanner holds does not fail the start', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aim-empty-'));
    try {
      await writeFile(path.join(dir, 'a.txt'), 'x');
      const rmSpy = vi.spyOn(fs.promises, 'rm');
      await emptyDir(dir);
      expect(rmSpy).toHaveBeenCalledWith(path.join(dir, 'a.txt'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
