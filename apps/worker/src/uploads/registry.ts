import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, truncate, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { JobView } from '@aim/core/events';
import { MAX_CHUNK_BYTES, safeRelpath } from '@aim/core/upload';
import type { ManifestFile, UploadManifest, UploadOffsets } from '@aim/core/upload';
import { ChunkRangeError, ConflictError, NotFoundError, TooLargeError, messageOf } from '../errors.ts';
import { hashFile } from '../hash.ts';

/** How long a receiving upload goes without a chunk before its row says "Waiting for the browser" (R248c). */
export const WAITING_AFTER_MS = 60_000;
/** Why a wanted file the browser never sent fails: `failed` / `not_received` in the job. */
export const NOT_RECEIVED = 'not received';
/** Why a file whose bytes twice did not hash to the manifest fails (review focus 2). */
export const CHECKSUM_MISMATCH = 'checksum mismatch';
/** What a chunk for an upload that is not taking chunks (still queued, or past its receive) answers: 409. */
export const NOT_RECEIVING = 'Upload is not receiving';
/** A file is sent once more after a mismatch; the second mismatch fails it. */
const MISMATCHES_ALLOWED = 2;

/** From `Content-Range: bytes start-end/total` (end inclusive). */
export interface ChunkRange {
  start: number;
  end: number;
  total: number;
}

export interface RegistryDeps {
  /** The job's work dir, where its files are received: `<workDir>/<n>.part`, then `<workDir>/<n>/<relpath>`. */
  workDirOf(jobId: number): string;
  /** `upload_resume_window_s` in ms, read at each check. */
  resumeWindowMs(): number;
  now?(): number;
  updateView(jobId: number, patch: Partial<JobView>): void;
  /** The job's live view, for the status and phase `offsets` reports; without one, what the registry itself knows. */
  jobView?(jobId: number): Pick<JobView, 'status' | 'phase'> | undefined;
  log(line: string): void;
}

/** An upload: its card's volume, the manifest, the files to send and its job (0 until `bind`). */
export interface UploadEntry {
  readonly volumeId: string;
  readonly manifest: UploadManifest;
  readonly send: readonly number[];
  readonly jobId: number;
}

/** A wanted file as it landed in the work dir, or why it never will. */
export type Received = { n: number; relpath: string; path: string } | { n: number; relpath: string; error: string };

/** What a chunk's `PUT` answers. */
export interface ChunkAnswer {
  offset: number;
  done: boolean;
  mismatch?: boolean;
}

type ChunkListener = (bytes: number, relpath: string) => void;

/** `pending` until the job's receive starts; `ended` once every file is settled, or on finish, give-up or cancel. */
type Stage = 'pending' | 'receiving' | 'ended' | 'dropped';

/** What the registry itself knows of the job, for `offsets` when no live view is at hand. */
const OWN_VIEW: Record<Stage, Pick<JobView, 'status' | 'phase'>> = {
  pending: { status: 'queued', phase: 'mounting' },
  receiving: { status: 'running', phase: 'receiving' },
  ended: { status: 'running', phase: 'reading_dates' },
  dropped: { status: 'running', phase: 'finishing' },
};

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

/**
 * The receive's output, read once: `push` hands a result to a waiting `next()` or keeps it, and
 * `close` ends the iteration once what was kept has been read. A reader that stops early
 * (`return`) calls `onReturn`. No loop awaits here: each `next()` is answered when a result comes.
 */
class Outbox<T> implements AsyncIterable<T>, AsyncIterator<T, undefined> {
  private readonly items: T[] = [];
  private readonly takers: Array<(result: IteratorResult<T, undefined>) => void> = [];
  private readonly onReturn: () => void;
  private closed = false;

  constructor(onReturn: () => void) {
    this.onReturn = onReturn;
  }

  push(item: T): void {
    if (this.closed) return;
    const taker = this.takers.shift();
    if (taker === undefined) this.items.push(item);
    else taker({ value: item, done: false });
  }

  close(): void {
    this.closed = true;
    for (const taker of this.takers.splice(0)) taker({ value: undefined, done: true });
  }

