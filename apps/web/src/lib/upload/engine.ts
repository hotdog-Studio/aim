import type { JobStatus } from '@aim/core/events';
import { MAX_UPLOAD_FILES } from '@aim/core/upload';
import type { ManifestFile, UploadCheck, UploadOffsets } from '@aim/core/upload';
import { ApiError, csrfToken, errorMessages } from '../api.ts';
import type { FieldError } from '../api.ts';
import { browserIdentity, forgetJob, rememberCard, rememberJob, rememberedJob } from './browser.ts';
import type { BrowserIdentity, RememberedJob } from './browser.ts';
import { hashFile } from './hash.ts';
import { deviceLabel } from './label.ts';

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

const CAP = 'Pick at most 10,000 files at a time';
/** The message as the engine starts waiting to ask for the offsets again (`reconnecting`). */
const RECONNECTING = 'Reconnecting…';
const SIGNED_OUT = 'Signed out. Log in again to continue.';
const RESTARTED = 'The import service restarted; start the upload again.';
const NO_MATCH = 'None of these files are in the paused upload; pick the same photos again.';
/** What letting an ended upload go clears: its job, its message and its counts. */
const LET_GO = { jobId: undefined, message: undefined, filesDone: 0, bytesSent: 0, rateBps: 0 } satisfies Partial<EngineState>;
/** A job that ended on the server while this page waited for it to receive. */
const ENDED: Partial<Record<JobStatus, string>> = {
  cancelled: 'The upload was cancelled.',
  failed: 'The upload failed; start it again.',
};

const filesWord = (k: number): string => (k === 1 ? '1 file' : `${k} files`);
const unreadableNote = (k: number): string => `${filesWord(k)} could not be read and will not be sent.`;
const skippedNote = (k: number): string => `${filesWord(k)} could not be sent; the import goes on without ${k === 1 ? 'it' : 'them'}.`;

export type EnginePhase = 'idle' | 'hashing' | 'checked' | 'starting' | 'queued' | 'receiving' | 'paused' | 'finishing' | 'done' | 'failed';

/** The card the upload goes to: `id` is a browser id (the volume `upload-<id>`), `name` its label for a new card. */
export interface UploadCard {
  id: string;
  name: string;
  isNew: boolean;
}

export interface EngineState {
  phase: EnginePhase;
  picked: number;
  hashed: number;
  bytesPicked: number;
  check?: UploadCheck;
  jobId?: number;
  /** Files of `check.send` that have arrived whole (an empty one counts at once). */
  filesDone: number;
  bytesSent: number;
  bytesToSend: number;
  rateBps: number;
  message?: string;
  /**
   * Waiting to ask for the offsets again after a lost answer or a 5xx (phase paused): the wake lock
   * is held and the message line is a status, not an alert, whatever `message` says meanwhile (R294).
   */
  reconnecting: boolean;
  /** The server refused the check of the picked files (idle, `message` says why): a retry may pass (R296). */
  checkRefused: boolean;
  card: UploadCard;
  exporters?: string[];
}

/** A job exists or is being made: picking and changing the card wait until it ends or is cancelled. */
export function isBusy({ phase, jobId }: EngineState): boolean {
  return phase === 'starting' || (jobId !== undefined && phase !== 'done' && phase !== 'failed');
}

export interface EngineDeps {
  fetch?: typeof fetch;
  now?: () => number;
  wakeLock?: boolean;
  userAgent?: string;
  storage?: Storage;
}

interface ChunkAnswer {
  offset: number;
  done: boolean;
  mismatch?: boolean;
}

