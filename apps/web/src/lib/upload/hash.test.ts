import { createXXHash128 } from 'hash-wasm';
import { describe, expect, it } from 'vitest';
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