  next(): Promise<IteratorResult<T, undefined>> {
    if (this.items.length > 0) return Promise.resolve({ value: this.items.shift() as T, done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => {
      this.takers.push(resolve);
    });
  }

  return(): Promise<IteratorResult<T, undefined>> {
    this.items.length = 0;
    this.close();
    this.onReturn();
    return Promise.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): this {
    return this;
  }
}

/** What a receiving upload's patience reports. */
interface PatienceEvents {
  /** No chunk for `WAITING_AFTER_MS`: the job gives up at `givesUpAt` (epoch ms) unless one comes. */
  quiet(givesUpAt: number): void;
  /** A chunk came after `quiet`, or the patience stopped. */
  resumed(): void;
  /** No chunk for the whole resume window. */
  giveUp(): void;
}

/**
 * A receiving upload's patience (R242, R248): `WAITING_AFTER_MS` without a chunk calls `quiet` with
 * the time it gives up at; the resume window without one calls `giveUp`. Bytes arriving (`touch`, as
 * they come in, not only once a chunk completes: R264) start both counts again, calling `resumed` if
 * it had gone quiet. The window is read at each check, so a changed setting applies at once; a timer
 * that fires early (a chunk came meanwhile) re-arms.
 */
class Patience {
  private readonly clock: () => number;
  private readonly windowMs: () => number;
  private readonly on: PatienceEvents;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastChunkAt = 0;
  private quiet = false;

  constructor(clock: () => number, windowMs: () => number, on: PatienceEvents) {
    this.clock = clock;
    this.windowMs = windowMs;
    this.on = on;
  }

  start(): void {
    this.lastChunkAt = this.clock();
    this.arm(Math.min(WAITING_AFTER_MS, this.windowMs()));
  }

  touch(): void {
    this.lastChunkAt = this.clock();
    // Not quiet: the pending timer is the waiting check, which re-arms from this chunk when it fires.
    if (!this.quiet) return;
    this.wake();
    // Quiet: the pending timer is for the window's end, and the next quiet spell must show after
    // WAITING_AFTER_MS again, not when the window runs out (R248c).
    clearTimeout(this.timer);
    this.arm(Math.min(WAITING_AFTER_MS, this.windowMs()));
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.wake();
  }

  private wake(): void {
    if (!this.quiet) return;
    this.quiet = false;
    this.on.resumed();
  }

  private arm(ms: number): void {
    this.timer = setTimeout(() => this.check(), Math.max(0, ms));
    this.timer.unref();
  }

  private check(): void {
    const idle = this.clock() - this.lastChunkAt;
    const windowMs = this.windowMs();
    if (idle >= windowMs) {
      this.timer = undefined;
      this.on.giveUp();
      return;
    }
    if (idle >= WAITING_AFTER_MS && !this.quiet) {
      this.quiet = true;
      this.on.quiet(this.lastChunkAt + windowMs);
    }
    this.arm((this.quiet ? windowMs : Math.min(WAITING_AFTER_MS, windowMs)) - idle);
  }
}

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
    await rename(part, dest);
    return { path: dest };
  } catch (e) {
    return { error: messageOf(e) };
  }
}

/** One upload: its files' progress, the receive's output, its chunk listeners and its patience. */
class Upload {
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

