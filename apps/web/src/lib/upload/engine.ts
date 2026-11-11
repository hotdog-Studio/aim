import { MAX_UPLOAD_FILES } from '@aim/core/upload';
import type { ManifestFile, UploadOffsets } from '@aim/core/upload';
import { ApiError } from '../api.ts';
import { browserIdentity, forgetJob, rememberCard, rememberJob, rememberedJob } from './browser.ts';
import type { BrowserIdentity, RememberedJob } from './browser.ts';
import type { PickedFile } from './entries.ts';
import { hashFile } from './hash.ts';
import { idbKeptFolders } from './kept-folders.ts';
import type { KeptFolders } from './kept-folders.ts';
import { deviceLabel } from './label.ts';
import { awaitsRepick } from './state.ts';
import type { EngineState, UploadCard } from './state.ts';
import { QUEUE_POLL_MS, RETRY_MS, Transfer } from './transfer.ts';
import type { TransferHost } from './transfer.ts';
import { SIGNED_OUT, UploadTransport, isTransient, messageOf, receiving, signedOut, waiting } from './transport.ts';
import type { CreatedUpload, ManifestBody } from './transport.ts';
import { filesWord, ignore, sleep, sumOf } from './util.ts';
import { WakeLockHolder } from './wake-lock.ts';

export type { EnginePhase, EngineState, UploadCard } from './state.ts';
export { CHUNK_BYTES, PARALLEL_FILES, QUEUE_POLL_MS, RETRY_MS } from './transfer.ts';

const CAP = 'Pick at most 10,000 files at a time';
const NO_MATCH = 'None of these files are in the paused upload; pick the same photos again.';
/** What letting an ended upload go clears: its job, its message and its counts. */
const LET_GO = { jobId: undefined, message: undefined, filesDone: 0, bytesSent: 0, rateBps: 0 } satisfies Partial<EngineState>;

/** The note for `k` files that could not be read: the engine's own, and the panel's for a drop or a kept folder (R739). */
export const unreadableNote = (k: number): string => `${filesWord(k)} could not be read and will not be sent.`;

/** A job exists and has not ended (done or failed): the job Cancel cancels. */
function hasJob({ phase, jobId }: EngineState): boolean {
  return jobId !== undefined && phase !== 'done' && phase !== 'failed';
}

/** A job exists or is being made: picking and changing the card wait until it ends or is cancelled. */
export function isBusy(state: EngineState): boolean {
  return state.phase === 'starting' || hasJob(state);
}

export interface EngineDeps {
  fetch?: typeof fetch;
  now?: () => number;
  wakeLock?: boolean;
  userAgent?: string;
  storage?: Storage;
  /** The folders this browser keeps (R671); IndexedDB by default, opened only when one is used. */
  keptFolders?: KeptFolders;
}

/** What a pick may say about where its files came from. */
export interface PickOptions {
  /** The kept folder the files were walked from: it is stamped as sent when this upload finishes (R671). */
  from?: string;
}

const totalSize = (files: readonly File[]): number => files.reduce((sum, f) => sum + f.size, 0);

function manifestOf(files: readonly PickedFile[], hashes: ReadonlyArray<string | undefined>): ManifestFile[] {
  return files.flatMap(({ file, relpath }, n) => {
    const xxh128 = hashes[n];
    if (xxh128 === undefined) return [];
    return [{ n, relpath, size: file.size, mtime: Math.max(0, Math.trunc(file.lastModified)), xxh128 }];
  });
}

/** The remembered files found again among `files` by hash and size (R250). */
function matchFiles(wanted: RememberedJob['files'], files: readonly File[], hashes: ReadonlyArray<string | undefined>): Map<number, File> {
  const byContent = new Map<string, File>();
  files.forEach((file, i) => {
    if (hashes[i] !== undefined) byContent.set(`${hashes[i]}:${file.size}`, file);
  });
  const matched = new Map<number, File>();
  for (const [n, xxh128, size] of wanted) {
    const file = byContent.get(`${xxh128}:${size}`);
    if (file !== undefined) matched.set(n, file);
  }
  return matched;
}

function idleState(card: UploadCard, exporters: string[] | undefined, message?: string): EngineState {
  return {
    phase: 'idle',
    picked: 0,
    hashed: 0,
    bytesPicked: 0,
    check: undefined,
    jobId: undefined,
    filesDone: 0,
    bytesSent: 0,
    bytesToSend: 0,
    rateBps: 0,
    message,
    reconnecting: false,
    checkRefused: false,
    card,
    exporters,
  };
}