/** The running job's sending state; `halted` (or a newer `run`) stops every step that holds it. */
interface Sending {
  readonly jobId: number;
  readonly run: number;
  /** n → the picked file to send (a resumed upload has only the files picked again). */
  readonly files: ReadonlyMap<number, File>;
  /** n → size, for every file the job wants. */
  readonly sizes: ReadonlyMap<number, number>;
  readonly offsets: Map<number, number>;
  readonly done: Set<number>;
  /** Files given up on: a second checksum mismatch, a 416 repeating its offset (R259), a failed row or 409s in a row (R260). */
  readonly skipped: Set<number>;
  readonly resent: Set<number>;
  readonly refused: Set<number>;
  /** n → the 409s (not `queued`) its chunks have met in a row. */
  readonly conflicts: Map<number, number>;
  readonly controller: AbortController;
  /** Lost answers and 5xx since the last accepted chunk: the next resync waits RETRY_MS[failures] (the last one from then on). */
  failures: number;
  queue: number[];
  /** Σ offsets. */
  sent: number;
  samples: Array<[at: number, sent: number]>;
  /** The one resync the workers share while it runs; true once the job receives again. */
  resync?: Promise<boolean>;
  halted: boolean;
}

interface Request {
  method: 'GET' | 'POST' | 'PUT';
  json?: unknown;
  chunk?: { bytes: Blob; range: string };
  signal?: AbortSignal;
}

const ignore = (): undefined => undefined;
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const totalSize = (files: readonly File[]): number => files.reduce((sum, f) => sum + f.size, 0);
const sumOf = (values: Iterable<number>): number => [...values].reduce((sum, v) => sum + v, 0);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A folder pick's path below the folder, else the file's name. */
const relpathOf = (file: File): string => file.webkitRelativePath || file.name;

const receiving = (o: UploadOffsets): boolean => o.status === 'running' && o.phase === 'receiving';
/** A reloaded page's job waiting for its photos to be picked again (the panel's resume prompt uses the same rule). */
const awaitingRepick = (s: EngineState): boolean => s.phase === 'paused' && s.jobId !== undefined && s.picked === 0;
const waiting = (o: UploadOffsets): boolean =>
  o.status === 'queued' || (o.status === 'running' && (o.phase === 'mounting' || o.phase === 'scanning'));

/** A lost answer or a 5xx: worth asking for the offsets again. */
const isTransient = (err: unknown): boolean => !(err instanceof ApiError) || err.status >= 500;
const isQueued = (err: unknown): boolean => err instanceof ApiError && err.status === 409 && err.details?.queued === true;
/** A 409 without `queued`: a chunk still arriving or being hashed, a file that failed, or a job that stopped receiving (R260). */
const conflictOf = (err: unknown): ApiError | undefined => (err instanceof ApiError && err.status === 409 ? err : undefined);
/** A 416's offset: where the server's copy of the file ends. */
function refusedOffset(err: unknown): number | undefined {
  const offset = err instanceof ApiError && err.status === 416 ? err.details?.offset : undefined;
  return typeof offset === 'number' ? offset : undefined;
}
/** A 401, or a 403 (the CSRF token of an older session, after a login in another tab): this page is signed out. */
const signedOut = (err: unknown): boolean => err instanceof ApiError && (err.status === 401 || err.status === 403);
/** One line for the panel: signed out for a 401 or 403, else the server's message (the first field error) or "Cannot reach AIM". */
const messageOf = (err: unknown): string => (signedOut(err) ? SIGNED_OUT : (errorMessages(err)[0] ?? ''));
/** The worker gave up on these rows' files (an error, not done): none of them is sent again (R260). */
function applyRows(s: Sending, offsets: UploadOffsets): void {
  for (const f of offsets.files) {
    if (f.error !== undefined && !f.done) s.skipped.add(f.n);
  }
}

function requestOf({ method, json, chunk, signal }: Request): RequestInit {
  const headers = new Headers();
  const csrf = csrfToken();
  if (csrf !== undefined) headers.set('X-AIM-CSRF', csrf);
  const init: RequestInit = { method, headers, credentials: 'same-origin' };
  if (signal !== undefined) init.signal = signal;
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json');
    init.body = JSON.stringify(json);
  }
  if (chunk !== undefined) {
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Content-Range', chunk.range);
    init.body = chunk.bytes;
  }
  return init;
}