  view(): Pick<JobView, 'status' | 'phase'> {
    return this.deps.jobView?.(this.jobId) ?? OWN_VIEW[this.stage];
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
    if (this.stage !== 'receiving') throw new ConflictError(NOT_RECEIVING);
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
    this.deps.log(`Upload of job ${this.jobId}: no chunk for ${minutes} min; going on without the files not received`);
    this.giveUpRest();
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

/**
 * The uploads in progress, in memory only: a worker restart forgets them, so a later chunk finds
 * nothing (404) and the job was failed `interrupted` at start-up (review focus 4).
 */
export class UploadRegistry {
  private readonly deps: RegistryDeps;
  private readonly byVolume = new Map<string, Upload>();
  private readonly byJob = new Map<number, Upload>();

  constructor(deps: RegistryDeps) {
    this.deps = deps;
  }

  /** Before the job exists: the volume the source lists. ConflictError when the volume already has an entry. */
  register(volumeId: string, manifest: UploadManifest, send: readonly number[]): void {
    if (this.byVolume.has(volumeId)) throw new ConflictError('An upload from this device is already running');
    // The manifest schema refuses these already; the registry writes under the work dir, so it checks again.
    if (manifest.files.some((f) => safeRelpath(f.relpath) === undefined)) throw new Error('Unsafe path in the upload manifest');
    this.byVolume.set(volumeId, new Upload(this.deps, volumeId, manifest, send));
  }

  /** Undoes a `register` whose job could not be queued; an upload bound to a job is left to `drop`. */
  unregister(volumeId: string): void {
    if (this.byVolume.get(volumeId)?.jobId === 0) this.byVolume.delete(volumeId);
  }

  /** Binds the queued job to the entry; `entries()` is what the source polls. */
  bind(volumeId: string, jobId: number): void {
    const upload = this.byVolume.get(volumeId);
    if (upload === undefined) throw new NotFoundError(`No upload for ${volumeId}`);
    if (upload.jobId !== 0) throw new ConflictError(`The upload for ${volumeId} already has job ${upload.jobId}`);
    upload.jobId = jobId;
    this.byJob.set(jobId, upload);
  }

  entries(): UploadEntry[] {
    return [...this.byVolume.values()].map((u) => u.entry());
  }

  entryOf(jobId: number): UploadEntry | undefined {
    return this.byJob.get(jobId)?.entry();
  }

  /** NotFoundError when unknown (the job ended, or the worker restarted). */
  offsets(jobId: number): UploadOffsets {
    const upload = this.require(jobId);
    const { status, phase } = upload.view();
    return { job_id: jobId, status, phase, files: upload.offsets() };
  }

  /**
   * Called by the session's materializeMany: from now on chunks are accepted, the patience timer
   * runs, and the iterable yields each wanted file as it lands (or its error). Ends when every
   * wanted file is done, failed or not received, or on `signal`.
   */
  receive(jobId: number, signal: AbortSignal): AsyncIterable<Received> {
    return this.require(jobId).receive(signal);
  }

  onChunk(jobId: number, listener: ChunkListener): () => void {
    return this.require(jobId).listen(listener);
  }

  /**
   * Appends one chunk. 409 ConflictError 'Upload is not receiving' before receive() or after the
   * receive ended; ChunkRangeError when `range.start !== offset` or `range.total !== size`;
   * TooLargeError past MAX_CHUNK_BYTES; a second chunk for the same `n` while one is in flight →
   * ConflictError. On the last byte the file is checked against the manifest: it lands, or a
   * mismatch answers `{ offset: 0, done: false, mismatch: true }`. A chunk's bytes reset the patience
   * timer and clear `waiting` as they arrive (R264), and again when the chunk is accepted.
   */
  appendChunk(jobId: number, n: number, range: ChunkRange, body: Readable): Promise<ChunkAnswer> {
    const upload = this.byJob.get(jobId);
    return upload === undefined ? Promise.reject(gone(jobId)) : upload.append(n, range, body);
  }

  /** The browser is done, or the waiting row's button: every file not done becomes `not received`; receive() ends. */
  finish(jobId: number): void {
    this.require(jobId).finish();
  }

  /** The job ended (any status): releases the entry; later chunks answer 404. */
  drop(jobId: number): void {
    const upload = this.byJob.get(jobId);
    if (upload === undefined) return;
    upload.release();
    this.byJob.delete(jobId);
    if (this.byVolume.get(upload.volumeId) === upload) this.byVolume.delete(upload.volumeId);
  }

  private require(jobId: number): Upload {
    const upload = this.byJob.get(jobId);
    if (upload === undefined) throw gone(jobId);
    return upload;
  }
}

const gone = (jobId: number): NotFoundError => new NotFoundError(`No upload for job ${jobId}`);
