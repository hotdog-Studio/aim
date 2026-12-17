import { eq } from 'drizzle-orm';
import { jobs, volumes } from '@aim/core/db';
import type { Db, JobRow } from '@aim/core/db';
import type { JobStatus, JobView } from '@aim/core/events';
import type { NotifyEvent, NotifyEventName } from '@aim/core/notifications';
import { promised } from '@aim/core/util';
import type { Bus, LogLevel } from './bus.ts';
import { jobLogger } from './context.ts';
import { ConflictError, NotFoundError, messageOf } from './errors.ts';
import { INTERRUPTED } from './lifecycle.ts';
import { holdClaimsUntilJobEnds, releaseJobClaims } from './exporters/claims.ts';

export interface QueuedJob {
  id: number;
  volumeId: string;
  trigger: 'auto' | 'manual';
  exporters?: string[];
  retryOf?: number;
  /** Set by the importer when the job found nothing and was removed at its finish: its row, rows and log are gone (`removeJob`). */
  removed?: boolean;
  /** Set when the job ended under an orderly stop (`CancelToken.orderlyStop`): the source's after-import step does not run for it, whatever its status, and the next start's job takes the files. */
  stopped?: boolean;
  /** With `removed`: the scan listed no file at all, so the card's row says there are no photos or videos, not that nothing is new. */
  noFiles?: boolean;
}

export interface JobQueueDeps {
  db: Db;
  bus: Bus;
  maxConcurrent: () => number;
  run: (job: QueuedJob, token: CancelToken) => Promise<JobStatus>;
  onFinished: (job: QueuedJob, status: JobStatus) => Promise<void>;
  /** `job.problem` for a job the queue itself fails: a rejecting `run`, or a queued job a pulled card fails. */
  notify?: (ev: NotifyEvent) => void;
  now?: () => Date;
  /**
   * True while a queued job must not start yet (an auto drop job whose folder is still settling, D6, R806): it stays `queued`
   * without holding a slot, the others run past it, and `wake()` picks it again once whatever held it has passed.
   */
  held?: (job: QueuedJob) => boolean;
  /** The worker's own log: where a line goes that belongs to a job that was removed (it has no log of its own to hold it). */
  log?: (line: string) => void;
}

/** The reason a user cancel carries; any other reason (a pulled card, a shutdown) fails the job. */
export const USER_CANCEL = 'Cancelled';

/** What `enqueue` refuses with while the card's volume has a job queued or running: the device gate waits on it (C2-04). */
export const JOB_BUSY_MESSAGE = 'A job for this card is already queued or running';

/** `NotifyEvent.job` never carries the settings snapshot. */
function withoutSnapshot(row: JobRow): Omit<JobRow, 'settings_snapshot'> {
  const job: Partial<JobRow> = { ...row };
  delete job.settings_snapshot;
  return job as Omit<JobRow, 'settings_snapshot'>;
}

/** An event about the job: its current row (without the settings snapshot) and its card's volume. */
export function jobEvent(
  db: Db,
  job: Pick<QueuedJob, 'id' | 'volumeId'>,
  name: NotifyEventName,
  at: Date,
  message?: string,
): NotifyEvent {
  const row = db.select().from(jobs).where(eq(jobs.id, job.id)).get();
  const volume = db.select().from(volumes).where(eq(volumes.id, job.volumeId)).get();
  return { name, at: at.toISOString(), job: row === undefined ? undefined : withoutSnapshot(row), volume, message };
}

/** How a cancelled job ends (R6): a user cancel is `cancelled`, anything else `failed` with the reason. */
export function cancelOutcome(reason: string | undefined): { status: 'cancelled' | 'failed'; message: string } {
  const message = reason ?? USER_CANCEL;
  return { status: message === USER_CANCEL ? 'cancelled' : 'failed', message };
}

/**
 * Cooperative cancellation: the importer polls it between files, copies watch its signal. It has two strengths. An interruption (`interrupt`: an orderly
 * stop of the worker) is soft: no new file starts and the job ends at its file boundary, but the files already being sent land and are recorded. A cancel
 * (`cancel`: a person's, a pulled card, a forced stop, Quit now) is hard: `hardSignal` aborts too, and what is in flight ends at once. `signal` aborts on both
 * (destination claims are keyed by it, so it stays one object per job); an exporter that lets a file in flight land watches `hardSignal` instead.
 */
export class CancelToken {
  readonly signal: AbortSignal;
  /** Aborts on a hard cancel only. */
  readonly hardSignal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly hardController = new AbortController();
  private readonly listeners: Array<(reason?: string) => void> = [];
  private isCancelled = false;
  private cancelReason: string | undefined;

  constructor() {
    this.signal = this.controller.signal;
    this.hardSignal = this.hardController.signal;
  }

