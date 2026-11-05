/** How long a receiving upload goes without a chunk before its row says "Waiting for the browser" (R248c). */
export const WAITING_AFTER_MS = 60_000;

/** What a receiving upload's patience reports. */
export interface PatienceEvents {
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
export class Patience {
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
