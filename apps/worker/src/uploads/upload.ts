import { createWriteStream } from 'node:fs';
import { mkdir, rm, truncate, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MAX_CHUNK_BYTES } from '@aim/core/upload';
import type { ManifestFile, UploadManifest, UploadOffsets } from '@aim/core/upload';
import { ChunkRangeError, ConflictError, NotFoundError, TooLargeError, messageOf } from '../errors.ts';
import { renameRetry } from '../fsutil.ts';
import { hashFile } from '../hash.ts';
import { NotReceivingError } from './errors.ts';
import { Outbox } from './outbox.ts';
import { Patience } from './patience.ts';
import type { ChunkAnswer, ChunkListener, ChunkRange, Received, RegistryDeps, UploadEntry } from './types.ts';

/** Why a wanted file the browser never sent fails: `failed` / `not_received` in the job. */
export const NOT_RECEIVED = 'not received';
/** Why a file whose bytes twice did not hash to the manifest fails (review focus 2). */
export const CHECKSUM_MISMATCH = 'checksum mismatch';
/** A file is sent once more after a mismatch; the second mismatch fails it. */
const MISMATCHES_ALLOWED = 2;

/** `pending` until the job's receive starts; `ended` once every file is settled, or on finish, give-up or cancel. */
type Stage = 'pending' | 'receiving' | 'ended' | 'dropped';

/** A wanted file: how much of it `<n>.part` holds, and once settled, how it ended. */
interface Incoming {
  readonly file: ManifestFile;
  offset: number;
  /** A chunk is being appended, or the complete file checked: another chunk for it is refused. */
  busy: boolean;
  mismatches: number;
  outcome?: Received;
}

const failed = (file: ManifestFile, error: string): Received => ({ n: file.n, relpath: file.relpath, error });

/** Refuses a chunk that is too large, names another size, or does not continue the file where it stands. */
function checkRange(f: Incoming, range: ChunkRange): void {
  if (range.end - range.start + 1 > MAX_CHUNK_BYTES) throw new TooLargeError(`A chunk carries at most ${MAX_CHUNK_BYTES} bytes`);
  if (range.total !== f.file.size) {
    throw new ChunkRangeError(f.offset, `${f.file.relpath} has ${f.file.size} bytes, not ${range.total}`);
  }
  if (range.start !== f.offset) throw new ChunkRangeError(f.offset);
  if (range.end < range.start || range.end >= range.total) {
    throw new ChunkRangeError(f.offset, `Bytes ${range.start}-${range.end} are not in ${f.file.relpath}`);
  }
}

/**
 * Writes `body` at `offset` of `part`, all or nothing (review focus 1): a body longer than its
 * range is too large; one that errors (the request was aborted) or ends short leaves the part cut
 * back to `offset` and rejects, so the browser sends the same chunk again. `arriving` is called,
 * synchronously, each time bytes come in, so a chunk that takes minutes over a slow uplink keeps its
 * upload's patience (R264).
 */
async function writeChunk(part: string, offset: number, range: ChunkRange, body: Readable, arriving: () => void): Promise<void> {
  const expected = range.end - range.start + 1;
  let arrived = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      arrived += chunk.length;
      arriving();
      callback(arrived > expected ? new TooLargeError(`The chunk is longer than its range (${expected} bytes)`) : null, chunk);
    },
  });
  try {
    await mkdir(path.dirname(part), { recursive: true });
    await pipeline(body, limit, createWriteStream(part, offset === 0 ? { flags: 'w' } : { flags: 'r+', start: offset }));
    if (arrived < expected) throw new ChunkRangeError(offset, `The chunk ended after ${arrived} of ${expected} bytes`);
  } catch (e) {
    // A failed cut leaves bytes past `offset`: the next chunk overwrites them, or the hash refuses the file.
    await truncate(part, offset).catch(() => undefined);
    throw e;
  }
}

/**
 * Checks a complete `.part` against the manifest and puts it in place with the manifest's mtime:
 * `mismatch` when its bytes hash to something else, else the path it landed at, or why it could
 * not be put there (a name too long for the filesystem, a full disk), never thrown.
 */
async function land(part: string, dest: string, file: ManifestFile): Promise<'mismatch' | { path: string } | { error: string }> {
  try {
    if ((await hashFile(part)).xxh128 !== file.xxh128) return 'mismatch';
    await mkdir(path.dirname(dest), { recursive: true });
    const seconds = file.mtime / 1000;
    await utimes(part, seconds, seconds);
    await renameRetry(part, dest);
    return { path: dest };
  } catch (e) {
    return { error: messageOf(e) };
  }
}