  /** True once the cancel is hard: what is in flight ends now, not at its own end. */
  get hardCancelled(): boolean {
    return this.hardController.signal.aborted;
  }

  get cancelled(): boolean {
    return this.isCancelled;
  }

  get reason(): string | undefined {
    return this.cancelReason;
  }

  /** True when the job was stopped by the orderly stop of the worker (reason `interrupted`) and the stop never became hard (no Quit now, no person's cancel, no pulled card). */
  get orderlyStop(): boolean {
    return this.isCancelled && this.cancelReason === INTERRUPTED && !this.hardCancelled;
  }

  /** A hard cancel. The first reason wins; a cancel after an interruption keeps its reason and makes it hard. */
  cancel(reason?: string): void {
    this.interrupt(reason);
    this.hardController.abort(reason);
  }

  /** A soft cancel: the job stops at its next file and the files in flight land. Idempotent: the first call wins and later reasons are ignored. */
  interrupt(reason?: string): void {
    if (this.isCancelled) return;
    this.isCancelled = true;
    this.cancelReason = reason;
    this.controller.abort(reason);
    for (const fn of this.listeners.splice(0)) {
      try {
        fn(reason);
      } catch (err) {
        // One throwing listener must not keep the others from hearing the cancel.
        console.error('cancel listener threw', err);
      }
    }
  }

  /** Runs `fn` on cancellation, or at once when already cancelled. */
  onCancel(fn: (reason?: string) => void): void {
    if (this.isCancelled) fn(this.cancelReason);
    else this.listeners.push(fn);
  }
}

interface RunningEntry {
  job: QueuedJob;
  token: CancelToken;
}

/** In-process queue: one job per volume, a global concurrency limit, FIFO picks. */
export class JobQueue {
  private readonly deps: JobQueueDeps;
  private readonly now: () => Date;
  private readonly waiting: QueuedJob[] = [];
  private readonly active = new Map<number, RunningEntry>();
  private readonly views = new Map<number, JobView>();
  private idleWaiters: Array<() => void> = [];
  /** The queued jobs whose `held` hook threw, so the warning is written once per job. */
  private readonly hookFailed = new Set<number>();
  private stopped = false;

