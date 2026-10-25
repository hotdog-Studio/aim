import type { AimEvent, JobView } from '@aim/core/events';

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
  private listeners = new Set<(e: AimEvent) => void>();
  private progress = new Map<number, ProgressState>();
  private intervalMs: number;
  private now: () => number;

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

  /** Deliver immediately to every listener. */
  emit(e: AimEvent): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(e);
      } catch (err) {
        console.error('bus listener threw', err);
      }
    }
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
      this.emit({ type: 'job', job });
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
        this.emit({ type: 'job', job: latest });
      }
    }, this.intervalMs - elapsed);
    timer.unref?.();
    st.timer = timer;
  }

  log(jobId: number, level: 'info' | 'warn' | 'error', line: string): void {
    this.emit({ type: 'log', job_id: jobId, ts: new Date(this.now()).toISOString(), level, line });
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}
