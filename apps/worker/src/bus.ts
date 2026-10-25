import type { AimEvent, JobView } from '@aim/core/events';

export type LogLevel = 'info' | 'warn' | 'error';

export interface BusOptions {
  /** Minimum gap between progress events for one job. Default 500. */
  progressIntervalMs?: number;
  now?: () => number;
}

interface ProgressState {
  lastEmit: number;
  pending: JobView | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_PROGRESS_INTERVAL_MS = 500;

/** In-process event bus. Progress is throttled per job id; everything else is immediate. */
export class Bus {
  private readonly listeners = new Set<(e: AimEvent) => void>();
  private readonly progress = new Map<number, ProgressState>();
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(opts: BusOptions = {}) {
    this.intervalMs = opts.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Subscribe; returns an unsubscribe function. */
  on(fn: (e: AimEvent) => void): () => void {
    // Wrap so subscribing the same function twice yields two independent listeners.
    const entry = (e: AimEvent) => fn(e);
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /**
   * Deliver immediately to every listener. A job event supersedes that job's throttled
   * progress: a pending flush is dropped, so it can never arrive after this event.
   */
  emit(e: AimEvent): void {
    if (e.type === 'job') this.resetProgress(e.job.id);
    this.deliver(e);
  }

  /** Leading edge immediately, then coalesce to the latest view and flush on a trailing timer. */
  emitProgress(job: JobView): void {
    let st = this.progress.get(job.id);
    if (!st) {
      st = { lastEmit: -Infinity, pending: null, timer: null };
      this.progress.set(job.id, st);
    }
    const elapsed = this.now() - st.lastEmit;
    if (st.timer === null && elapsed >= this.intervalMs) {
      st.lastEmit = this.now();
      this.deliver({ type: 'job', job });
      return;
    }
    st.pending = job;
    if (st.timer !== null) return;
    const state = st;
    const timer = setTimeout(() => {
      state.timer = null;
      const latest = state.pending;
      state.pending = null;
      if (latest) {
        state.lastEmit = this.now();
        this.deliver({ type: 'job', job: latest });
      }
    }, this.intervalMs - elapsed);
    timer.unref?.();
    st.timer = timer;
  }

  log(jobId: number, level: LogLevel, line: string): void {
    this.emit({ type: 'log', job_id: jobId, ts: new Date(this.now()).toISOString(), level, line });
  }

  listenerCount(): number {
    return this.listeners.size;
  }

  /** Forgets a job's throttle state; its next progress is a fresh leading edge. */
  private resetProgress(jobId: number): void {
    const st = this.progress.get(jobId);
    if (!st) return;
    if (st.timer !== null) clearTimeout(st.timer);
    this.progress.delete(jobId);
  }

  private deliver(e: AimEvent): void {
    // A listener removed during delivery still gets this event; one added during it does not.
    const snapshot = [...this.listeners];
    for (const fn of snapshot) {
      try {
        fn(e);
      } catch (err) {
        console.error('bus listener threw', err);
      }
    }
  }
}