  constructor(deps: JobQueueDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Inserts the queued row and resolves with its id. The pick is scheduled for later, so the
   * caller always has the id before `run` starts.
   */
  enqueue(volumeId: string, trigger: 'auto' | 'manual', opts: { exporters?: string[]; retryOf?: number } = {}): Promise<number> {
    // A refusal (stopping, busy) rejects the promise, as it did when this method was `async`; it does not throw at the call.
    return promised(() => this.enqueueNow(volumeId, trigger, opts));
  }

  private enqueueNow(volumeId: string, trigger: 'auto' | 'manual', opts: { exporters?: string[]; retryOf?: number }): number {
    if (this.stopped) throw new ConflictError('Worker is stopping');
    if (this.isBusy(volumeId)) throw new ConflictError(JOB_BUSY_MESSAGE);
    const row = this.deps.db
      .insert(jobs)
      .values({
        volume_id: volumeId,
        trigger,
        exporters: opts.exporters ? JSON.stringify(opts.exporters) : null,
        status: 'queued',
        phase: 'mounting',
        retry_of: opts.retryOf ?? null,
      })
      .returning({ id: jobs.id })
      .get();
    const job: QueuedJob = { id: row.id, volumeId, trigger };
    if (opts.exporters) job.exporters = opts.exporters;
    if (opts.retryOf !== undefined) job.retryOf = opts.retryOf;
    this.waiting.push(job);
    const view: JobView = {
      id: job.id,
      volume_id: volumeId,
      status: 'queued',
      phase: 'mounting',
      files_done: 0,
      files_total: 0,
      bytes_done: 0,
      bytes_total: 0,
      rate_bps: 0,
      eta_s: null,
      exporters: [],
    };
    this.views.set(job.id, view);
    this.deps.bus.emit({ type: 'job', job: { ...view } });
    setImmediate(() => this.pump());
    return job.id;
  }

  /**
   * A queued job ends here and never runs; a running one is only asked to stop (the importer
   * finishes its row). `reason` other than `USER_CANCEL` (a pulled card) fails the job (R6). `soft` (an orderly stop) lets the files in flight land.
   */
  async cancel(jobId: number, reason = USER_CANCEL, { soft = false }: { soft?: boolean } = {}): Promise<void> {
    const index = this.waiting.findIndex((j) => j.id === jobId);
    const queued = this.waiting[index];
    if (queued) {
      this.waiting.splice(index, 1);
      const { status, message } = cancelOutcome(reason);
      this.deps.db
        .update(jobs)
        .set({ status, message, finished_at: this.now().toISOString() })
        .where(eq(jobs.id, jobId))
        .run();
      this.notifyFailure(queued, status, message);
      this.emitTerminal(jobId, status);
      await this.finish(queued, status);
      this.notifyIfIdle();
      return;
    }
    const running = this.active.get(jobId);
    if (running) {
      if (soft) running.token.interrupt(reason);
      else running.token.cancel(reason);
      return;
    }
    const row = this.deps.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, jobId)).get();
    if (!row) throw new NotFoundError(`Unknown job ${jobId}`);
    throw new ConflictError('Job is not running');
  }

  /**
   * Makes the cancel of every running job hard, whatever it was: the files they have in flight end now (Quit now, a stop that ran out of time). A job that was never
   * cancelled gets `reason` (a cancel with no reason reads as a person's).
   */
  hardStop(reason: string): void {
    for (const { token } of this.active.values()) token.cancel(token.reason ?? reason);
  }

  isBusy(volumeId: string): boolean {
    return (
      this.waiting.some((j) => j.volumeId === volumeId) ||
      [...this.active.values()].some((r) => r.job.volumeId === volumeId)
    );
  }

  /** Live views of the running jobs, in start order. */
  running(): JobView[] {
    const out: JobView[] = [];
    for (const id of this.active.keys()) {
      const v = this.views.get(id);
      if (v) out.push(v);
    }
    return out;
  }

  /** Ids of the queued jobs, oldest first. */
  queued(): number[] {
    return this.waiting.map((j) => j.id);
  }

  view(jobId: number): JobView | undefined {
    return this.views.get(jobId);
  }

  /**
   * Merges `patch` into the live view and emits it as throttled progress. A key patched to
   * `undefined` is removed, so no frame carries it (an upload's cleared `waiting`, R248c).
   */
  updateView(jobId: number, patch: Partial<JobView>): void {
    const view = this.views.get(jobId);
    if (!view) return;
    Object.assign(view, patch);
    const keys: Partial<JobView> = view;
    for (const key of Object.keys(patch) as Array<keyof JobView>) {
      if (patch[key] === undefined) delete keys[key];
    }
    this.deps.bus.emitProgress({ ...view });
  }

  /**
   * Forgets the views of jobs a forced shutdown already ended (R209): `running()` and /state no
   * longer list them and their own late end emits no terminal event. Their runs stay active, so
   * `drain()` and `isBusy()` still wait for them.
   */
  abandon(ids: readonly number[]): void {
    for (const id of ids) this.views.delete(id);
  }

  /**
   * Shutdown: no further job starts and `enqueue` throws. Jobs still waiting keep their `queued`
   * rows (the next start-up marks them interrupted); `drain()` no longer waits for them.
   */
  stopAccepting(): void {
    this.stopped = true;
    this.notifyIfIdle();
  }

  /** Resolves once nothing is running and, unless stopped, nothing is queued. */
  drain(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private isIdle(): boolean {
    return this.active.size === 0 && (this.stopped || this.waiting.length === 0);
  }

  private notifyIfIdle(): void {
    if (!this.isIdle()) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /** The cancel signal of the running job `jobId` (its after-import step stops on it, R871); undefined when it is not running. */
  signalOf(jobId: number): AbortSignal | undefined {
    return this.active.get(jobId)?.token.signal;
  }

  /** Starts the queued jobs that are no longer held, if there is room (a job the `held` hook released calls this). */
  wake(): void {
    this.pump();
  }

  /**
   * A line about one job, in `job_log` as well as on the bus: the job page and its download read the table, so a bus-only line is
   * lost to them (R904). A line the table cannot take still reaches the bus, and logging never throws into the queue.
   */
  private jobLog(jobId: number, level: LogLevel, line: string): void {
    try {
      jobLogger(this.deps.db, this.deps.bus, jobId, this.now)(level, line);
    } catch {
      this.deps.bus.log(jobId, level, line);
    }
  }

  /**
   * Whether the `held` hook keeps `job` waiting. A hook that throws fails CLOSED (R829): the job stays queued, so it never scans a
   * folder that may still be growing; the next pump or `wake()` asks again, and one warning says so in the job's log.
   */
  private isHeld(job: QueuedJob): boolean {
    try {
      const held = this.deps.held?.(job) === true;
      if (!held) this.hookFailed.delete(job.id);
      return held;
    } catch (e) {
      if (!this.hookFailed.has(job.id)) {
        this.hookFailed.add(job.id);
        this.jobLog(job.id, 'warn', `Cannot tell whether the job must wait (${messageOf(e)}); keeping it queued`);
      }
      return true;
    }
  }

  /** Starts queued jobs while there is room, the first not held first; the limit is read afresh on every call. */
  private pump(): void {
    if (this.stopped) return;
    while (this.waiting.length > 0 && this.active.size < this.limit()) {
      const at = this.waiting.findIndex((j) => !this.isHeld(j));
      const [job] = at < 0 ? [] : this.waiting.splice(at, 1);
      if (!job) break;
      this.start(job).catch((e: unknown) => {
        this.jobLog(job.id, 'error', `Job queue error: ${messageOf(e)}`);
      });
    }
  }

  /** `maxConcurrent()`, or 1 when reading it throws, so a broken setting never stalls the queue. */
  private limit(): number {
    try {
      return this.deps.maxConcurrent();
    } catch (e) {
      const head = this.waiting[0];
      if (head) this.jobLog(head.id, 'error', `Cannot read the job limit (${messageOf(e)}); running one job at a time`);
      return 1;
    }
  }

  private async start(job: QueuedJob): Promise<void> {
    const token = new CancelToken();
    this.active.set(job.id, { job, token });
    // The destinations the job's exports claim stay held until it has ended, its after-import step (in `onFinished`) included, so a job
    // running beside it never replaces a file it reported done (R791). Given back however the job ends; a crash ends the process and them.
    holdClaimsUntilJobEnds(token.signal);
    let status: JobStatus;
    try {
      status = await this.runJob(job, token);
      job.stopped = token.orderlyStop;
      await this.finish(job, status);
    } finally {
      releaseJobClaims(token.signal);
    }
    // Off the running list before the terminal event, so isBusy() is already false for its listeners.
    this.active.delete(job.id);
    this.emitTerminal(job.id, status);
    this.pump();
    this.notifyIfIdle();
  }

  /** Marks the job running and runs it: the status it ended with, or the safety net's when `run` rejects. */
  private async runJob(job: QueuedJob, token: CancelToken): Promise<JobStatus> {
    try {
      this.deps.db
        .update(jobs)
        .set({ status: 'running', started_at: this.now().toISOString() })
        .where(eq(jobs.id, job.id))
        .run();
      this.updateStatus(job.id, 'running');
      return await this.deps.run(job, token);
    } catch (e) {
      return this.recordRejection(job, token, e);
    }
  }

  /**
   * Safety net when `run` rejects (the importer normally writes its own terminal row): the
   * failure, or for a job that was cancelled the R6 outcome of its cancel reason. A job a forced
   * shutdown already ended and abandoned keeps its row and its one `job.problem` (R224).
   */
  private recordRejection(job: QueuedJob, token: CancelToken, e: unknown): JobStatus {
    const { status, message } = token.cancelled
      ? cancelOutcome(token.reason)
      : { status: 'failed' as const, message: messageOf(e) };
    this.jobLog(job.id, 'error', `Job ended by an error: ${messageOf(e)}`);
    if (!this.views.has(job.id)) return status;
    try {
      this.deps.db
        .update(jobs)
        .set({ status, message, finished_at: this.now().toISOString() })
        .where(eq(jobs.id, job.id))
        .run();
    } catch (dbErr) {
      this.jobLog(job.id, 'error', `Could not record the failure: ${messageOf(dbErr)}`);
    }
    this.notifyFailure(job, status, message);
    return status;
  }

  /**
   * `job.problem` for a job the queue failed without the importer's finish, as the finish sends it
   * for a failed job; a cancelled one sends nothing. A throwing hook is logged.
   */
  private notifyFailure(job: QueuedJob, status: JobStatus, message: string): void {
    const { notify } = this.deps;
    if (notify === undefined || status !== 'failed') return;
    try {
      notify(jobEvent(this.deps.db, job, 'job.problem', this.now(), message));
    } catch (e) {
      this.jobLog(job.id, 'warn', `Notification failed: ${messageOf(e)}`);
    }
  }

  private async finish(job: QueuedJob, status: JobStatus): Promise<void> {
    try {
      await this.deps.onFinished(job, status);
    } catch (e) {
      const line = `onFinished failed: ${messageOf(e)}`;
      // A job removed at its finish has no log to hold the line: the worker's log does, so the trace is not lost and no row of `job_log` names a job that is gone.
      if (job.removed === true) (this.deps.log ?? console.error)(`Job ${job.id}, which found nothing and was removed: ${line}`);
      else this.jobLog(job.id, 'error', line);
    }
  }

  private updateStatus(jobId: number, status: JobStatus): void {
    const view = this.views.get(jobId);
    if (!view) return;
    view.status = status;
    this.deps.bus.emit({ type: 'job', job: { ...view } });
  }

  /** Emits the final view (clearing the bus's progress throttle) and forgets it. */
  private emitTerminal(jobId: number, status: JobStatus): void {
    const view = this.views.get(jobId);
    if (!view) return;
    view.status = status;
    this.views.delete(jobId);
    this.deps.bus.emit({ type: 'job', job: { ...view } });
  }
}
