import { createXXHash128 } from 'hash-wasm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SLICE_BYTES, hashFile } from './hash.ts';

/** `size` bytes of a repeating, non-trivial pattern. */
function bytesOf(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) % 251;
  return bytes;
}

/** The digest the worker's hash.ts stores: hash-wasm's XXH128 of the whole buffer, as hex. */
async function workerDigest(bytes: Uint8Array): Promise<string> {
  const hasher = await createXXHash128();
  hasher.init();
  hasher.update(bytes);
  return hasher.digest('hex');
}

describe('hashFile', () => {
  it('reads 5 MiB in two slices and gives the worker digest of the same bytes', async () => {
    const bytes = bytesOf(5 * 1024 * 1024);
    const read: number[] = [];
    const digest = await hashFile(new Blob([bytes]), (n) => read.push(n));
    expect(digest).toBe(await workerDigest(bytes));
    expect(read).toEqual([SLICE_BYTES, 1024 * 1024]);
  });

  it('gives 32 lower-case hex characters, an empty file included', async () => {
    const empty = await hashFile(new Blob([]));
    expect(empty).toMatch(/^[0-9a-f]{32}$/);
    expect(empty).toBe(await workerDigest(new Uint8Array(0)));
    expect(await hashFile(new Blob([bytesOf(10)]))).toMatch(/^[0-9a-f]{32}$/);
  });

  it('tells different bytes apart', async () => {
    const a = bytesOf(1000);
    const b = bytesOf(1000);
    b[999] = (b[999]! + 1) % 256;
    expect(await hashFile(new Blob([a]))).not.toBe(await hashFile(new Blob([b])));
  });
});

describe('hashFile with one hasher (SW-B-12)', () => {
  afterEach(() => {
    vi.doUnmock('hash-wasm');
    vi.resetModules();
  });

  it('makes one hasher for the files hashed one after the other, each from a fresh start', async () => {
    vi.resetModules();
    const made = vi.fn();
    vi.doMock('hash-wasm', async (importOriginal) => {
      const actual = await importOriginal<typeof import('hash-wasm')>();
      return {
        ...actual,
        createXXHash128: (...args: Parameters<typeof actual.createXXHash128>) => {
          made();
          return actual.createXXHash128(...args);
        },
      };
    });
    const { hashFile: hashAgain } = await import('./hash.ts');
    const inputs = [bytesOf(3 * SLICE_BYTES), bytesOf(10), new Uint8Array(0), bytesOf(SLICE_BYTES + 1), bytesOf(10)];

    const digests: string[] = [];
    for (const bytes of inputs) digests.push(await hashAgain(new Blob([bytes]))); // NOSONAR: one after the other is the case

    expect(digests).toEqual(await Promise.all(inputs.map(workerDigest)));
    expect(made).toHaveBeenCalledTimes(1);
  });

  it('keeps the digests of files hashed at the same time apart, and does not wait for a file whose read never ends', async () => {
    const inputs = [bytesOf(3 * SLICE_BYTES), bytesOf(10), new Uint8Array(0), bytesOf(SLICE_BYTES + 1)];
    const stalled = new Blob([bytesOf(10)]);
    Object.defineProperty(stalled, 'slice', { value: () => ({ arrayBuffer: () => new Promise<ArrayBuffer>(() => undefined) }) });
    void hashFile(stalled);

    const digests = await Promise.all(inputs.map((bytes) => hashFile(new Blob([bytes]))));

    expect(digests).toEqual(await Promise.all(inputs.map(workerDigest)));
  });

  it('goes on hashing after a file that cannot be read', async () => {
    const unreadable = new Blob([bytesOf(10)]);
    Object.defineProperty(unreadable, 'slice', { value: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }) });
    await expect(hashFile(unreadable)).rejects.toThrow('NotReadableError');
    expect(await hashFile(new Blob([bytesOf(10)]))).toBe(await workerDigest(bytesOf(10)));
  });
});
