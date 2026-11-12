import { randomBytes } from 'node:crypto';
import fs, { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashFile, hashingCopy, hashingLink, isDestinationTaken, isLinkRefused, isSourceError, markSourceError, xxh128Hex } from './hash.ts';
import { sweepPartFiles } from './lifecycle.ts';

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

    it('gives the part its time before the rename, so the name never carries another time than its own bytes (G6)', async () => {
      const mtime = 1_700_000_000_000;
      const atRename: number[] = [];
      const rename = fs.promises.rename.bind(fs.promises);
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        atRename.push(Math.round((await stat(from)).mtimeMs));
        return rename(from, to);
      });
      await writeFile(dst, 'old');
      await hashingCopy(src, dst, { place: 'replace', mtime });
      // The rename carries the part's time over the name, on this file system (POSIX and Windows alike).
      expect(atRename).toEqual([mtime]);
      expect(Math.round((await stat(dst)).mtimeMs)).toBe(mtime);
    });

    it('leaves the name with the later writer’s bytes and time when it renames over the first writer between its rename and its end (G6)', async () => {
      const other = path.join(dir, 'other.bin');
      await writeFile(other, 'other bytes');
      const first = 1_600_000_000_000;
      const second = 1_700_000_000_000;
      const rename = fs.promises.rename.bind(fs.promises);
      let raced = false;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        await rename(from, to);
        if (raced) return;
        // The first writer has just renamed over `dst`: a second writer replaces it entire before the first goes on.
        raced = true;
        await hashingCopy(other, dst, { place: 'replace', mtime: second });
      });
      await hashingCopy(src, dst, { place: 'replace', mtime: first });
      expect(await readFile(dst, 'utf8')).toBe('other bytes');
      expect(Math.round((await stat(dst)).mtimeMs)).toBe(second);
      expect(await leftOver()).toEqual(['dst.bin', 'other.bin', 'src.bin']);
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

