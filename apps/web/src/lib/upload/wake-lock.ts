import { ignore } from './util.ts';

/**
 * The screen wake lock an upload holds while its job runs (R237): asked for as soon as it is wanted,
 * let go once it is not, and asked for again when the page shows, since the browser lets it go while
 * the page is hidden. A refusal (a hidden page, a policy) is left to the panel's warning line. A
 * holder made disabled never asks.
 */
export class WakeLockHolder {
  private readonly enabled: boolean;
  private lock: WakeLockSentinel | undefined;
  private wanted = false;

  constructor(enabled: boolean) {
    this.enabled = enabled;
    this.resume();
  }

  /** Listens for the page showing (again, after a dispose); adding the same listener twice is a no-op. */
  resume(): void {
    if (this.enabled && typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
  }

  /** The holder's owner is going away: stop listening for the page showing. A lock already held is left to the browser. */
  dispose(): void {
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
  }

  /** Holds the lock while `want` (and the holder is enabled), else lets it go. */
  hold(want: boolean): void {
    const next = this.enabled && want;
    if (next === this.wanted) return;
    this.wanted = next;
    if (next) void this.request();
    else void this.release();
  }

  private holds(): boolean {
    return this.lock !== undefined && !this.lock.released;
  }

  private async request(): Promise<void> {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    let sentinel: WakeLockSentinel;
    try {
      sentinel = await navigator.wakeLock.request('screen');
    } catch {
      return; // refused (a hidden page, a policy): the warning line is the fallback
    }
    if (this.wanted && !this.holds()) this.lock = sentinel;
    else await sentinel.release().catch(ignore); // the upload ended meanwhile, or another request won
  }

  private async release(): Promise<void> {
    const lock = this.lock;
    this.lock = undefined;
    await lock?.release().catch(ignore);
  }

  /** The browser lets a wake lock go when the page is hidden; ask again when it shows. */
  private readonly onVisibility = (): void => {
    if (document.visibilityState === 'visible' && this.wanted && !this.holds()) void this.request();
  };
}