/** One upload: its files' progress, the receive's output, its chunk listeners and its patience. */
export class Upload {
  readonly volumeId: string;
  readonly manifest: UploadManifest;
  readonly send: readonly number[];
  jobId = 0;
  private readonly deps: RegistryDeps;
  private readonly files: ReadonlyMap<number, Incoming>;
  private readonly listeners = new Set<ChunkListener>();
  private readonly outbox: Outbox<Received>;
  private readonly patience: Patience;
  private stage: Stage = 'pending';
  private unsettled: number;
  /** `finish()` came before the receive: it gives up on every file as soon as it starts. */
  private finishing = false;
  private stopListening: (() => void) | undefined;

  constructor(deps: RegistryDeps, volumeId: string, manifest: UploadManifest, send: readonly number[]) {
    this.deps = deps;
    this.volumeId = volumeId;
    this.manifest = manifest;
    this.send = send;
    const sending = new Set(send);
    const wanted = manifest.files.filter((f) => sending.has(f.n)).toSorted((a, b) => a.n - b.n);
    this.files = new Map(wanted.map((file) => [file.n, { file, offset: 0, busy: false, mismatches: 0 }]));
    this.unsettled = this.files.size;
    this.outbox = new Outbox(() => this.end());
    this.patience = new Patience(deps.now ?? Date.now, () => deps.resumeWindowMs(), {
      quiet: (givesUpAt) => deps.updateView(this.jobId, { waiting: { reason: 'browser', gives_up_at: new Date(givesUpAt).toISOString() } }),
      resumed: () => deps.updateView(this.jobId, { waiting: undefined }),
      giveUp: () => this.giveUp(),
    });
  }

  entry(): UploadEntry {
    return { volumeId: this.volumeId, manifest: this.manifest, send: this.send, jobId: this.jobId };
  }

  /** Each wanted file's bytes so far; `done` once it is in and checked, `error` once it failed. */
  offsets(): UploadOffsets['files'] {
    return [...this.files.values()].map((f) => {
      const offset = { n: f.file.n, offset: f.offset, done: f.outcome !== undefined && f.offset === f.file.size };
      return f.outcome !== undefined && 'error' in f.outcome ? { ...offset, error: f.outcome.error } : offset;
    });
  }

  receive(signal: AbortSignal): AsyncIterable<Received> {
    if (this.stage !== 'pending') throw new ConflictError('The upload is already receiving');
    this.stage = 'receiving';
    const abort = (): void => this.end();
    signal.addEventListener('abort', abort, { once: true });
    this.stopListening = () => signal.removeEventListener('abort', abort);
    this.patience.start();
    if (signal.aborted) this.end();
    else if (this.finishing) this.giveUpRest();
    else this.landEmptyFiles();
    if (this.unsettled === 0) this.end();
    return this.outbox;
  }