describe('hashingLink', () => {
  let src: string;
  let dst: string;
  let bytes: Buffer;
  const leftOver = async () => (await readdir(dir)).sort((a, b) => a.localeCompare(b));
  const real = fs.promises.link.bind(fs.promises);

  beforeEach(async () => {
    src = path.join(dir, 'src.bin');
    dst = path.join(dir, 'dst.bin');
    bytes = randomBytes(512 * 1024);
    await writeFile(src, bytes);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('links the source into place after one hashing read: the bytes, the time, the hashes; the source keeps its name', async () => {
    const expected = await hashFile(src, { sha1: true });
    const sizes: number[] = [];
    const hashes = await hashingLink(src, dst, { sha1: true, mtime: 1_700_000_000_000, highWaterMark: 64 * 1024, onBytes: (n) => sizes.push(n) });
    expect(hashes).toEqual(expected);
    expect((await readFile(dst)).equals(bytes)).toBe(true);
    expect((await readFile(src)).equals(bytes)).toBe(true);
    expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
    // One inode: the time set on the link is the source's too.
    expect(Math.round((await stat(dst)).mtimeMs)).toBe(1_700_000_000_000);
    expect(Math.round((await stat(src)).mtimeMs)).toBe(1_700_000_000_000);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(bytes.length);
    expect(sizes.length).toBeGreaterThan(1);
  });

  it('computes sha1 only when asked', async () => {
    expect((await hashingLink(src, dst)).sha1).toBeUndefined();
  });

  it('never replaces an existing dst by default: EEXIST marked taken, both files untouched, no .part', async () => {
    await writeFile(dst, 'old');
    const err: unknown = await hashingLink(src, dst).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'EEXIST' });
    expect(isDestinationTaken(err)).toBe(true);
    expect(isLinkRefused(err)).toBe(false);
    expect(await readFile(dst, 'utf8')).toBe('old');
    expect((await readFile(src)).equals(bytes)).toBe(true);
    expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
  });

  it('replaces an existing dst under place replace, only once it is verified', async () => {
    await writeFile(dst, 'old');
    await hashingLink(src, dst, { place: 'replace' });
    expect((await readFile(dst)).equals(bytes)).toBe(true);
    expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
  });

  it('places the link by a reserved name and a rename where the destination takes no hard links', async () => {
    let calls = 0;
    // The first link (source to .part) is real; the second (.part to dst) is refused.
    vi.spyOn(fs.promises, 'link').mockImplementation(async (a, b) => {
      calls += 1;
      if (calls === 1) return real(a, b);
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    await hashingLink(src, dst);
    expect(calls).toBe(2);
    expect((await readFile(dst)).equals(bytes)).toBe(true);
    expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
  });

  it.each(['EXDEV', 'EPERM', 'EACCES', 'EROFS', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'EIO'])(
    'raises a link refusal when linking the source says %s: nothing was touched, no byte read',
    async (code) => {
      vi.spyOn(fs.promises, 'link').mockRejectedValue(Object.assign(new Error(code), { code }));
      const sizes: number[] = [];
      const err: unknown = await hashingLink(src, dst, { onBytes: (n) => sizes.push(n) }).catch((e: unknown) => e);
      expect(isLinkRefused(err)).toBe(true);
      expect(isDestinationTaken(err)).toBe(false);
      expect(sizes).toEqual([]);
      expect(await leftOver()).toEqual(['src.bin']);
      expect((await readFile(src)).equals(bytes)).toBe(true);
    },
  );

  it('refuses a source whose size or time is no longer what the job read, removing the link', async () => {
    const { size, mtimeMs } = await stat(src);
    const seen = (expect_: { size: number; mtime: number }) => hashingLink(src, dst, { expect: expect_ }).catch((e: unknown) => e);
    expect(isLinkRefused(await seen({ size: size + 1, mtime: Math.round(mtimeMs) }))).toBe(true);
    expect(isLinkRefused(await seen({ size, mtime: Math.round(mtimeMs) + 1 }))).toBe(true);
    expect(await leftOver()).toEqual(['src.bin']);
    await hashingLink(src, dst, { expect: { size, mtime: Math.round(mtimeMs) } });
    expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
  });

  it('runs verify on a hidden .part beside dst: the source still has its name, dst is not there yet', async () => {
    const seen: Array<{ at: string; srcExists: boolean; dstExists: boolean; same: boolean }> = [];
    await hashingLink(src, dst, {
      verify: async (at, h) => {
        seen.push({ at, srcExists: existsSync(src), dstExists: existsSync(dst), same: (await hashFile(at)).xxh128 === h.xxh128 });
      },
    });
    expect(seen).toEqual([{ at: expect.any(String), srcExists: true, dstExists: false, same: true }]);
    expect(path.dirname(seen[0]!.at)).toBe(dir);
    expect(path.basename(seen[0]!.at)).toMatch(/^\.dst\.bin\.[0-9a-f]{12}\.part$/);
    expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
  });

  it('removes the .part and touches neither file when verify throws, also under replace (the old dst stays)', async () => {
    await writeFile(dst, 'old destination');
    const bad = new Error('bad read-back');
    await expect(hashingLink(src, dst, { place: 'replace', verify: async () => { throw bad; } })).rejects.toBe(bad);
    expect(await readFile(dst, 'utf8')).toBe('old destination');
    expect((await readFile(src)).equals(bytes)).toBe(true);
    expect(await leftOver()).toEqual(['dst.bin', 'src.bin']);
  });

  it('rejects with AbortError after the first chunk, removing the .part and keeping the source', async () => {
    const ctrl = new AbortController();
    await expect(hashingLink(src, dst, { highWaterMark: 16 * 1024, signal: ctrl.signal, onBytes: () => ctrl.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(await leftOver()).toEqual(['src.bin']);
  });

  it('refuses a source that is not there (the copy then reports the read error)', async () => {
    const err: unknown = await hashingLink(path.join(dir, 'missing.bin'), dst).catch((e: unknown) => e);
    expect(isLinkRefused(err)).toBe(true);
    expect(await leftOver()).toEqual(['src.bin']);
  });

  describe('a crash at any stage never loses the file: the next start sweeps the .part files and the source is still there', () => {
    const sweep = () => sweepPartFiles([dir], () => undefined);
    const intact = async () => expect((await readFile(src)).equals(bytes)).toBe(true);

    it('right after the link', async () => {
      const lstat = fs.promises.lstat.bind(fs.promises);
      let swept = 0;
      // The next start comes between the link and the check of the .part.
      vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, o?: unknown) => {
        swept += await sweep();
        return lstat(p, o as never);
      }) as never);
      const { size, mtimeMs } = await stat(src);
      await hashingLink(src, dst, { expect: { size, mtime: Math.round(mtimeMs) } }).catch(() => undefined);
      expect(swept).toBe(1);
      await intact();
    });

    it('while it is verified', async () => {
      await hashingLink(src, dst, {
        verify: async () => {
          expect(await sweep()).toBe(1);
          await intact();
        },
      }).catch(() => undefined); // the sweep took the .part from under the verify: the placement may fail, the source may not be lost
      await intact();
    });

    it('after it is placed: both names are there and a sweep finds nothing', async () => {
      await hashingLink(src, dst);
      expect(await sweep()).toBe(0);
      await intact();
      expect((await readFile(dst)).equals(bytes)).toBe(true);
    });
  });
});

describe('markSourceError', () => {
  it('ignores values that are not objects', () => {
    expect(() => markSourceError('boom')).not.toThrow();
    expect(isSourceError('boom')).toBe(false);
    expect(isSourceError(null)).toBe(false);
  });
});
