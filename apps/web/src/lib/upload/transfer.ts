import type { JobStatus } from '@aim/core/events';
import type { UploadOffsets } from '@aim/core/upload';
import { ApiError } from '../api.ts';
import { forgetJob } from './browser.ts';
import type { EngineState } from './state.ts';
import { SIGNED_OUT, chunkTimeoutMs, conflictOf, isQueued, isTransient, messageOf, refusedOffset, signedOut, waiting } from './transport.ts';
import type { Chunk, ChunkAnswer, UploadTransport } from './transport.ts';
import { filesWord, sleep, sumOf } from './util.ts';

/** One `PUT` carries at most this much of a file (the server accepts up to 16 MiB). */
export const CHUNK_BYTES = 8 * 1024 * 1024;
/** Files sent at the same time. */
export const PARALLEL_FILES = 2;
/** How often a queued job is asked whether it receives yet. */
export const QUEUE_POLL_MS = 2000;
/** The waits before asking for the offsets again after a lost answer or a 5xx: the k-th retry waits RETRY_MS[k], the last one from then on. */
export const RETRY_MS: readonly number[] = [1000, 2000, 4000, 8000, 16000, 30000];

/** The rate is the bytes sent over about this long. */
const RATE_WINDOW_MS = 5000;
/** R260's bound: a file whose chunks meet this many 409s in a row is skipped. */
const MAX_CONFLICTS = 5;

/** The message as the transfer starts waiting to ask for the offsets again (`reconnecting`). */
const RECONNECTING = 'Reconnecting…';
const RESTARTED = 'The import service restarted; start the upload again.';
/** A job that ended on the server while this page waited for it to receive. */
const ENDED: Partial<Record<JobStatus, string>> = {
  cancelled: 'The upload was cancelled.',
  failed: 'The upload failed; start it again.',
};

const skippedNote = (k: number): string => `${filesWord(k)} could not be sent; the import goes on without ${k === 1 ? 'it' : 'them'}.`;

/**
 * POST finish, once more after RETRY_MS[0] when its answer is lost or a 5xx (R266). The call's refusal (undefined
 * once answered) as `{ refusal }`, or undefined when `live()` went false meanwhile: the caller stops. The one copy
 * for a transfer's own end and the engine's "Import what arrived", which differ only in what a refusal leads to.
 */
export async function finishWithRetry(
  transport: UploadTransport,
  jobId: number,
  live: () => boolean,
): Promise<{ refusal: unknown } | undefined> {
  let refusal = await refusalOf(transport.finish(jobId));
  if (refusal !== undefined && isTransient(refusal) && live()) {
    await sleep(RETRY_MS[0]!);
    if (!live()) return undefined;
    refusal = await refusalOf(transport.finish(jobId));
  }
  return live() ? { refusal } : undefined;
}

/** The chunk got no answer in time (the transport's own abort, not the transfer's Cancel). */
const isTimeout = (err: unknown): boolean => err instanceof DOMException && err.name === 'TimeoutError';

/** Whether the chunk's bytes can still be read (a `File` removed or locked after the pick cannot). */
async function readable(bytes: Blob): Promise<boolean> {
  try {
    await bytes.arrayBuffer();
    return true;
  } catch {
    return false;
  }
}

/** The refusal of a call, or undefined once it is answered. */
async function refusalOf(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
    return undefined;
  } catch (err) {
    return err;
  }
}

/** What a transfer needs of the engine that started it. */
export interface TransferHost {
  readonly transport: UploadTransport;
  readonly storage: Storage | undefined;
  now(): number;
  /** The engine's state as it is now. */
  state(): EngineState;
  /** Changes the engine's state: the panel and the status line follow it. */
  patch(change: Partial<EngineState>): void;
  /** False once the engine has started a newer run (a pick, a re-check, a start, Cancel): every step stops. */
  current(): boolean;
}

