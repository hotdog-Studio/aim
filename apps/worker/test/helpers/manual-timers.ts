import type { Timers } from '../../src/sources/ptpip/session.ts';

/**
 * The injected clock of the PTP/IP tests (R501): nothing waits in real time. A timer is armed with `after`, a test fires it by hand
 * (`fire`) once it has seen that the code under test is waiting (`whenArmed`, an awaited gate and never a poll), and a cancelled timer
 * never fires.
 */
export class ManualTimers implements Timers {
  private nextId = 1;
  private readonly armed = new Map<number, { ms: number; fn: () => void }>();
  private watchers: Array<{ ms: number; resolve: () => void }> = [];
  /** Every delay ever armed, in order. */
  readonly delays: number[] = [];
  /** The injected clock's reading, which only `advance` moves (it measures what a test says has passed, e.g. time spent in a slow sink). */
  private clock = 0;

  now = (): number => this.clock;

  advance(ms: number): void {
    this.clock += ms;
  }

  after(ms: number, fn: () => void): () => void {
    const id = this.nextId++;
    this.armed.set(id, { ms, fn });
    this.delays.push(ms);
    for (const w of this.watchers.filter((x) => x.ms === ms)) w.resolve();
    this.watchers = this.watchers.filter((x) => x.ms !== ms);
    return () => {
      this.armed.delete(id);
    };
  }

  /** Delays armed and not yet cancelled or fired. */
  get pending(): number[] {
    return [...this.armed.values()].map((t) => t.ms);
  }

  /** Resolves once a timer of `ms` is armed (now, or later). */
  whenArmed(ms: number): Promise<void> {
    if (this.pending.includes(ms)) return Promise.resolve();
    return new Promise<void>((resolve) => this.watchers.push({ ms, resolve }));
  }

  /** Fires every armed timer of `ms`. */
  fire(ms: number): void {
    for (const [id, t] of Array.from(this.armed.entries())) {
      if (t.ms !== ms) continue;
      this.armed.delete(id);
      t.fn();
    }
  }
}
