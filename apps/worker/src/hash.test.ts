import { randomBytes } from 'node:crypto';
import fs, { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashFile, hashingCopy, hashingRename, isCrossDevice, isDestinationTaken, isSourceError, markSourceError, xxh128Hex } from './hash.ts';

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

  it('runs verify on the fsynced .part before the rename', async () => {
    const src = path.join(dir, 'src.bin');
    const dst = path.join(dir, 'dst.bin');
    await writeFile(src, 'abc');
    const seen: Array<{ part: string; content: string; dstExists: boolean; xxh128: string }> = [];
    const hashes = await hashingCopy(src, dst, {
      verify: async (part, h) => {
        seen.push({ part, content: await readFile(part, 'utf8'), dstExists: existsSync(dst), xxh128: h.xxh128 });
      },
    });
    expect(seen).toEqual([{ part: expect.any(String), content: 'abc', dstExists: false, xxh128: hashes.xxh128 }]);
    expect(await readFile(dst, 'utf8')).toBe('abc');
    expect((await readdir(dir)).sort((a, b) => a.localeCompare(b))).toEqual(['dst.bin', 'src.bin']);
  });

  it('writes each copy to its own hidden .part beside dst (R38)', async () => {
    const src = path.join(dir, 'src.bin');
    await writeFile(src, 'abc');
    const parts: string[] = [];
    const verify = async (part: string) => {
      parts.push(part);
    };
    // Two writes of one name never share a `.part` (a shared `dst.part` let concurrent jobs corrupt each other).
    await hashingCopy(src, path.join(dir, 'a.bin'), { verify });
    await hashingCopy(src, path.join(dir, 'a.bin'), { verify, place: 'replace' });
    expect(parts).toHaveLength(2);
    expect(parts[0]).not.toBe(parts[1]);
    for (const part of parts) {
      expect(path.dirname(part)).toBe(dir);
      expect(path.basename(part)).toMatch(/^\.a\.bin\.[0-9a-f]{12}\.part$/);
    }
    expect((await readdir(dir)).sort((a, b) => a.localeCompare(b))).toEqual(['a.bin', 'src.bin']);
  });

  describe('final placement', () => {
    let src: string;
    let dst: string;

    beforeEach(async () => {
      src = path.join(dir, 'src.bin');
      dst = path.join(dir, 'dst.bin');
      await writeFile(src, 'new bytes');
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    const leftOver = async () => (await readdir(dir)).sort((a, b) => a.localeCompare(b));

    it('never replaces an existing dst by default: EEXIST, dst untouched, no .part', async () => {
      await writeFile(dst, 'old');
      const err: unknown = await hashingCopy(src, dst).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'EEXIST' });
      expect(isDestinationTaken(err)).toBe(true);
      expect(isSourceError(err)).toBe(false);
      expect(await readFile(dst, 'utf8')).toBe('old');
      expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
    });

    it('replaces an existing dst under place replace', async () => {
      await writeFile(dst, 'old');
      await hashingCopy(src, dst, { place: 'replace' });
      expect(await readFile(dst, 'utf8')).toBe('new bytes');
      expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
    });

    it('falls back to an exclusive create and a rename where hard links are unsupported', async () => {
      const link = vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
      await hashingCopy(src, dst, { mtime: 1_700_000_000_000 });
      expect(link).toHaveBeenCalledTimes(1);
      expect(await readFile(dst, 'utf8')).toBe('new bytes');
      expect(Math.round((await stat(dst)).mtimeMs)).toBe(1_700_000_000_000);
      expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);

      await writeFile(dst, 'old');
      const err: unknown = await hashingCopy(src, dst).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'EEXIST' });
      expect(isDestinationTaken(err)).toBe(true);
      expect(await readFile(dst, 'utf8')).toBe('old');
      expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
    });

    it('passes on any other link error, removing the .part', async () => {
      vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));
      const err: unknown = await hashingCopy(src, dst).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'EIO' });
      expect(isDestinationTaken(err)).toBe(false);
      expect(await leftOver()).toEqual(['src.bin']);
    });
  });

  it('rejects with the error a throwing verify raises, removing the .part and leaving dst untouched', async () => {
    const src = path.join(dir, 'src.bin');
    const dst = path.join(dir, 'dst.bin');
    await writeFile(src, 'new bytes');
    await writeFile(dst, 'old');
    const bad = new Error('bad copy');
    await expect(
      hashingCopy(src, dst, {
        verify: async () => {
          throw bad;
        },
      }),
    ).rejects.toBe(bad);
    expect((await readdir(dir)).sort((a, b) => a.localeCompare(b))).toEqual(['dst.bin', 'src.bin']);
    expect(await readFile(dst, 'utf8')).toBe('old');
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

  it('tags an error reading the source, keeping its code', async () => {
    const err: unknown = await hashingCopy(path.join(dir, 'missing.bin'), path.join(dir, 'dst.bin')).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'ENOENT', source: 'src' });
    expect(isSourceError(err)).toBe(true);
    expect(await readdir(dir)).toEqual([]);
  });

  it('does not tag an error writing the destination, nor an abort', async () => {
    const src = path.join(dir, 'src.bin');
    await writeFile(src, 'abc');
    const err: unknown = await hashingCopy(src, path.join(dir, 'no-such-dir', 'dst.bin')).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'ENOENT' });
    expect(isSourceError(err)).toBe(false);

    const ctrl = new AbortController();
    ctrl.abort();
    const aborted: unknown = await hashingCopy(src, path.join(dir, 'dst.bin'), { signal: ctrl.signal }).catch((e: unknown) => e);
    expect(aborted).toMatchObject({ name: 'AbortError' });
    expect(isSourceError(aborted)).toBe(false);
  });
});