/**
 * One job's sending, from the job made (or a reloaded page's re-pick matched) to its end: waits for
 * the job to receive, sends the wanted files PARALLEL_FILES at a time, each in CHUNK_BYTES chunks
 * from its offset, resyncs after a lost answer or a refusal, and finishes; every step shows in the
 * engine's state. `abort()`, a newer run of the engine or an end of its own stops every step.
 */
export class Transfer {
  private readonly host: TransferHost;
  private readonly jobId: number;
  /** n → the picked file to send (a resumed upload has only the files picked again). */
  private readonly files: ReadonlyMap<number, File>;
  /** n → size, for every file the job wants. */
  private readonly sizes: ReadonlyMap<number, number>;
  private readonly offsets = new Map<number, number>();
  private readonly done = new Set<number>();
  /** Files given up on: a second checksum mismatch, a 416 repeating its offset (R259), a failed row or 409s in a row (R260). */
  private readonly skipped = new Set<number>();
  private readonly resent = new Set<number>();
  private readonly refused = new Set<number>();
  /** n → the 409s (not `queued`) its chunks have met in a row. */
  private readonly conflicts = new Map<number, number>();
  private readonly controller = new AbortController();
  /** n → the lost answers and 5xx its chunks have met since one was last accepted: its next resync waits RETRY_MS[count] (the last one from then on). Another file's chunk landing does not start it over. */
  private readonly failures = new Map<number, number>();
  /** n → the time (the host's clock) until which a 409 for it may be the worker still holding a chunk the browser gave up on (R907). */
  private readonly abandoned = new Map<number, number>();
  private queue: number[] = [];
  /** Σ offsets. */
  private sent = 0;
  private samples: Array<[at: number, sent: number]> = [];
  /** The one resync the workers share while it runs; true once the job receives again. */
  private resyncing: Promise<boolean> | undefined;
  private halted = false;

  constructor(host: TransferHost, jobId: number, sizes: ReadonlyMap<number, number>, files: ReadonlyMap<number, File>) {
    this.host = host;
    this.jobId = jobId;
    this.sizes = sizes;
    this.files = files;
  }

  /** Waits for the job to receive, sends every file it can (PARALLEL_FILES workers on one queue), then finishes. */
  async run(): Promise<void> {
    this.host.patch({ phase: 'queued', jobId: this.jobId, bytesToSend: sumOf(this.sizes.values()), message: undefined });
    const offsets = await this.receivingOffsets(0);
    if (offsets === undefined || !this.live()) return; // R266: a 401 or Cancel may land after the answer
    this.receive(offsets);
    this.queue = [...this.files.keys()].filter((n) => !this.done.has(n) && !this.skipped.has(n));
    await Promise.all(Array.from({ length: PARALLEL_FILES }, () => this.work()));
    if (this.live()) await this.finish();
  }

  /** The engine has moved on: every step stops, and the chunk in flight is aborted. */
  abort(): void {
    this.halted = true;
    this.controller.abort();
  }

  private live(): boolean {
    return this.host.current() && !this.halted;
  }

  /**
   * The job's offsets once it is past waiting: receiving, or a later phase, where the rows say what
   * arrived (R263). While it waits (queued, mounting, scanning) it is asked again every QUEUE_POLL_MS;
   * after a lost answer or a 5xx, after RETRY_MS[attempt]. Undefined when the upload stopped (signed
   * out, failed, ended, cancelled); the state says why.
   */
  private async receivingOffsets(attempt: number): Promise<UploadOffsets | undefined> {
    let offsets: UploadOffsets;
    try {
      offsets = await this.host.transport.offsets(this.jobId);
    } catch (err) {
      if (!this.live()) return undefined;
      if (isTransient(err)) return this.reconnect(attempt);
      this.stop(err);
      return undefined;
    }
    if (!this.live()) return undefined;
    if (waiting(offsets)) return this.requeued();
    if (offsets.status === 'running') return offsets;
    this.ended(offsets.status);
    return undefined;
  }

  /** R263: the job waits to receive: phase queued, nothing sent, and the offsets asked again after QUEUE_POLL_MS. */
  private async requeued(): Promise<UploadOffsets | undefined> {
    this.host.patch({ phase: 'queued', message: undefined });
    await sleep(QUEUE_POLL_MS);
    return this.live() ? this.receivingOffsets(0) : undefined;
  }

