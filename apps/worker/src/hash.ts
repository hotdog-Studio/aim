import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform, Writable } from 'node:stream';
import type { Readable, Stream } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createXXHash128 } from 'hash-wasm';
import { renameRetry } from './fsutil.ts';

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
   * Runs after the fsync and before the `.part` takes the final name, with the `.part` path and
   * the stream hashes. Throwing removes the `.part`, leaves `dst` untouched and rejects with that error.
   */
  verify?: (partPath: string, hashes: CopyHashes) => Promise<void>;
  /**
   * How the verified copy takes the name `dst`. `exclusive` (the default) never replaces a file:
   * when `dst` exists the copy rejects with `EEXIST` (see `isDestinationTaken`), its `.part`
   * removed. `replace` renames over whatever is there (`collision: 'overwrite'`).
   */
  place?: 'exclusive' | 'replace';
}

/**
 * `link` errors that mean the filesystem has no hard links: EPERM (vfat and exFAT on Linux),
 * ENOTSUP / EOPNOTSUPP (SMB and some FUSE mounts), ENOSYS, EXDEV, and EISDIR, which is how libuv
 * reports the ERROR_INVALID_FUNCTION some Windows volumes return.
 */
const NO_HARD_LINKS: ReadonlySet<string> = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EISDIR']);

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;

/** True for the error an `exclusive` placement raises when another file already has the name. */
export function isDestinationTaken(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { taken?: unknown }).taken === true;
}

function markTaken(err: unknown): void {
  if (codeOf(err) === 'EEXIST') (err as { taken?: boolean }).taken = true;
}

/** A hidden `.part` beside `dst` with a random name, so two writers of one `dst` never share it. */
export function partPathFor(dst: string): string {
  return path.join(path.dirname(dst), `.${path.basename(dst)}.${randomBytes(6).toString('hex')}.part`);
}

/** The name `partPathFor` gives: `.<name>.<12 lower-case hex>.part`. */
const PART_NAME = /^\..+\.[0-9a-f]{12}\.part$/;

/** True for a file name `partPathFor` made, so a crash's leftovers can be told from anyone else's files. */
export const isPartFile = (name: string): boolean => PART_NAME.test(name);

/**
 * The fallback without hard links: an exclusive create reserves `dst` (EEXIST when the name is
 * taken) and the rename then replaces only that empty placeholder. That leaves a small window: a
 * writer that renames over `dst` between the two (another process, or an `overwrite` copy) loses
 * its file to this one, and a reader may see the empty placeholder: for as long as the rename takes,
 * which is up to about a second when the system refuses it for a moment (`renameRetry`).
 */
async function reserveAndRename(part: string, dst: string): Promise<void> {
  const handle = await fs.promises.open(dst, 'wx');
  await handle.close();
  try {
    await renameRetry(part, dst);
  } catch (err) {
    await fs.promises.unlink(dst).catch(() => undefined); // only the empty placeholder
    throw err;
  }
}

/**
 * Gives the verified `part` the name `dst` without replacing a file: a hard link fails with
 * EEXIST when the name is taken; once it holds, the `.part` name is dropped.
 */
async function placeExclusive(part: string, dst: string): Promise<void> {
  try {
    await fs.promises.link(part, dst);
  } catch (err) {
    if (!NO_HARD_LINKS.has(codeOf(err) ?? '')) throw err;
    await reserveAndRename(part, dst);
    return;
  }
  // `dst` holds the bytes now; a `.part` that cannot be removed is only a second name for them.
  await fs.promises.unlink(part).catch(() => undefined);
}