/** A remembered job that still waits for this browser, as the page finds it after a reload (R250). */
function pausedAfterReload(job: RememberedJob, offsets: UploadOffsets | undefined): Partial<EngineState> {
  const bytes = sumOf(job.files.map(([, , size]) => size));
  return {
    phase: 'paused',
    jobId: job.jobId,
    check: { send: job.files.map(([n]) => n), skipped: [], ignored: [], bytes_to_send: bytes },
    bytesToSend: bytes,
    filesDone: offsets?.files.filter((f) => f.done).length ?? 0,
    bytesSent: sumOf(offsets?.files.map((f) => f.offset) ?? []),
  };
}

/**
 * The browser side of an upload, one per app shell: picks, hashes and checks files, creates the job,
 * sends the wanted files in chunks and finishes it, keeping `state` for the panel and the status
 * line. Its methods never reject: a failure is a phase and a `message`. It talks to AIM through an
 * UploadTransport, hands each job's sending to a Transfer of the run that started it, and keeps the
 * screen awake through a WakeLockHolder.
 */
export class UploadEngine {
  private current: EngineState;
  private readonly listeners = new Set<(s: EngineState) => void>();
  private readonly transport: UploadTransport;
  private readonly now: () => number;
  private readonly storage: Storage | undefined;
  private readonly kept: KeptFolders;
  private readonly wakeLock: WakeLockHolder;
  private who: BrowserIdentity;
  /** The kept folder the picked files came from, until its upload finishes or the pick is let go. */
  private from: string | undefined;
  private picked: readonly File[] = [];
  private manifest: ManifestFile[] = [];
  private unreadable = 0;
  /** Bumped by every new pick, re-check, start and Cancel: a step of an older run stops. */
  private run = 0;
  /** The running job's sending; a newer run aborts it. */
  private sending: Transfer | undefined;
  private restoring: Promise<void> | undefined;
  /** Bumped by dispose(): a watch of an older generation stops (R269). */
  private watch = 0;
  private watching = false;

