import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { Transform, Writable } from 'node:stream';
import type { Readable, Stream } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createXXHash128 } from 'hash-wasm';

export interface CopyHashes {
  xxh128: string;
  sha1?: string;
}

export interface CopyOptions {
  sha1?: boolean;
  onBytes?: (n: number) => void;
  signal?: AbortSignal;
  /** Epoch milliseconds applied to the destination as both atime and mtime. */
  mtime?: number;
  highWaterMark?: number;
  /**
   * Runs after the fsync and before the rename, with the `.part` path and the stream hashes.
   * Throwing removes the `.part`, leaves `dst` untouched and rejects with that error.
   */
  verify?: (partPath: string, hashes: CopyHashes) => Promise<void>;
}

/**
 * Tags an error as raised while reading the source (`source: 'src'`, `code` kept), so a
 * caller can tell a bad card from a bad destination. An abort is the caller's own doing
 * and is never tagged.
 */
export function markSourceError(err: unknown): void {
  if (typeof err !== 'object' || err === null) return;
  if ((err as { name?: unknown }).name === 'AbortError') return;
  (err as { source?: string }).source = 'src';
}

/** True for an error `markSourceError` tagged. */
export function isSourceError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { source?: unknown }).source === 'src';
}

/** Lower-case, zero-padded 32 hex characters (the canonical XXH128 text form, `xxhsum -H2`). */
export function xxh128Hex(digest: bigint): string {
  return digest.toString(16).padStart(32, '0');
}

/** A pass-through stream that feeds every chunk to XXH3-128 (and SHA-1 when requested). */
async function createHasher(opts: { sha1?: boolean; onBytes?: (n: number) => void }) {
  const xxh = await createXXHash128();
  xxh.init();
  // SHA-1 is a file-integrity manifest checksum here, not a security control.
  const sha1 = opts.sha1 ? createHash('sha1') : null; // NOSONAR
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      xxh.update(chunk);
      sha1?.update(chunk);
      opts.onBytes?.(chunk.length);
      callback(null, chunk);
    },
  });
  const result = (): CopyHashes => {
    const hashes: CopyHashes = { xxh128: xxh.digest('hex') };
    if (sha1) hashes.sha1 = sha1.digest('hex');
    return hashes;
  };
  return { stream, result };
}

/**
 * Which side of a pipeline failed first. A failure on one stream is passed on to the others
 * (pipeline destroys them with the same error), so only the first `error` event says where it began.
 */
function firstFailure(input: Readable, rest: Stream[]): () => 'src' | 'other' | undefined {
  let origin: 'src' | 'other' | undefined;
  input.on('error', () => {
    origin ??= 'src';
  });
  for (const stream of rest) {
    stream.on('error', () => {
      origin ??= 'other';
    });
  }
  return () => origin;
}

async function fsyncFile(file: string): Promise<void> {
  const handle = await fs.promises.open(file, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Streams src to `dst.part` while hashing, fsyncs, runs `verify`, then renames to dst and
 * restores mtime. On any error or abort before the rename the .part is removed and dst is
 * left untouched, so an unverified .part never takes the final name. Errors from reading
 * `src` are tagged with `markSourceError`.
 */
export async function hashingCopy(
  src: string,
  dst: string,
  opts: CopyOptions = {},
): Promise<CopyHashes> {
  const part = `${dst}.part`;
  const hasher = await createHasher(opts);
  const input = fs.createReadStream(src, { highWaterMark: opts.highWaterMark });
  const output = fs.createWriteStream(part);
  const origin = firstFailure(input, [hasher.stream, output]);
  try {
    await pipeline(input, hasher.stream, output, { signal: opts.signal });
    await fsyncFile(part);
    const hashes = hasher.result();
    await opts.verify?.(part, hashes);
    await fs.promises.rename(part, dst);
    if (opts.mtime !== undefined) {
      const seconds = opts.mtime / 1000;
      await fs.promises.utimes(dst, seconds, seconds);
    }
    return hashes;
  } catch (error) {
    if (origin() === 'src') markSourceError(error);
    await fs.promises.unlink(part).catch(() => undefined);
    throw error;
  }
}

/** Reads a file once and returns its XXH3-128 (and optionally SHA-1) digests. */
export async function hashFile(
  path: string,
  opts: { sha1?: boolean; signal?: AbortSignal } = {},
): Promise<CopyHashes> {
  const hasher = await createHasher(opts);
  await pipeline(
    fs.createReadStream(path),
    hasher.stream,
    new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
    { signal: opts.signal },
  );
  return hasher.result();
}
