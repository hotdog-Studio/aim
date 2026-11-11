import { createXXHash128 } from 'hash-wasm';
import type { IHasher } from 'hash-wasm';

/** How much of a file is read at a time: one slice in memory, and the page gets a turn between slices. */
export const SLICE_BYTES = 4 * 1024 * 1024;

/**
 * Hashers no file is using: a WebAssembly instance is not made per file (SW-B-12) but taken from here, and put back when
 * its file has been hashed. A file hashed at the same time as another, or one whose read never ends, has a hasher of its own.
 */
const idle: IHasher[] = [];

/** Feeds `file` to `hasher` from `offset` on, one awaited slice at a time (recursive, not a loop of awaits). */
async function feed(hasher: IHasher, file: Blob, offset: number, onBytes?: (n: number) => void): Promise<void> {
  if (offset >= file.size) return;
  const end = Math.min(offset + SLICE_BYTES, file.size);
  hasher.update(new Uint8Array(await file.slice(offset, end).arrayBuffer()));
  onBytes?.(end - offset);
  return feed(hasher, file, end, onBytes);
}

/**
 * XXH128 of the file as 32 lower-case hex, read in SLICE_BYTES slices (`file.slice(a, b).arrayBuffer()`
 * awaited per slice, so the page stays responsive). The same digest as the worker's hash.ts, which
 * stores it in `job_files.checksum`: both use hash-wasm's `createXXHash128`. The hasher is reused
 * from file to file (`init()` starts each afresh).
 */
export async function hashFile(file: Blob, onBytes?: (n: number) => void): Promise<string> {
  const hasher = idle.pop() ?? (await createXXHash128());
  try {
    hasher.init();
    await feed(hasher, file, 0, onBytes);
    return hasher.digest('hex');
  } finally {
    idle.push(hasher);
  }
}