  /** Phase paused with 'Reconnecting…', then the offsets again after RETRY_MS[attempt]. */
  private async reconnect(attempt: number): Promise<UploadOffsets | undefined> {
    this.host.patch({ phase: 'paused', message: RECONNECTING, reconnecting: true });
    await sleep(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!);
    return this.live() ? this.receivingOffsets(attempt + 1) : undefined;
  }

  /**
   * Takes the server's offsets → phase receiving. A row with an error is a file the worker gave up on
   * (skipped, R260); an empty file counts as sent at once (the worker needs no chunk for it).
   */
  private receive(offsets: UploadOffsets): void {
    for (const f of offsets.files) this.setOffset(f.n, f.offset, f.done);
    this.applyRows(offsets);
    for (const [n, size] of this.sizes) {
      if (size === 0) this.done.add(n);
    }
    this.samples = [[this.host.now(), this.sent]];
    const message = this.skipped.size > 0 ? skippedNote(this.skipped.size) : undefined;
    this.host.patch({ phase: 'receiving', message, filesDone: this.done.size, bytesSent: this.sent, rateBps: 0 });
  }

  /** The worker gave up on these rows' files (an error, not done): none of them is sent again (R260). */
  private applyRows(offsets: UploadOffsets): void {
    for (const f of offsets.files) {
      if (f.error !== undefined && !f.done) this.skipped.add(f.n);
    }
  }

  private setOffset(n: number, offset: number, done = false): void {
    this.sent += offset - (this.offsets.get(n) ?? 0);
    this.offsets.set(n, offset);
    if (done) this.done.add(n);
  }

  /** One of the PARALLEL_FILES workers: the next file from the shared queue until it is empty (recursive, not a loop of awaits). */
  private async work(): Promise<void> {
    const n = this.queue.shift();
    if (n === undefined || !this.live()) return;
    await this.sendFile(n);
    return this.work();
  }

  /** File n's next chunk from its current offset, after any resync in progress. */
  private async sendFile(n: number): Promise<void> {
    if (this.resyncing !== undefined && !(await this.resyncing)) return;
    if (!this.live() || this.done.has(n) || this.skipped.has(n)) return;
    const file = this.files.get(n)!;
    const start = this.offsets.get(n) ?? 0;
    if (start >= file.size) {
      await this.settleFile(n); // every byte is there but the file is not done: the worker is hashing it
      return;
    }
    const end = Math.min(start + CHUNK_BYTES, file.size);
    const chunk: Chunk = { bytes: file.slice(start, end), range: `bytes ${start}-${end - 1}/${file.size}` };
    if (end >= file.size) chunk.whole = file.size; // answered only once the worker has hashed the whole file (R906)
    let answer: ChunkAnswer;
    try {
      answer = await this.host.transport.chunk(this.jobId, n, chunk, this.controller.signal);
    } catch (err) {
      await this.chunkRefused(n, start, err, chunk);
      return;
    }
    await this.chunkAccepted(n, answer);
  }

  /** Done; or a mismatch, resent once and then skipped; else on from the answered offset. */
  private async chunkAccepted(n: number, answer: ChunkAnswer): Promise<void> {
    if (!this.live()) return;
    this.refused.delete(n);
    this.conflicts.delete(n);
    this.failures.delete(n);
    this.abandoned.delete(n);
    if (answer.mismatch === true && this.resent.has(n)) {
      this.skip(n);
      return;
    }
    if (answer.mismatch === true) this.resent.add(n);
    this.setOffset(n, answer.offset, answer.done);
    this.progress();
    await this.sendFile(n);
  }