  listen(listener: ChunkListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async append(n: number, range: ChunkRange, body: Readable): Promise<ChunkAnswer> {
    const f = this.claim(n, range);
    try {
      await writeChunk(this.partOf(n), f.offset, range, body, () => this.patience.touch());
      this.assertReceiving();
      f.offset = range.end + 1;
      this.patience.touch();
      for (const listener of this.listeners) listener(range.end - range.start + 1, f.file.relpath);
      return f.offset < f.file.size ? { offset: f.offset, done: false } : await this.verify(f);
    } finally {
      f.busy = false;
    }
  }

  /** The browser is done (or the waiting row's button): every file not here is not received. */
  finish(): void {
    this.finishing = true;
    if (this.stage === 'receiving') this.giveUpRest();
  }

  /** The job ended: nothing more is received or reported. */
  release(): void {
    this.end();
    this.stage = 'dropped';
    this.listeners.clear();
  }

  private get workDir(): string {
    return this.deps.workDirOf(this.jobId);
  }

  private partOf(n: number): string {
    return path.join(this.workDir, `${n}.part`);
  }

  /** The file's place, by its number (R255): two picked files with one relpath never meet here. */
  private destOf(file: ManifestFile): string {
    return path.join(this.workDir, String(file.n), ...file.relpath.split('/'));
  }

  private assertReceiving(): void {
    if (this.stage === 'dropped') throw new NotFoundError(`The upload of job ${this.jobId} has ended`);
    if (this.stage !== 'receiving') throw new NotReceivingError();
  }

  /** The file a chunk is for, now marked busy, once the chunk may be appended to it. */
  private claim(n: number, range: ChunkRange): Incoming {
    this.assertReceiving();
    const f = this.files.get(n);
    if (f === undefined) throw new NotFoundError(`File ${n} is not sent in this upload`);
    if (f.outcome !== undefined && 'error' in f.outcome && f.offset < f.file.size) {
      throw new ConflictError(`${f.file.relpath} failed: ${f.outcome.error}`);
    }
    if (f.busy) throw new ConflictError(`A chunk of ${f.file.relpath} is already arriving`);
    checkRange(f, range);
    f.busy = true;
    return f;
  }

  /** The last byte is in: the file lands if it hashes to the manifest; a mismatch is sent again once. */
  private async verify(f: Incoming): Promise<ChunkAnswer> {
    const part = this.partOf(f.file.n);
    const landed = await land(part, this.destOf(f.file), f.file);
    this.assertReceiving();
    if (landed === 'mismatch') return this.mismatch(f, part);
    if ('error' in landed) this.deps.log(`Upload of job ${this.jobId}: ${f.file.relpath} not put in place: ${landed.error}`);
    this.settle(f, { n: f.file.n, relpath: f.file.relpath, ...landed });
    return { offset: f.offset, done: true };
  }

  /** The bytes are not the manifest's (review focus 2): the part goes and the file starts over, or fails at the second time. */
  private async mismatch(f: Incoming, part: string): Promise<ChunkAnswer> {
    f.offset = 0;
    f.mismatches += 1;
    // The next chunk at 0 rewrites the part anyway.
    await rm(part, { force: true }).catch((e: unknown) => this.deps.log(`Could not remove ${part}: ${messageOf(e)}`));
    const again = f.mismatches < MISMATCHES_ALLOWED;
    this.deps.log(`Upload of job ${this.jobId}: ${f.file.relpath} does not match its checksum; ${again ? 'sent again' : 'failed'}`);
    if (!again) this.settle(f, failed(f.file, CHECKSUM_MISMATCH));
    return { offset: 0, done: false, mismatch: true };
  }

  /** A file with no bytes needs no chunk: it is checked and put in place as the receive starts. */
  private landEmptyFiles(): void {
    for (const f of this.files.values()) {
      if (f.file.size > 0) continue;
      this.landEmpty(f).catch((e: unknown) => this.settle(f, failed(f.file, messageOf(e))));
    }
  }

  private async landEmpty(f: Incoming): Promise<void> {
    f.busy = true;
    try {
      await mkdir(this.workDir, { recursive: true });
      await writeFile(this.partOf(f.file.n), '');
      await this.verify(f);
      // Nothing can be sent again for it: one mismatch is final.
      if (f.outcome === undefined) this.settle(f, failed(f.file, CHECKSUM_MISMATCH));
    } finally {
      f.busy = false;
    }
  }

  private settle(f: Incoming, outcome: Received): void {
    if (f.outcome !== undefined) return;
    f.outcome = outcome;
    this.unsettled -= 1;
    this.outbox.push(outcome);
    if (this.unsettled === 0) this.end();
  }

  private giveUp(): void {
    const minutes = Math.round(this.deps.resumeWindowMs() / 60_000);
    // First: a log that throws (this runs in a timer callback) must not leave the files unsettled.
    this.giveUpRest();
    this.deps.log(`Upload of job ${this.jobId}: no chunk for ${minutes} min; going on without the files not received`);
    try {
      this.deps.jobLog(this.jobId, 'warn', `No chunk for ${minutes} min; going on without the files not received`);
    } catch (e) {
      this.deps.log(`Upload of job ${this.jobId}: could not write the give-up line to the job log: ${messageOf(e)}`);
    }
  }

  private giveUpRest(): void {
    for (const f of this.files.values()) this.settle(f, failed(f.file, NOT_RECEIVED));
    this.end();
  }

  /** No more chunks: the patience stops (clearing `waiting`) and the receive's output ends once read. */
  private end(): void {
    if (this.stage !== 'receiving') return;
    this.stage = 'ended';
    this.patience.stop();
    this.stopListening?.();
    this.outbox.close();
  }
}