  constructor(deps: EngineDeps = {}) {
    this.transport = new UploadTransport(deps.fetch ?? ((input, init) => globalThis.fetch(input, init)));
    this.now = deps.now ?? Date.now;
    this.storage = deps.storage;
    this.kept = deps.keptFolders ?? idbKeptFolders();
    this.wakeLock = new WakeLockHolder(deps.wakeLock ?? false);
    this.who = browserIdentity(this.storage);
    const userAgent = deps.userAgent ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent);
    const card = { id: this.who.cardId ?? this.who.id, name: deviceLabel(userAgent), isNew: this.who.cardId === undefined };
    this.current = idleState(card, undefined);
  }

  /**
   * Looks up the job a reloaded page remembers (R250): still queued or receiving → phase paused with
   * the resume prompt; ended or gone → forgotten. While the prompt waits for a re-pick, the job is
   * watched (R269). The provider calls it once mounted, in the browser only; a second call answers the
   * same lookup and watches again if a teardown stopped the watch.
   */
  restore(): Promise<void> {
    this.wakeLock.resume(); // a dispose before it (a double-run effect) stopped the listener
    const watch = this.watch;
    this.restoring ??= this.lookUpRemembered();
    return this.restoring.then(() => {
      if (watch === this.watch) this.watchWhileAwaitingRepick();
    });
  }

  /**
   * The engine's owner is going away: the watch of R269 stops and the wake lock holder stops
   * listening for the page showing. An upload under way is left alone.
   */
  dispose(): void {
    this.watch += 1;
    this.wakeLock.dispose();
  }

  get state(): EngineState {
    return this.current;
  }

  /** The folders this browser keeps; the panel lists, keeps and forgets through the same instance that stamps them. */
  get keptFolders(): KeptFolders {
    return this.kept;
  }

  /** This browser's id and remembered card ("Upload as" lists that card first). */
  get identity(): BrowserIdentity {
    return this.who;
  }

  readonly subscribe = (listener: (s: EngineState) => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Keeps the File objects, builds the manifest (each file's relpath as the picker gave it: below the
   * picked or dropped folder, else the name; mtime = lastModified), hashes them one at a time (phase
   * hashing, `hashed` counts), then checks (POST /api/uploads/check) → phase checked. More than MAX_UPLOAD_FILES: phase idle with message 'Pick at
   * most 10,000 files at a time'. A file that cannot be read is left out and counted in `message`.
   * `from` names the kept folder the files were walked from: when this upload finishes it is stamped
   * as sent (R671); a pick without one touches nothing, and a new pick or Cancel lets the old one go.
   */
  async pick(picked: readonly PickedFile[], options: PickOptions = {}): Promise<void> {
    if (this.busy()) return;
    if (picked.length > MAX_UPLOAD_FILES) {
      this.reset(CAP);
      return;
    }
    this.reset();
    if (picked.length === 0) return;
    this.from = options.from;
    const run = this.run;
    const files = picked.map((p) => p.file);
    this.picked = files;
    this.patch({ phase: 'hashing', picked: files.length, bytesPicked: totalSize(files) });
    const hashes = await this.hashEach(run, files, () => true);
    if (hashes === undefined) return;
    this.manifest = manifestOf(picked, hashes);
    this.unreadable = files.length - this.manifest.length;
    await this.check(run);
  }

  /** Re-checks the picked files for this card. */
  setCard(card: UploadCard): Promise<void> {
    return this.rechoose({ card });
  }

  /** Re-checks the picked files for these exporters (undefined: the card's rules decide). */
  setExporters(ids: string[] | undefined): Promise<void> {
    return this.rechoose({ exporters: ids });
  }

  /** The panel's "Try again" after a refused check: the same files are checked again; nothing otherwise (R296). */
  retryCheck(): Promise<void> {
    const { phase, checkRefused } = this.current;
    return phase === 'idle' && checkRefused ? this.recheck() : Promise.resolve();
  }

  /**
   * A new card or exporter choice, then a re-check. Refused while a job runs. An upload that has ended
   * (done or failed) is let go first, its counts with it, so a re-check never yields a checked state
   * that still points at a job (whose Cancel would cancel an import under way) and a Start never shows
   * the last upload's count while queued. One that a reloaded page resumed has no manifest to check
   * again: the panel goes back to idle.
   */
  private rechoose(change: Partial<EngineState>): Promise<void> {
    if (this.busy()) return Promise.resolve();
    const { phase, jobId } = this.current;
    const ended = (phase === 'done' || phase === 'failed') && jobId !== undefined;
    this.patch(ended ? { ...change, ...LET_GO } : change);
    if (ended && this.manifest.length === 0) {
      this.reset();
      return Promise.resolve();
    }
    return this.recheck();
  }

  /**
   * POST /api/uploads → jobId; phase queued until GET /api/uploads/{job} says receiving (polled every
   * QUEUE_POLL_MS), then sends `check.send` files PARALLEL_FILES at a time, each in CHUNK_BYTES chunks
   * (`Content-Range` from the file's current offset), then POST finish → phase finishing → done. Takes
   * the screen wake lock while the job runs when `wakeLock`. A refused create returns to checked with
   * the server's message.
   */
  async start(): Promise<void> {
    const { phase, check, card } = this.current;
    if (phase !== 'checked' || check === undefined || check.send.length === 0) return;
    const run = this.restart();
    this.patch({ phase: 'starting', message: undefined });
    let created: CreatedUpload;
    try {
      created = await this.transport.create(this.manifestBody());
    } catch (err) {
      if (run === this.run) this.patch({ phase: 'checked', message: messageOf(err) });
      return;
    }
    if (run !== this.run) {
      await this.cancelJob(created.job_id); // Cancel was pressed while the job was being made
      return;
    }
    const send = new Set(created.send);
    const wanted = this.manifest.filter((f) => send.has(f.n));
    rememberJob({ jobId: created.job_id, files: wanted.map((f): [number, string, number] => [f.n, f.xxh128, f.size]) }, this.storage);
    rememberCard(card.id, this.storage);
    this.who = { ...this.who, cardId: card.id };
    this.patch({ check: { ...check, send: created.send } });
    const sizes = new Map(wanted.map((f) => [f.n, f.size]));
    const files = new Map(wanted.map((f) => [f.n, this.picked[f.n]!]));
    await this.send(run, created.job_id, sizes, files);
  }

  /**
   * A reloaded page: the same photos picked again; files whose hash the job's offsets list as done are
   * skipped, the rest resume from their offsets, and finish is posted once all it can send has gone.
   */
  async resume(jobId: number, picked: readonly PickedFile[]): Promise<void> {
    if (this.current.phase !== 'paused' || this.current.jobId !== jobId) return;
    const files = picked.map((p) => p.file);
    const remembered = rememberedJob(this.storage);
    const wanted = remembered?.jobId === jobId ? remembered.files : [];
    const run = this.restart();
    const sizes = new Set(wanted.map(([, , size]) => size));
    this.picked = files;
    this.patch({ phase: 'hashing', picked: files.length, hashed: 0, bytesPicked: totalSize(files), message: undefined });
    const hashes = await this.hashEach(run, files, (file) => sizes.has(file.size));
    if (hashes === undefined) return;
    const matched = matchFiles(wanted, files, hashes);
    if (matched.size === 0) {
      this.patch({ phase: 'paused', picked: 0, hashed: 0, bytesPicked: 0, message: NO_MATCH });
      this.watchWhileAwaitingRepick();
      return;
    }
    await this.send(run, jobId, new Map(wanted.map(([n, , size]) => [n, size])), matched);
  }

  /** POST /api/jobs/{job}/cancel when a job exists; phase idle, the picked files dropped. */
  async cancel(): Promise<void> {
    const jobId = hasJob(this.current) ? this.current.jobId : undefined;
    this.reset();
    forgetJob(this.storage);
    if (jobId !== undefined) await this.cancelJob(jobId);
  }

  /**
   * "Import what arrived" (D13), at any time a job exists: the sending stops (the chunk in flight is aborted, its
   * file left out), POST finish makes the job go on with the files that are whole, and the upload ends done. Unlike
   * Cancel the job is kept, not discarded. A lost answer or a 5xx is tried once more after RETRY_MS[0]; a second
   * one leaves the upload paused with the server's message, the job remembered, for another press. A 401 or 403
   * pauses signed out. Any other refusal (a 404 or 409) means the job left receiving by itself: done. The kept
   * folder an upload came from is not stamped as sent: the rest of it was not.
   */
  async importArrived(): Promise<void> {
    const { jobId } = this.current;
    if (jobId === undefined || !hasJob(this.current)) return;
    const run = this.restart();
    this.patch({ phase: 'finishing', message: undefined, rateBps: 0 });
    let refusal = await this.postFinish(jobId);
    if (refusal !== undefined && isTransient(refusal) && run === this.run) {
      await sleep(RETRY_MS[0]!);
      if (run === this.run) refusal = await this.postFinish(jobId);
    }
    if (run !== this.run) return; // Cancel or a new pick came first
    if (signedOut(refusal)) {
      this.patch({ phase: 'paused', message: SIGNED_OUT });
      return;
    }
    if (refusal !== undefined && isTransient(refusal)) {
      this.patch({ phase: 'paused', message: messageOf(refusal) });
      return;
    }
    this.from = undefined;
    forgetJob(this.storage);
    this.patch({ phase: 'done', message: undefined });
  }

  /** The finish call's refusal, or undefined once it is answered. */
  private async postFinish(jobId: number): Promise<unknown> {
    try {
      await this.transport.finish(jobId);
      return undefined;
    } catch (err) {
      return err;
    }
  }

  private busy(): boolean {
    return isBusy(this.current);
  }

  private patch(change: Partial<EngineState>): void {
    // Only reconnect() sets the flag: any other change of phase leaves the reconnect (R294).
    const reconnecting = change.reconnecting ?? (change.phase === undefined && this.current.reconnecting);
    this.current = { ...this.current, ...change, reconnecting };
    if (change.phase === 'done') this.touchKept();
    this.syncWakeLock();
    for (const listener of this.listeners) listener(this.current);
  }

  /** The upload that came from a kept folder has finished: the folder is stamped as sent, once; a failing store is no news. */
  private touchKept(): void {
    const { from } = this;
    this.from = undefined;
    if (from !== undefined) void this.kept.touch(from).catch(ignore);
  }

  /** A new run: whatever the last one was doing stops. */
  private restart(): number {
    this.run += 1;
    this.sending?.abort();
    this.sending = undefined;
    return this.run;
  }

  private reset(message?: string): void {
    this.restart();
    this.from = undefined;
    this.picked = [];
    this.manifest = [];
    this.unreadable = 0;
    this.patch(idleState(this.current.card, this.current.exporters, message));
  }

  private async cancelJob(jobId: number): Promise<void> {
    await this.transport.cancel(jobId).catch(ignore);
  }

  private manifestBody(): ManifestBody {
    const { card, exporters } = this.current;
    return { card: { id: card.id, name: card.name }, ...(exporters === undefined ? {} : { exporters }), files: this.manifest };
  }

  /**
   * The hash of each file `include` accepts (undefined for the others and for one that cannot be read),
   * one at a time, counting `hashed` up; undefined when a newer run took over.
   */
  private async hashEach(
    run: number,
    files: readonly File[],
    include: (file: File) => boolean,
    hashes: Array<string | undefined> = [],
  ): Promise<Array<string | undefined> | undefined> {
    if (run !== this.run) return undefined;
    if (hashes.length === files.length) return hashes;
    const file = files[hashes.length]!;
    hashes.push(include(file) ? await hashFile(file).catch(ignore) : undefined);
    if (run !== this.run) return undefined;
    this.patch({ hashed: hashes.length });
    return this.hashEach(run, files, include, hashes);
  }

  private async check(run: number): Promise<void> {
    const note = this.unreadable > 0 ? unreadableNote(this.unreadable) : undefined;
    if (this.manifest.length === 0) {
      this.patch({ phase: 'idle', message: note });
      return;
    }
    try {
      const check = await this.transport.check(this.manifestBody());
      if (run === this.run) this.patch({ phase: 'checked', check, bytesToSend: check.bytes_to_send, message: note });
    } catch (err) {
      if (run === this.run) this.patch({ phase: 'idle', message: messageOf(err), checkRefused: true });
    }
  }

  private async recheck(): Promise<void> {
    if (this.manifest.length === 0) return;
    const run = this.restart();
    this.patch({ phase: 'hashing', hashed: this.current.picked, check: undefined, message: undefined, checkRefused: false });
    await this.check(run);
  }

  private async lookUpRemembered(): Promise<void> {
    const job = rememberedJob(this.storage);
    if (job === undefined) return;
    const run = this.run;
    let offsets: UploadOffsets | undefined;
    try {
      offsets = await this.transport.offsets(job.jobId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        forgetJob(this.storage);
        return;
      }
      // No answer for now: the job may still wait; resuming asks again.
    }
    if (run !== this.run) return; // a pick or Cancel came first
    if (offsets !== undefined && !waiting(offsets) && !receiving(offsets)) {
      forgetJob(this.storage);
      return;
    }
    this.patch(pausedAfterReload(job, offsets));
  }

  /**
   * R269: while a restored job waits for its photos to be picked again, ask every QUEUE_POLL_MS whether
   * it still receives. "Go on without the rest" from any browser, the worker's own patience, the end of
   * the job or a 404 all end the wait here: the job is forgotten and the engine goes back to idle, so no
   * stale prompt (or a Cancel that would cancel the files that did arrive) stays on screen. One watch at
   * a time; it stops on resume (hashing), Cancel (idle) and dispose().
   */
  private watchWhileAwaitingRepick(): void {
    const { jobId } = this.current;
    if (this.watching || !awaitsRepick(this.current) || jobId === undefined) return;
    void this.watchRemembered(this.watch, jobId);
  }

  private async watchRemembered(watch: number, jobId: number): Promise<void> {
    this.watching = true;
    try {
      await this.pollRemembered(watch, jobId);
    } finally {
      this.watching = false;
    }
  }

  private async pollRemembered(watch: number, jobId: number): Promise<void> {
    await sleep(QUEUE_POLL_MS);
    if (!this.stillAwaiting(watch, jobId)) return;
    const seen = await this.lookAtRemembered(jobId);
    if (!this.stillAwaiting(watch, jobId)) return;
    if (seen === 'gone') {
      forgetJob(this.storage);
      this.reset();
      return;
    }
    if (seen === 'signed out') {
      this.patch({ message: SIGNED_OUT }); // still paused, the job kept for a page that signs in again
      return;
    }
    await this.pollRemembered(watch, jobId);
  }

  private stillAwaiting(watch: number, jobId: number): boolean {
    return watch === this.watch && awaitsRepick(this.current) && this.current.jobId === jobId;
  }

  /**
   * The waiting job as the server sees it: gone (ended, past receiving, or a 404), or still waiting
   * for chunks; a 401 or 403 means this page is signed out. Any other failure is no news.
   */
  private async lookAtRemembered(jobId: number): Promise<'waits' | 'gone' | 'signed out'> {
    try {
      const offsets = await this.transport.offsets(jobId);
      return waiting(offsets) || receiving(offsets) ? 'waits' : 'gone';
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return 'gone';
      if (signedOut(err)) return 'signed out';
      return 'waits';
    }
  }

  /** Hands the job's sending to a Transfer of `run`: a newer run (a pick, a re-check, a start, Cancel) stops it. */
  private send(run: number, jobId: number, sizes: ReadonlyMap<number, number>, files: ReadonlyMap<number, File>): Promise<void> {
    const host: TransferHost = {
      transport: this.transport,
      storage: this.storage,
      now: this.now,
      state: () => this.current,
      patch: (change) => this.patch(change),
      current: () => run === this.run,
    };
    this.sending = new Transfer(host, jobId, sizes, files);
    return this.sending.run();
  }

  /** R237: the screen stays awake while the job runs (queued, receiving, reconnecting, finishing). */
  private syncWakeLock(): void {
    const { phase, reconnecting } = this.current;
    this.wakeLock.hold(reconnecting || phase === 'queued' || phase === 'receiving' || phase === 'finishing');
  }
}