  /**
   * A 416 resyncs to its offset at once; a lost answer or a 5xx waits and asks for the offsets first;
   * a 409 `queued` polls until the job receives again; any other 409 asks for the file's row (R260);
   * a 401 or 403 pauses signed out; a 404 or anything else fails. A chunk that got no answer at all for a file whose
   * bytes can no longer be read (removed, locked or changed after the pick) is no lost connection: the file is skipped.
   */
  private async chunkRefused(n: number, start: number, err: unknown, chunk: Chunk): Promise<void> {
    if (!this.live()) return;
    // R907: the worker may still hold the request the browser abandoned; its 409s are waited out for twice the chunk's window.
    if (isTimeout(err)) this.abandoned.set(n, this.host.now() + 2 * chunkTimeoutMs(chunk.bytes.size, chunk.whole));
    const offset = refusedOffset(err);
    const conflict = conflictOf(err);
    if (offset !== undefined) await this.resyncFile(n, start, offset);
    else if (isTransient(err)) await this.afterLoss(n, err, chunk.bytes);
    else if (isQueued(err)) await this.afterResync(n, () => this.receivingOffsets(0));
    else if (conflict !== undefined) await this.conflicted(n, conflict);
    else this.stop(err);
  }

  /** R260: a 409 is never the end by itself; the file's row decides. Five in a row for one file and it is skipped. */
  private async conflicted(n: number, conflict: ApiError): Promise<void> {
    // Inside the window the worker may still hold the abandoned chunk: wait and look at the offsets, without counting (R907).
    const held = this.host.now() < (this.abandoned.get(n) ?? 0);
    const count = (this.conflicts.get(n) ?? 0) + (held ? 0 : 1);
    this.conflicts.set(n, count);
    if (count >= MAX_CONFLICTS) {
      this.skip(n);
      return;
    }
    await this.settleFile(n, conflict);
  }

  /**
   * R260: file n's row, asked after RETRY_MS[0]. Done → finished; the job waiting to receive → poll
   * (R263); the job ended → the upload is over (with the 409's message when one prompted this).
   * Receiving or later, the row decides: failed or missing → skipped; every byte there but not done →
   * the worker is hashing it, ask again; else resend from its offset. Every other failed row is
   * skipped as well, so after "Go on without the rest" (or the window's end) no other file costs a
   * chunk, a 409 and a look of its own.
   */
  private async settleFile(n: number, conflict?: ApiError): Promise<void> {
    await sleep(RETRY_MS[0]!);
    if (!this.live()) return;
    let offsets: UploadOffsets;
    try {
      offsets = await this.host.transport.offsets(this.jobId);
    } catch (err) {
      if (!this.live()) return;
      if (isTransient(err)) await this.afterTransient(n);
      else this.stop(err);
      return;
    }
    if (!this.live()) return;
    this.skipRows(offsets);
    const row = offsets.files.find((f) => f.n === n);
    if (row?.done === true) {
      this.setOffset(n, row.offset, true);
      this.progress();
    } else if (waiting(offsets)) {
      await this.afterResync(n, () => this.requeued());
    } else if (offsets.status !== 'running') {
      this.over(offsets.status, conflict);
    } else if (row === undefined || row.error !== undefined) {
      this.skip(n);
    } else if (row.offset >= (this.sizes.get(n) ?? 0)) {
      await this.settleFile(n, conflict);
    } else {
      this.setOffset(n, row.offset);
      await this.sendFile(n);
    }
  }

  /** The rows' failed files are skipped (`applyRows`); the message counts any newly skipped at once. */
  private skipRows(offsets: UploadOffsets): void {
    const before = this.skipped.size;
    this.applyRows(offsets);
    if (this.skipped.size > before) this.host.patch({ message: skippedNote(this.skipped.size) });
  }

  /** The job ended while file n was unfinished: failed with the 409's message when one prompted the look. */
  private over(status: JobStatus, conflict: ApiError | undefined): void {
    if (conflict === undefined) this.ended(status);
    else this.fail(conflict.message);
  }

  /** R259: a 416 that repeats the offset just sent from means the file itself is wrong; one resend, then it is skipped. */
  private async resyncFile(n: number, start: number, offset: number): Promise<void> {
    if (offset === start && this.refused.has(n)) {
      this.skip(n);
      return;
    }
    if (offset === start) this.refused.add(n);
    this.setOffset(n, offset);
    await this.sendFile(n);
  }