async function placeFinal(part: string, dst: string, mode: CopyOptions['place']): Promise<void> {
  if (mode === 'replace') {
    await renameRetry(part, dst);
    return;
  }
  try {
    await placeExclusive(part, dst);
  } catch (err) {
    markTaken(err);
    throw err;
  }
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

/** What a file's result says when a copy did not match the checksum it was checked against, and the words of the error that raises it. */
export const CHECKSUM_MISMATCH = 'checksum mismatch';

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

/** Gives `file` the epoch-millisecond `mtime` as both atime and mtime; does nothing when there is none (the copy keeps its own). */
async function applyMtime(file: string, mtime: number | undefined): Promise<void> {
  if (mtime === undefined) return;
  const seconds = mtime / 1000;
  await fs.promises.utimes(file, seconds, seconds);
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
 * Streams src to a hidden, uniquely named `.part` beside dst while hashing, fsyncs, runs
 * `verify`, restores mtime on the part, then gives it the name dst (see `place`). On any error or abort
 * before that the .part is removed and dst is left untouched, so an unverified .part never takes
 * the final name. Errors from reading `src` are tagged with `markSourceError`.
 */
export async function hashingCopy(
  src: string,
  dst: string,
  opts: CopyOptions = {},
): Promise<CopyHashes> {
  const part = partPathFor(dst);
  const hasher = await createHasher(opts);
  const input = fs.createReadStream(src, { highWaterMark: opts.highWaterMark });
  const output = fs.createWriteStream(part, { flags: 'wx' });
  const origin = firstFailure(input, [hasher.stream, output]);
  try {
    await pipeline(input, hasher.stream, output, { signal: opts.signal });
    await fsyncFile(part);
    const hashes = hasher.result();
    await opts.verify?.(part, hashes);
    // The time goes on the verified part, not on the name after the rename: a rename keeps it, and a writer that renames over `dst` in between
    // never leaves its bytes under another writer's time (G6). A time that cannot be set fails the copy before `dst` is touched.
    await applyMtime(part, opts.mtime);
    await placeFinal(part, dst, opts.place);
    return hashes;
  } catch (error) {
    if (origin() === 'src') markSourceError(error);
    await fs.promises.unlink(part).catch(() => undefined);
    throw error;
  }
}

/**
 * Reads a file once and returns its XXH3-128 (and optionally SHA-1) digests. `onBytes` hears each chunk, as in a copy's read.
 */
export async function hashFile(
  path: string,
  opts: { sha1?: boolean; signal?: AbortSignal; onBytes?: (n: number) => void; highWaterMark?: number } = {},
): Promise<CopyHashes> {
  const hasher = await createHasher(opts);
  await pipeline(
    fs.createReadStream(path, { highWaterMark: opts.highWaterMark }),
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

/** The source cannot be linked into place (or is no longer the file the job read): nothing was touched and the caller copies instead. */
export class LinkRefusedError extends Error {
  readonly code: string;
  constructor(src: string, dst: string, reason: string, code = 'ELINKREFUSED') {
    super(`${src} cannot be linked to ${dst}: ${reason}`);
    this.name = 'LinkRefusedError';
    this.code = code;
  }
}

/** True for the error `hashingLink` raises when it did nothing and the file is to be copied. */
export const isLinkRefused = (err: unknown): boolean => err instanceof LinkRefusedError;

export interface LinkOptions extends CopyOptions {
  /** The size and mtime (epoch ms, rounded) the job read the source at: a source that differs now is refused, not linked. */
  expect?: { size: number; mtime: number };
}

/**
 * The rename fast path's placement: puts `src` at `dst` WITHOUT a copy and WITHOUT ever leaving the file under a
 * name a crash sweep deletes. `src` is hard-linked to a hidden `.part` beside `dst` (so the source name stays), the `.part` is
 * checked (`expect`), read once to hash it (xxh128, sha1 when wanted, the bytes counted through `onBytes`), passed to `verify`
 * (a `reread` reads it again), given `mtime`, and only then takes the name `dst` by a copy's final-placement rules (`place`:
 * `exclusive` never replaces a file and rejects with `EEXIST`, see `isDestinationTaken`; `replace` renames over it). `dst` is
 * untouched until the file is verified. The caller removes the SOURCE name last, once everything else of the file's export has
 * succeeded: until then a crash leaves the source and, at worst, a second name for it that the `.part` sweep removes.
 *
 * Any error from the first link (EXDEV, EPERM, EACCES, EROFS, ENOTSUP, EMLINK, a missing source...) or a changed source rejects with a
 * `LinkRefusedError` having touched nothing, and the caller copies. Every later failure removes the `.part` (the source is intact) and
 * rejects with its own error; errors from reading the file are tagged with `markSourceError`.
 */
export async function hashingLink(src: string, dst: string, opts: LinkOptions = {}): Promise<CopyHashes> {
  const part = partPathFor(dst);
  try {
    await fs.promises.link(src, part);
  } catch (error) {
    throw new LinkRefusedError(src, dst, (error as Error).message, codeOf(error));
  }
  try {
    await refuseIfChanged(src, dst, part, opts.expect);
    let hashes: CopyHashes;
    try {
      hashes = await hashFile(part, opts);
    } catch (error) {
      markSourceError(error);
      throw error;
    }
    await opts.verify?.(part, hashes);
    await applyMtime(part, opts.mtime);
    await placeFinal(part, dst, opts.place);
    return hashes;
  } catch (error) {
    await fs.promises.unlink(part).catch(() => undefined); // only a second name for the source
    throw error;
  }
}

async function refuseIfChanged(src: string, dst: string, part: string, expect: LinkOptions['expect']): Promise<void> {
  if (expect === undefined) return;
  const st = await fs.promises.lstat(part);
  if (st.size !== expect.size || Math.round(st.mtimeMs) !== expect.mtime) throw new LinkRefusedError(src, dst, 'it changed since the job read it');
}