describe('hashingRename', () => {
  let src: string;
  let dst: string;
  const leftOver = async () => (await readdir(dir)).sort((a, b) => a.localeCompare(b));

  beforeEach(async () => {
    src = path.join(dir, 'src.bin');
    dst = path.join(dir, 'dst.bin');
    await writeFile(src, randomBytes(512 * 1024));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hashes the source in one pass, then gives dst the very file: the bytes, the time, the hashes; src is gone', async () => {
    const bytes = await readFile(src);
    const expected = await hashFile(src, { sha1: true });
    const sizes: number[] = [];
    const hashes = await hashingRename(src, dst, { sha1: true, mtime: 1_700_000_000_000, highWaterMark: 64 * 1024, onBytes: (n) => sizes.push(n) });
    expect(hashes).toEqual(expected);
    expect((await readFile(dst)).equals(bytes)).toBe(true);
    expect(await leftOver()).toEqual(['dst.bin']);
    expect(Math.round((await stat(dst)).mtimeMs)).toBe(1_700_000_000_000);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(bytes.length);
    expect(sizes.length).toBeGreaterThan(1);
  });

  it('computes sha1 only when asked', async () => {
    expect((await hashingRename(src, dst)).sha1).toBeUndefined();
  });

  it('never replaces an existing dst by default: EEXIST marked taken, both files untouched', async () => {
    await writeFile(dst, 'old');
    const before = await readFile(src);
    const err: unknown = await hashingRename(src, dst).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'EEXIST' });
    expect(isDestinationTaken(err)).toBe(true);
    expect(isCrossDevice(err)).toBe(false);
    expect(await readFile(dst, 'utf8')).toBe('old');
    expect((await readFile(src)).equals(before)).toBe(true);
    expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
  });

  it('replaces an existing dst under place replace', async () => {
    await writeFile(dst, 'old');
    const bytes = await readFile(src);
    await hashingRename(src, dst, { place: 'replace' });
    expect((await readFile(dst)).equals(bytes)).toBe(true);
    expect(await leftOver()).toEqual(['dst.bin']);
  });

  it('falls back to a reserved name and a rename where hard links are unsupported', async () => {
    const link = vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    const bytes = await readFile(src);
    await hashingRename(src, dst);
    expect(link).toHaveBeenCalledTimes(1);
    expect((await readFile(dst)).equals(bytes)).toBe(true);
    expect(await leftOver()).toEqual(['dst.bin']);
  });

  it('runs verify on a hidden .part beside dst after the rename: src gone, dst not yet there', async () => {
    const seen: Array<{ at: string; srcExists: boolean; dstExists: boolean; same: boolean }> = [];
    const hashes = await hashingRename(src, dst, {
      verify: async (at, h) => {
        seen.push({ at, srcExists: existsSync(src), dstExists: existsSync(dst), same: (await hashFile(at)).xxh128 === h.xxh128 });
      },
    });
    expect(seen).toEqual([{ at: expect.any(String), srcExists: false, dstExists: false, same: true }]);
    expect(path.dirname(seen[0]!.at)).toBe(dir);
    expect(path.basename(seen[0]!.at)).toMatch(/^\.dst\.bin\.[0-9a-f]{12}\.part$/);
    expect(hashes.xxh128).toMatch(/^[0-9a-f]{32}$/);
    expect(await leftOver()).toEqual(['dst.bin']);
  });

  it('puts the file back where it was when verify throws', async () => {
    const bytes = await readFile(src);
    const bad = new Error('bad read-back');
    await expect(hashingRename(src, dst, { verify: async () => { throw bad; } })).rejects.toBe(bad);
    expect(await leftOver()).toEqual(['src.bin']);
    expect((await readFile(src)).equals(bytes)).toBe(true);
  });

  it('leaves the old dst intact and the source back when an overwrite fails its verify (R705)', async () => {
    await writeFile(dst, 'old destination');
    const bytes = await readFile(src);
    const bad = new Error('bad read-back');
    await expect(hashingRename(src, dst, { place: 'replace', verify: async () => { throw bad; } })).rejects.toBe(bad);
    expect(await readFile(dst, 'utf8')).toBe('old destination');
    expect((await readFile(src)).equals(bytes)).toBe(true);
    expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
  });

  it.each(['exclusive', 'replace'] as const)('raises a cross-device error when the rename says EXDEV (%s), leaving src and nothing beside dst', async (place) => {
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('EXDEV'), { code: 'EXDEV' }));
    const before = await readFile(src);
    const err: unknown = await hashingRename(src, dst, { place }).catch((e: unknown) => e);
    expect(isCrossDevice(err)).toBe(true);
    expect(isDestinationTaken(err)).toBe(false);
    expect(await leftOver()).toEqual(['src.bin']);
    expect((await readFile(src)).equals(before)).toBe(true);
  });

  it('passes on any other rename error and leaves src', async () => {
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));
    const err: unknown = await hashingRename(src, dst, { place: 'replace' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'EIO' });
    expect(isCrossDevice(err)).toBe(false);
    expect(await leftOver()).toEqual(['src.bin']);
  });

  it('tags an error reading the source, keeping its code, and renames nothing', async () => {
    const err: unknown = await hashingRename(path.join(dir, 'missing.bin'), dst).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'ENOENT', source: 'src' });
    expect(isSourceError(err)).toBe(true);
    expect(await leftOver()).toEqual(['src.bin']);
  });

  it('rejects with AbortError after the first chunk, before any rename', async () => {
    const ctrl = new AbortController();
    await expect(
      hashingRename(src, dst, { highWaterMark: 16 * 1024, signal: ctrl.signal, onBytes: () => ctrl.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await leftOver()).toEqual(['src.bin']);
  });
});

describe('markSourceError', () => {
  it('ignores values that are not objects', () => {
    expect(() => markSourceError('boom')).not.toThrow();
    expect(isSourceError('boom')).toBe(false);
    expect(isSourceError(null)).toBe(false);
  });
});
