/**
 * In-memory sliding-window limiter for failed logins, keyed by client ip. An ip is forgotten once
 * its last failure leaves the window: a failed login sweeps the idle ones, at most once a window,
 * so after any failure the map holds only the ips that failed within the two windows before it.
 */
export class LoginRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private lastSweep: number;

  constructor(max = 5, windowMs = 15 * 60_000, now: () => number = () => Date.now()) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
    this.lastSweep = now();
  }

  /** How many ips the limiter holds failures for. */
  get tracked(): number {
    return this.failures.size;
  }

  /** Drops every ip whose failures have all left the window, once a window has passed since the last sweep. */
  private sweep(): void {
    const now = this.now();
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    const cutoff = now - this.windowMs;
    for (const [ip, times] of this.failures) {
      if ((times.at(-1) ?? cutoff) <= cutoff) this.failures.delete(ip);
    }
  }

  /** Failure times for `ip` still inside the window (oldest first). */
  private recent(ip: string): number[] {
    const cutoff = this.now() - this.windowMs;
    const kept = (this.failures.get(ip) ?? []).filter((t) => t > cutoff);
    if (kept.length === 0) this.failures.delete(ip);
    else this.failures.set(ip, kept);
    return kept;
  }

  fail(ip: string): void {
    this.sweep();
    const kept = this.recent(ip);
    kept.push(this.now());
    this.failures.set(ip, kept);
  }

  blocked(ip: string): boolean {
    return this.recent(ip).length >= this.max;
  }

  /** Milliseconds until the failure count drops below `max` (the block lifts); 0 when not blocked. */
  retryAfterMs(ip: string): number {
    const kept = this.recent(ip);
    if (kept.length < this.max) return 0;
    return kept[kept.length - this.max]! + this.windowMs - this.now();
  }

  reset(ip: string): void {
    this.failures.delete(ip);
  }

  /** Forgets every ip (the e2e reset hook, R179). */
  clear(): void {
    this.failures.clear();
  }

  /** Takes back the most recent failure for `key`: an attempt charged before it was checked, which then succeeded. */
  undo(key: string): void {
    const kept = this.recent(key);
    kept.pop();
    if (kept.length === 0) this.failures.delete(key);
  }
}

export const loginLimiter = new LoginRateLimiter();

/** Backstop for a directly exposed port, where X-Forwarded-For is spoofable: one bucket for all clients. */
export const globalLoginLimiter = new LoginRateLimiter(50);
