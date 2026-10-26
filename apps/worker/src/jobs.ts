import { eq } from 'drizzle-orm';
import { jobs } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { JobStatus, JobView } from '@aim/core/events';
import type { Bus } from './bus.ts';
import { ConflictError, NotFoundError } from './errors.ts';

export interface QueuedJob {
  id: number;
  volumeId: string;
  trigger: 'auto' | 'manual';
  exporters?: string[];
  retryOf?: number;
}

export interface JobQueueDeps {
  db: Db;
  bus: Bus;
  maxConcurrent: () => number;
  run: (job: QueuedJob, token: CancelToken) => Promise<JobStatus>;
  onFinished: (job: QueuedJob, status: JobStatus) => Promise<void>;
  now?: () => Date;
}

/** Cooperative cancellation: the importer polls it between files, copies watch its signal. */
export class CancelToken {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly listeners: Array<(reason?: string) => void> = [];
  private isCancelled = false;
  private cancelReason: string | undefined;

  constructor() {
    this.signal = this.controller.signal;
  }

  get cancelled(): boolean {
    return this.isCancelled;
  }

  get reason(): string | undefined {
    return this.cancelReason;
  }

  /** Idempotent: the first call wins and later reasons are ignored. */
  cancel(reason?: string): void {
    if (this.isCancelled) return;
    this.isCancelled = true;
    this.cancelReason = reason;
    this.controller.abort(reason);
    for (const fn of this.listeners.splice(0)) fn(reason);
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

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** In-process queue: one job per volume, a global concurrency limit, FIFO picks. */
export class JobQueue {
  private readonly deps: JobQueueDeps;
  private readonly now: () => Date;
  private readonly waiting: QueuedJob[] = [];
  private readonly active = new Map<number, RunningEntry>();
  private readonly views = new Map<number, JobView>();
  private idleWaiters: Array<() => void> = [];

  constructor(deps: JobQueueDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Inserts the queued row and resolves with its id. The pick is scheduled for later, so the
   * caller always has the id before `run` starts.
   */
  async enqueue(
    volumeId: string,
    trigger: 'auto' | 'manual',
    opts: { exporters?: string[]; retryOf?: number } = {},
  ): Promise<number> {
    if (this.isBusy(volumeId)) throw new ConflictError('A job for this card is already queued or running');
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
   * A queued job is cancelled here and never runs; a running one is only asked to stop (the
   * importer finishes its row).
   */
  async cancel(jobId: number): Promise<void> {
    const index = this.waiting.findIndex((j) => j.id === jobId);
    const queued = this.waiting[index];
    if (queued) {
      this.waiting.splice(index, 1);
      this.deps.db
        .update(jobs)
        .set({ status: 'cancelled', finished_at: this.now().toISOString() })
        .where(eq(jobs.id, jobId))
        .run();
      this.emitTerminal(jobId, 'cancelled');
      await this.finish(queued, 'cancelled');
      this.notifyIfIdle();
      return;
    }
    const running = this.active.get(jobId);
    if (running) {
      running.token.cancel('Cancelled');
      return;
    }
    const row = this.deps.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, jobId)).get();
    if (!row) throw new NotFoundError(`Unknown job ${jobId}`);
    throw new ConflictError('Job is not running');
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

  /** Merges `patch` into the live view and emits it as throttled progress. */
  updateView(jobId: number, patch: Partial<JobView>): void {
    const view = this.views.get(jobId);
    if (!view) return;
    Object.assign(view, patch);
    this.deps.bus.emitProgress({ ...view });
  }

  /** Resolves once nothing is queued or running. */
  drain(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private isIdle(): boolean {
    return this.waiting.length === 0 && this.active.size === 0;
  }

  private notifyIfIdle(): void {
    if (!this.isIdle()) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /** Starts queued jobs while there is room; the limit is read afresh on every call. */
  private pump(): void {
    while (this.waiting.length > 0 && this.active.size < this.deps.maxConcurrent()) {
      const job = this.waiting.shift();
      if (!job) break;
      this.start(job).catch((e: unknown) => {
        this.deps.bus.log(job.id, 'error', `Job queue error: ${messageOf(e)}`);
      });
    }
  }

  private async start(job: QueuedJob): Promise<void> {
    const token = new CancelToken();
    this.active.set(job.id, { job, token });
    let status: JobStatus;
    try {
      this.deps.db
        .update(jobs)
        .set({ status: 'running', started_at: this.now().toISOString() })
        .where(eq(jobs.id, job.id))
        .run();
      this.updateStatus(job.id, 'running');
      status = await this.deps.run(job, token);
    } catch (e) {
      status = this.markFailed(job, e);
    }
    await this.finish(job, status);
    this.emitTerminal(job.id, status);
    this.active.delete(job.id);
    this.pump();
    this.notifyIfIdle();
  }

  /** Safety net: the importer normally writes its own terminal row. */
  private markFailed(job: QueuedJob, e: unknown): JobStatus {
    const message = messageOf(e);
    this.deps.bus.log(job.id, 'error', `Job failed: ${message}`);
    try {
      this.deps.db
        .update(jobs)
        .set({ status: 'failed', message, finished_at: this.now().toISOString() })
        .where(eq(jobs.id, job.id))
        .run();
    } catch (dbErr) {
      this.deps.bus.log(job.id, 'error', `Could not record the failure: ${messageOf(dbErr)}`);
    }
    return 'failed';
  }

  private async finish(job: QueuedJob, status: JobStatus): Promise<void> {
    try {
      await this.deps.onFinished(job, status);
    } catch (e) {
      this.deps.bus.log(job.id, 'error', `onFinished failed: ${messageOf(e)}`);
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
