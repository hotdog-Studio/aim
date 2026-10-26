import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashFile, hashingCopy, xxh128Hex } from './hash.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-hash-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('xxh128Hex', () => {
  it('formats a bigint as 32 lower-case hex characters', () => {
    expect(xxh128Hex(0x99aa06d3014798d86001c324468d497fn)).toBe('99aa06d3014798d86001c324468d497f');
    expect(xxh128Hex(0xabcn)).toBe('00000000000000000000000000000abc');
  });
});

describe('hashFile', () => {
  it('hashes an empty file to the XXH3-128 empty digest', async () => {
    const f = path.join(dir, 'empty');
    await writeFile(f, '');
    expect((await hashFile(f)).xxh128).toBe('99aa06d3014798d86001c324468d497f');
  });

  it('computes sha1 only when asked', async () => {
    const f = path.join(dir, 'abc');
    await writeFile(f, 'abc');
    expect((await hashFile(f, { sha1: true })).sha1).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    expect((await hashFile(f)).sha1).toBeUndefined();
  });
});

describe('hashingCopy', () => {
  it('copies bytes, preserves mtime, leaves no .part, and matches hashFile', async () => {
    const src = path.join(dir, 'src.bin');
    const dst = path.join(dir, 'dst.bin');
    await writeFile(src, randomBytes(1024 * 1024));
    const mtime = 1_700_000_000_000;
    const sizes: number[] = [];
    const hashes = await hashingCopy(src, dst, {
      sha1: true,
      mtime,
      highWaterMark: 64 * 1024,
      onBytes: (n) => sizes.push(n),
    });
    expect((await readFile(dst)).equals(await readFile(src))).toBe(true);
    expect(await readdir(dir)).not.toContain('dst.bin.part');
    expect(Math.round((await stat(dst)).mtimeMs)).toBe(mtime);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(1024 * 1024);
    expect(sizes.length).toBeGreaterThan(1);
    const again = await hashFile(src, { sha1: true });
    expect(hashes).toEqual(again);
  });

  it('rejects with AbortError after the first chunk and cleans up', async () => {
    const src = path.join(dir, 'src.bin');
    const dst = path.join(dir, 'dst.bin');
    await writeFile(src, randomBytes(1024 * 1024));
    await utimes(src, 1_700_000_000, 1_700_000_000);
    const ctrl = new AbortController();
    await expect(
      hashingCopy(src, dst, {
        highWaterMark: 16 * 1024,
        signal: ctrl.signal,
        onBytes: () => ctrl.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    const left = await readdir(dir);
    expect(left).toEqual(['src.bin']);
  });
});
