import type { Readable } from 'node:stream';
import { safeRelpath } from '@aim/core/upload';
import type { UploadManifest, UploadOffsets } from '@aim/core/upload';
import { ConflictError, NotFoundError } from '../errors.ts';
import type { ChunkAnswer, ChunkListener, ChunkRange, Received, RegistryDeps, UploadEntry } from './types.ts';
import { Upload } from './upload.ts';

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

  /**
   * NotFoundError when unknown (the job ended, or the worker restarted), and when the job has no live
   * view any more though the upload is still held (a queued job cancelled before its drop, R293).
   */
  offsets(jobId: number): UploadOffsets {
    const upload = this.require(jobId);
    const view = this.deps.jobView(jobId);
    if (view === undefined) throw gone(jobId);
    return { job_id: jobId, status: view.status, phase: view.phase, files: upload.offsets() };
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