  /** Joins the resync the first failing worker started (or starts it), then sends file n on from the fresh offsets. */
  private async afterResync(n: number, begin: () => Promise<UploadOffsets | undefined>): Promise<void> {
    this.resyncing ??= this.resync(begin);
    await this.sendFile(n);
  }

  /**
   * A lost answer or a 5xx: the shared reconnect, waiting longer after each failure in a row (RETRY_MS,
   * then its last value for good). A failure that joins a reconnect already waiting does not count again.
   */
  private async afterTransient(n: number): Promise<void> {
    await this.afterResync(n, () => {
      const attempt = this.failures.get(n) ?? 0;
      this.failures.set(n, attempt + 1);
      return this.reconnect(attempt);
    });
  }

  private async resync(begin: () => Promise<UploadOffsets | undefined>): Promise<boolean> {
    const offsets = await begin();
    this.resyncing = undefined;
    if (offsets === undefined || !this.live()) return false; // R266: a 401 or Cancel may land after the answer
    this.receive(offsets);
    return true;
  }

  /** A lost answer: the file's bytes that can no longer be read are given up on like a failed row; any other loss is waited out. */
  private async afterLoss(n: number, err: unknown, bytes: Blob): Promise<void> {
    if (!(err instanceof ApiError) && !(await readable(bytes))) this.skip(n);
    else await this.afterTransient(n);
  }

  private skip(n: number): void {
    this.skipped.add(n);
    this.host.patch({ message: skippedNote(this.skipped.size) });
  }

  private progress(): void {
    const at = this.host.now();
    this.samples.push([at, this.sent]);
    while (this.samples.length > 2 && at - this.samples[0]![0] > RATE_WINDOW_MS) this.samples.shift();
    const [since, sentThen] = this.samples[0]!;
    const rateBps = at > since ? Math.max(0, ((this.sent - sentThen) * 1000) / (at - since)) : this.host.state().rateBps;
    this.host.patch({ filesDone: this.done.size, bytesSent: this.sent, rateBps });
  }

  /**
   * Tells the worker the browser has sent all it can; the rest of the files become not received. A
   * lost answer or a 5xx is tried once more after RETRY_MS[0] (R266), so the worker does not wait out its
   * patience. A 404 or 409: the job left receiving by itself, every file having arrived. A second
   * failure: the worker goes on by itself once its patience runs out, with what arrived. A 401 or 403 pauses.
   */
  private async finish(): Promise<void> {
    this.host.patch({ phase: 'finishing' });
    const sent = await finishWithRetry(this.host.transport, this.jobId, () => this.live());
    if (sent === undefined) return;
    if (signedOut(sent.refusal)) {
      this.halt();
      return;
    }
    this.halted = true;
    forgetJob(this.host.storage);
    this.host.patch({ phase: 'done', rateBps: 0 });
  }

  /** Signed out: phase paused, nothing more is sent; the job stays remembered for a page that signs in again. */
  private halt(): void {
    this.abort();
    this.host.patch({ phase: 'paused', message: SIGNED_OUT, rateBps: 0 });
  }

  private fail(message: string): void {
    this.abort();
    forgetJob(this.host.storage);
    this.host.patch({ phase: 'failed', message, rateBps: 0 });
  }

  /**
   * A refusal nothing will mend: a 401 or 403 (a CSRF token of an older session) pauses signed out with
   * the job remembered, a 404 means the job is gone, else the server's message.
   */
  private stop(err: unknown): void {
    if (signedOut(err)) this.halt();
    else this.fail(err instanceof ApiError && err.status === 404 ? RESTARTED : messageOf(err));
  }

  /** The job ended on the server while this page waited for it to receive. */
  private ended(status: JobStatus): void {
    const message = ENDED[status];
    if (message !== undefined) {
      this.fail(message);
      return;
    }
    this.halted = true;
    forgetJob(this.host.storage);
    this.host.patch({ phase: 'done', rateBps: 0 });
  }
}