/** What `apiRaw` answers (a 2xx's JSON, undefined for a 204, else ApiError with `details`), over the engine's own fetch. */
async function answerOf<T>(res: Response): Promise<T> {
  if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;
  const body: unknown = await res.json().catch(ignore);
  const { error, errors, ...details }: Record<string, unknown> = isRecord(body) ? body : {};
  const message = typeof error === 'string' ? error : res.statusText;
  throw new ApiError(res.status, message, errors as FieldError[] | undefined, details);
}

function manifestOf(files: readonly File[], hashes: ReadonlyArray<string | undefined>): ManifestFile[] {
  return files.flatMap((file, n) => {
    const xxh128 = hashes[n];
    if (xxh128 === undefined) return [];
    return [{ n, relpath: relpathOf(file), size: file.size, mtime: Math.max(0, Math.trunc(file.lastModified)), xxh128 }];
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
 * line. Its methods never reject: a failure is a phase and a `message`.
 */
export class UploadEngine {
  private current: EngineState;
  private readonly listeners = new Set<(s: EngineState) => void>();
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly storage: Storage | undefined;
  private readonly holdWakeLock: boolean;
  private who: BrowserIdentity;
  private picked: readonly File[] = [];
  private manifest: ManifestFile[] = [];
  private unreadable = 0;
  /** Bumped by every new pick, re-check, start and Cancel: a step of an older run stops. */
  private run = 0;
  private sending: Sending | undefined;
  private lock: WakeLockSentinel | undefined;
  private lockWanted = false;
  private restoring: Promise<void> | undefined;
  /** Bumped by dispose(): a watch of an older generation stops (R269). */
  private watch = 0;
  private watching = false;

  constructor(deps: EngineDeps = {}) {
    this.fetcher = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = deps.now ?? Date.now;
    this.storage = deps.storage;
    this.holdWakeLock = deps.wakeLock ?? false;
    this.who = browserIdentity(this.storage);
    const userAgent = deps.userAgent ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent);
    const card = { id: this.who.cardId ?? this.who.id, name: deviceLabel(userAgent), isNew: this.who.cardId === undefined };
    this.current = idleState(card, undefined);
    if (this.holdWakeLock && typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
  }

  /**
   * Looks up the job a reloaded page remembers (R250): still queued or receiving → phase paused with
   * the resume prompt; ended or gone → forgotten. While the prompt waits for a re-pick, the job is
   * watched (R269). The provider calls it once mounted, in the browser only; a second call answers the
   * same lookup and watches again if a teardown stopped the watch.
   */
  restore(): Promise<void> {
    const watch = this.watch;
    this.restoring ??= this.lookUpRemembered();
    return this.restoring.then(() => {
      if (watch === this.watch) this.watchWhileAwaitingRepick();
    });
  }

  /** The engine's owner is going away: the watch of R269 stops. An upload under way is left alone. */
  dispose(): void {
    this.watch += 1;
  }

  get state(): EngineState {
    return this.current;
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
   * Keeps the File objects, builds the manifest (relpath from webkitRelativePath else name; mtime =
   * lastModified), hashes them one at a time (phase hashing, `hashed` counts), then checks (POST
   * /api/uploads/check) → phase checked. More than MAX_UPLOAD_FILES: phase idle with message 'Pick at
   * most 10,000 files at a time'. A file that cannot be read is left out and counted in `message`.
   */
  async pick(files: readonly File[]): Promise<void> {
    if (this.busy()) return;
    if (files.length > MAX_UPLOAD_FILES) {
      this.reset(CAP);
      return;
    }
    this.reset();
    if (files.length === 0) return;
    const run = this.run;
    this.picked = files;
    this.patch({ phase: 'hashing', picked: files.length, bytesPicked: totalSize(files) });
    const hashes = await this.hashEach(run, files, () => true);
    if (hashes === undefined) return;
    this.manifest = manifestOf(files, hashes);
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
    let created: { job_id: number; send: number[] };
    try {
      created = await this.call('/api/uploads', { method: 'POST', json: this.manifestBody() });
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
    await this.transfer(this.sendingOf(run, created.job_id, sizes, files));
  }

  /**
   * A reloaded page: the same photos picked again; files whose hash the job's offsets list as done are
   * skipped, the rest resume from their offsets, and finish is posted once all it can send has gone.
   */
  async resume(jobId: number, files: readonly File[]): Promise<void> {
    if (this.current.phase !== 'paused' || this.current.jobId !== jobId) return;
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
    await this.transfer(this.sendingOf(run, jobId, new Map(wanted.map(([n, , size]) => [n, size])), matched));
  }

  /** POST /api/jobs/{job}/cancel when a job exists; phase idle, the picked files dropped. */
  async cancel(): Promise<void> {
    const jobId = this.hasJob() ? this.current.jobId : undefined;
    this.reset();
    forgetJob(this.storage);
    if (jobId !== undefined) await this.cancelJob(jobId);
  }

  private hasJob(): boolean {
    const { jobId, phase } = this.current;
    return jobId !== undefined && phase !== 'done' && phase !== 'failed';
  }

  private busy(): boolean {
    return isBusy(this.current);
  }

  private patch(change: Partial<EngineState>): void {
    // Only reconnect() sets the flag: any other change of phase leaves the reconnect (R294).
    const reconnecting = change.reconnecting ?? (change.phase === undefined && this.current.reconnecting);
    this.current = { ...this.current, ...change, reconnecting };
    this.syncWakeLock();
    for (const listener of this.listeners) listener(this.current);
  }

  /** A new run: whatever the last one was doing stops. */
  private restart(): number {
    this.run += 1;
    if (this.sending !== undefined) {
      this.sending.halted = true;
      this.sending.controller.abort();
      this.sending = undefined;
    }
    return this.run;
  }

  private reset(message?: string): void {
    this.restart();
    this.picked = [];
    this.manifest = [];
    this.unreadable = 0;
    this.patch(idleState(this.current.card, this.current.exporters, message));
  }

  private async call<T>(path: string, request: Request): Promise<T> {
    return answerOf<T>(await this.fetcher(path, requestOf(request)));
  }

  private async cancelJob(jobId: number): Promise<void> {
    await this.call(`/api/jobs/${jobId}/cancel`, { method: 'POST' }).catch(ignore);
  }

  private manifestBody(): { card: { id: string; name: string }; exporters?: string[]; files: ManifestFile[] } {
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
      const check = await this.call<UploadCheck>('/api/uploads/check', { method: 'POST', json: this.manifestBody() });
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
      offsets = await this.call<UploadOffsets>(`/api/uploads/${job.jobId}`, { method: 'GET' });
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
    if (this.watching || !awaitingRepick(this.current) || jobId === undefined) return;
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
    return watch === this.watch && awaitingRepick(this.current) && this.current.jobId === jobId;
  }

  /**
   * The waiting job as the server sees it: gone (ended, past receiving, or a 404), or still waiting
   * for chunks; a 401 or 403 means this page is signed out. Any other failure is no news.
   */
  private async lookAtRemembered(jobId: number): Promise<'waits' | 'gone' | 'signed out'> {
    try {
      const offsets = await this.call<UploadOffsets>(`/api/uploads/${jobId}`, { method: 'GET' });
      return waiting(offsets) || receiving(offsets) ? 'waits' : 'gone';
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return 'gone';
      if (signedOut(err)) return 'signed out';
      return 'waits';
    }
  }

  private sendingOf(run: number, jobId: number, sizes: ReadonlyMap<number, number>, files: ReadonlyMap<number, File>): Sending {
    return {
      jobId,
      run,
      files,
      sizes,
      offsets: new Map(),
      done: new Set(),
      skipped: new Set(),
      resent: new Set(),
      refused: new Set(),
      conflicts: new Map(),
      controller: new AbortController(),
      failures: 0,
      queue: [],
      sent: 0,
      samples: [],
      halted: false,
    };
  }

  private live(s: Sending): boolean {
    return s.run === this.run && !s.halted;
  }

  /** Waits for the job to receive, sends every file it can (PARALLEL_FILES workers on one queue), then finishes. */
  private async transfer(s: Sending): Promise<void> {
    this.sending = s;
    this.patch({ phase: 'queued', jobId: s.jobId, bytesToSend: sumOf(s.sizes.values()), message: undefined });
    const offsets = await this.receivingOffsets(s, 0);
    if (offsets === undefined || !this.live(s)) return; // R266: a 401 or Cancel may land after the answer
    this.receive(s, offsets);
    s.queue = [...s.files.keys()].filter((n) => !s.done.has(n) && !s.skipped.has(n));
    await Promise.all(Array.from({ length: PARALLEL_FILES }, () => this.work(s)));
    if (this.live(s)) await this.finish(s);
  }

  /**
   * The job's offsets once it is past waiting: receiving, or a later phase, where the rows say what
   * arrived (R263). While it waits (queued, mounting, scanning) it is asked again every QUEUE_POLL_MS;
   * after a lost answer or a 5xx, after RETRY_MS[attempt]. Undefined when the upload stopped (signed
   * out, failed, ended, cancelled); the state says why.
   */
  private async receivingOffsets(s: Sending, attempt: number): Promise<UploadOffsets | undefined> {
    let offsets: UploadOffsets;
    try {
      offsets = await this.call<UploadOffsets>(`/api/uploads/${s.jobId}`, { method: 'GET' });
    } catch (err) {
      if (!this.live(s)) return undefined;
      if (isTransient(err)) return this.reconnect(s, attempt);
      this.stop(s, err);
      return undefined;
    }
    if (!this.live(s)) return undefined;
    if (waiting(offsets)) return this.requeued(s);
    if (offsets.status === 'running') return offsets;
    this.ended(s, offsets.status);
    return undefined;
  }

  /** R263: the job waits to receive: phase queued, nothing sent, and the offsets asked again after QUEUE_POLL_MS. */
  private async requeued(s: Sending): Promise<UploadOffsets | undefined> {
    this.patch({ phase: 'queued', message: undefined });
    await sleep(QUEUE_POLL_MS);
    return this.live(s) ? this.receivingOffsets(s, 0) : undefined;
  }

  /** Phase paused with 'Reconnecting…', then the offsets again after RETRY_MS[attempt]. */
  private async reconnect(s: Sending, attempt: number): Promise<UploadOffsets | undefined> {
    this.patch({ phase: 'paused', message: RECONNECTING, reconnecting: true });
    await sleep(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!);
    return this.live(s) ? this.receivingOffsets(s, attempt + 1) : undefined;
  }

  /**
   * Takes the server's offsets → phase receiving. A row with an error is a file the worker gave up on
   * (skipped, R260); an empty file counts as sent at once (the worker needs no chunk for it).
   */
  private receive(s: Sending, offsets: UploadOffsets): void {
    for (const f of offsets.files) this.setOffset(s, f.n, f.offset, f.done);
    applyRows(s, offsets);
    for (const [n, size] of s.sizes) {
      if (size === 0) s.done.add(n);
    }
    s.samples = [[this.now(), s.sent]];
    const message = s.skipped.size > 0 ? skippedNote(s.skipped.size) : undefined;
    this.patch({ phase: 'receiving', message, filesDone: s.done.size, bytesSent: s.sent, rateBps: 0 });
  }

  private setOffset(s: Sending, n: number, offset: number, done = false): void {
    s.sent += offset - (s.offsets.get(n) ?? 0);
    s.offsets.set(n, offset);
    if (done) s.done.add(n);
  }

  /** One of the PARALLEL_FILES workers: the next file from the shared queue until it is empty (recursive, not a loop of awaits). */
  private async work(s: Sending): Promise<void> {
    const n = s.queue.shift();
    if (n === undefined || !this.live(s)) return;
    await this.sendFile(s, n);
    return this.work(s);
  }

  /** File n's next chunk from its current offset, after any resync in progress. */
  private async sendFile(s: Sending, n: number): Promise<void> {
    if (s.resync !== undefined && !(await s.resync)) return;
    if (!this.live(s) || s.done.has(n) || s.skipped.has(n)) return;
    const file = s.files.get(n)!;
    const start = s.offsets.get(n) ?? 0;
    if (start >= file.size) {
      await this.settleFile(s, n); // every byte is there but the file is not done: the worker is hashing it
      return;
    }
    const end = Math.min(start + CHUNK_BYTES, file.size);
    const chunk = { bytes: file.slice(start, end), range: `bytes ${start}-${end - 1}/${file.size}` };
    let answer: ChunkAnswer;
    try {
      answer = await this.call<ChunkAnswer>(`/api/uploads/${s.jobId}/files/${n}`, { method: 'PUT', chunk, signal: s.controller.signal });
    } catch (err) {
      await this.chunkRefused(s, n, start, err);
      return;
    }
    await this.chunkAccepted(s, n, answer);
  }

  /** Done; or a mismatch, resent once and then skipped; else on from the answered offset. */
  private async chunkAccepted(s: Sending, n: number, answer: ChunkAnswer): Promise<void> {
    if (!this.live(s)) return;
    s.refused.delete(n);
    s.conflicts.delete(n);
    s.failures = 0;
    if (answer.mismatch === true && s.resent.has(n)) {
      this.skip(s, n);
      return;
    }
    if (answer.mismatch === true) s.resent.add(n);
    this.setOffset(s, n, answer.offset, answer.done);
    this.progress(s);
    await this.sendFile(s, n);
  }

  /**
   * A 416 resyncs to its offset at once; a lost answer or a 5xx waits and asks for the offsets first;
   * a 409 `queued` polls until the job receives again; any other 409 asks for the file's row (R260);
   * a 401 or 403 pauses signed out; a 404 or anything else fails.
   */
  private async chunkRefused(s: Sending, n: number, start: number, err: unknown): Promise<void> {
    if (!this.live(s)) return;
    const offset = refusedOffset(err);
    const conflict = conflictOf(err);
    if (offset !== undefined) await this.resyncFile(s, n, start, offset);
    else if (isTransient(err)) await this.afterTransient(s, n);
    else if (isQueued(err)) await this.afterResync(s, n, () => this.receivingOffsets(s, 0));
    else if (conflict !== undefined) await this.conflicted(s, n, conflict);
    else this.stop(s, err);
  }

  /** R260: a 409 is never the end by itself; the file's row decides. Five in a row for one file and it is skipped. */
  private async conflicted(s: Sending, n: number, conflict: ApiError): Promise<void> {
    const count = (s.conflicts.get(n) ?? 0) + 1;
    s.conflicts.set(n, count);
    if (count >= MAX_CONFLICTS) {
      this.skip(s, n);
      return;
    }
    await this.settleFile(s, n, conflict);
  }

  /**
   * R260: file n's row, asked after RETRY_MS[0]. Done → finished; the job waiting to receive → poll
   * (R263); the job ended → the upload is over (with the 409's message when one prompted this).
   * Receiving or later, the row decides: failed or missing → skipped; every byte there but not done →
   * the worker is hashing it, ask again; else resend from its offset. Every other failed row is
   * skipped as well, so after "Go on without the rest" (or the window's end) no other file costs a
   * chunk, a 409 and a look of its own.
   */
  private async settleFile(s: Sending, n: number, conflict?: ApiError): Promise<void> {
    await sleep(RETRY_MS[0]!);
    if (!this.live(s)) return;
    let offsets: UploadOffsets;
    try {
      offsets = await this.call<UploadOffsets>(`/api/uploads/${s.jobId}`, { method: 'GET' });
    } catch (err) {
      if (!this.live(s)) return;
      if (isTransient(err)) await this.afterTransient(s, n);
      else this.stop(s, err);
      return;
    }
    if (!this.live(s)) return;
    this.skipRows(s, offsets);
    const row = offsets.files.find((f) => f.n === n);
    if (row?.done === true) {
      this.setOffset(s, n, row.offset, true);
      this.progress(s);
    } else if (waiting(offsets)) {
      await this.afterResync(s, n, () => this.requeued(s));
    } else if (offsets.status !== 'running') {
      this.over(s, offsets.status, conflict);
    } else if (row === undefined || row.error !== undefined) {
      this.skip(s, n);
    } else if (row.offset >= (s.sizes.get(n) ?? 0)) {
      await this.settleFile(s, n, conflict);
    } else {
      this.setOffset(s, n, row.offset);
      await this.sendFile(s, n);
    }
  }

  /** The rows' failed files are skipped (`applyRows`); the message counts any newly skipped at once. */
  private skipRows(s: Sending, offsets: UploadOffsets): void {
    const before = s.skipped.size;
    applyRows(s, offsets);
    if (s.skipped.size > before) this.patch({ message: skippedNote(s.skipped.size) });
  }

  /** The job ended while file n was unfinished: failed with the 409's message when one prompted the look. */
  private over(s: Sending, status: JobStatus, conflict: ApiError | undefined): void {
    if (conflict === undefined) this.ended(s, status);
    else this.fail(s, conflict.message);
  }

  /** R259: a 416 that repeats the offset just sent from means the file itself is wrong; one resend, then it is skipped. */
  private async resyncFile(s: Sending, n: number, start: number, offset: number): Promise<void> {
    if (offset === start && s.refused.has(n)) {
      this.skip(s, n);
      return;
    }
    if (offset === start) s.refused.add(n);
    this.setOffset(s, n, offset);
    await this.sendFile(s, n);
  }

  /** Joins the resync the first failing worker started (or starts it), then sends file n on from the fresh offsets. */
  private async afterResync(s: Sending, n: number, begin: () => Promise<UploadOffsets | undefined>): Promise<void> {
    s.resync ??= this.resync(s, begin);
    await this.sendFile(s, n);
  }

  /**
   * A lost answer or a 5xx: the shared reconnect, waiting longer after each failure in a row (RETRY_MS,
   * then its last value for good). A failure that joins a reconnect already waiting does not count again.
   */
  private async afterTransient(s: Sending, n: number): Promise<void> {
    await this.afterResync(s, n, () => {
      const attempt = s.failures;
      s.failures += 1;
      return this.reconnect(s, attempt);
    });
  }

  private async resync(s: Sending, begin: () => Promise<UploadOffsets | undefined>): Promise<boolean> {
    const offsets = await begin();
    s.resync = undefined;
    if (offsets === undefined || !this.live(s)) return false; // R266: a 401 or Cancel may land after the answer
    this.receive(s, offsets);
    return true;
  }

  private skip(s: Sending, n: number): void {
    s.skipped.add(n);
    this.patch({ message: skippedNote(s.skipped.size) });
  }

  private progress(s: Sending): void {
    const at = this.now();
    s.samples.push([at, s.sent]);
    while (s.samples.length > 2 && at - s.samples[0]![0] > RATE_WINDOW_MS) s.samples.shift();
    const [since, sentThen] = s.samples[0]!;
    const rateBps = at > since ? Math.max(0, ((s.sent - sentThen) * 1000) / (at - since)) : this.current.rateBps;
    this.patch({ filesDone: s.done.size, bytesSent: s.sent, rateBps });
  }

  /**
   * Tells the worker the browser has sent all it can; the rest of the files become not received. A
   * lost answer or a 5xx is tried once more after RETRY_MS[0] (R266), so the worker does not wait out its
   * patience. A 404 or 409: the job left receiving by itself, every file having arrived. A second
   * failure: the worker goes on by itself once its patience runs out, with what arrived. A 401 or 403 pauses.
   */
  private async finish(s: Sending): Promise<void> {
    this.patch({ phase: 'finishing' });
    let refusal = await this.postFinish(s);
    if (refusal !== undefined && isTransient(refusal) && this.live(s)) {
      await sleep(RETRY_MS[0]!);
      if (!this.live(s)) return;
      refusal = await this.postFinish(s);
    }
    if (!this.live(s)) return;
    if (signedOut(refusal)) {
      this.halt(s);
      return;
    }
    s.halted = true;
    forgetJob(this.storage);
    this.patch({ phase: 'done', rateBps: 0 });
  }

  /** The finish call's refusal, or undefined once it is answered. */
  private async postFinish(s: Sending): Promise<unknown> {
    try {
      await this.call(`/api/uploads/${s.jobId}/finish`, { method: 'POST' });
      return undefined;
    } catch (err) {
      return err;
    }
  }

  /** Signed out: phase paused, nothing more is sent; the job stays remembered for a page that signs in again. */
  private halt(s: Sending): void {
    s.halted = true;
    s.controller.abort();
    this.patch({ phase: 'paused', message: SIGNED_OUT, rateBps: 0 });
  }

  private fail(s: Sending, message: string): void {
    s.halted = true;
    s.controller.abort();
    forgetJob(this.storage);
    this.patch({ phase: 'failed', message, rateBps: 0 });
  }

  /**
   * A refusal nothing will mend: a 401 or 403 (a CSRF token of an older session) pauses signed out with
   * the job remembered, a 404 means the job is gone, else the server's message.
   */
  private stop(s: Sending, err: unknown): void {
    if (signedOut(err)) this.halt(s);
    else this.fail(s, err instanceof ApiError && err.status === 404 ? RESTARTED : messageOf(err));
  }

  /** The job ended on the server while this page waited for it to receive. */
  private ended(s: Sending, status: JobStatus): void {
    const message = ENDED[status];
    if (message !== undefined) {
      this.fail(s, message);
      return;
    }
    s.halted = true;
    forgetJob(this.storage);
    this.patch({ phase: 'done', rateBps: 0 });
  }

  /** R237: the screen stays awake while the job runs (queued, receiving, reconnecting, finishing). */
  private syncWakeLock(): void {
    const { phase, reconnecting } = this.current;
    const running = reconnecting || phase === 'queued' || phase === 'receiving' || phase === 'finishing';
    const want = this.holdWakeLock && running;
    if (want === this.lockWanted) return;
    this.lockWanted = want;
    if (want) void this.requestWakeLock();
    else void this.releaseWakeLock();
  }

  private holdsWakeLock(): boolean {
    return this.lock !== undefined && !this.lock.released;
  }

  private async requestWakeLock(): Promise<void> {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    let sentinel: WakeLockSentinel;
    try {
      sentinel = await navigator.wakeLock.request('screen');
    } catch {
      return; // refused (a hidden page, a policy): the warning line is the fallback
    }
    if (this.lockWanted && !this.holdsWakeLock()) this.lock = sentinel;
    else await sentinel.release().catch(ignore); // the upload ended meanwhile, or another request won
  }

  private async releaseWakeLock(): Promise<void> {
    const lock = this.lock;
    this.lock = undefined;
    await lock?.release().catch(ignore);
  }

  /** The browser lets a wake lock go when the page is hidden; ask again when it shows. */
  private readonly onVisibility = (): void => {
    if (document.visibilityState === 'visible' && this.lockWanted && !this.holdsWakeLock()) void this.requestWakeLock();
  };
}
