// What a launch that was refused the single-instance lock does next. It first looks for the running AIM's ack (`launch-ack.ts`): found, a running AIM was told and this launch ends.
// Not found within `LAUNCH_ACK_WAIT_MS`, the holder cannot answer: an AIM that is still ending (killed or crashed; Windows ends a process asynchronously and keeps its files open last, which is
// the case measured on the Windows agent). On Linux the case is probably rarer: as far as we know Chromium's POSIX single-instance code clears a lock whose process is gone by itself, so this path
// is mostly Windows'; no run of it on Linux exists yet, and nothing here depends on the platform.
// Then the launch asks for the lock again every `RELAUNCH_POLL_MS` until it is taken or `RELAUNCH_WAIT_MS` have passed since the refusal. Plain logic: the clock, the ack and the lock
// come in as parameters, and nothing here loads Electron.

/** How long a refused launch looks for the running AIM's ack, and how often. */
export const LAUNCH_ACK_WAIT_MS = 3000;
export const LAUNCH_ACK_POLL_MS = 100;

/** How long, from the refusal, a launch waits for an AIM that is still ending, and how often it asks for the lock again. */
export const RELAUNCH_WAIT_MS = 90_000;
export const RELAUNCH_POLL_MS = 500;

/** What a refused launch did, as smoke mode is told (one line each, `launchWaitLine`). */
export type LaunchWaitEvent = { kind: 'acknowledged' } | { kind: 'waiting' } | { kind: 'gained'; waitedMs: number } | { kind: 'gave-up'; waitedMs: number } | { kind: 'acknowledged-late'; waitedMs: number };

/** A pause that rejects when `signal` aborts (the real clock's does). */
type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

export interface AckWaitDeps {
  /** Whether this launch's ack is there. */
  found: () => boolean;
  sleep: Sleep;
  /** A clock that cannot go backwards, in milliseconds. */
  monotonic: () => number;
  /** Aborted when a stop ends the launch. */
  signal: AbortSignal;
}

/**
 * Looks for the ack every `LAUNCH_ACK_POLL_MS`, for `LAUNCH_ACK_WAIT_MS` by the monotonic clock. `found`: a running AIM was told. `none`: nothing came, the holder is not answering.
 * `stopped`: the signal ended the wait. The ack is looked for once more after the last pause, before the bound is judged.
 */
export async function waitForAck(deps: AckWaitDeps): Promise<'found' | 'none' | 'stopped'> {
  const began = deps.monotonic();
  for (;;) {
    if (deps.signal.aborted) return 'stopped';
    if (deps.found()) return 'found';
    if (deps.monotonic() - began >= LAUNCH_ACK_WAIT_MS) return 'none';
    try {
      await deps.sleep(LAUNCH_ACK_POLL_MS, deps.signal); // NOSONAR S9382: each look follows the last pause
    } catch {
      return 'stopped';
    }
  }
}

export interface LockWaitDeps {
  /** Whether this launch's ack is there now: looked at in every look, before the lock is asked for. */
  found: () => boolean;
  /** Asks for the single-instance lock again: true when it was taken. A throw goes to the caller. */
  retry: () => boolean;
  sleep: Sleep;
  monotonic: () => number;
  /** The monotonic time of the refusal: the bound counts from it. */
  since: number;
  signal: AbortSignal;
}

export type LockWaitOutcome = { kind: 'gained'; waitedMs: number } | { kind: 'gave-up'; waitedMs: number } | { kind: 'acknowledged'; waitedMs: number } | { kind: 'stopped' };

/**
 * Pauses `RELAUNCH_POLL_MS`, looks for the ack (a running AIM that answers late, `acknowledged`) and only then asks for the lock again, until it is taken (`gained`), `RELAUNCH_WAIT_MS`
 * have passed since `since` (`gave-up`), or the signal ends it (`stopped`).
 */
export async function waitForLock(deps: LockWaitDeps): Promise<LockWaitOutcome> {
  for (;;) {
    if (deps.signal.aborted) return { kind: 'stopped' };
    try {
      await deps.sleep(RELAUNCH_POLL_MS, deps.signal); // NOSONAR S9382: each ask follows the last pause
    } catch {
      return { kind: 'stopped' };
    }
    const waitedMs = Math.round(deps.monotonic() - deps.since);
    if (deps.found()) return { kind: 'acknowledged', waitedMs };
    if (deps.retry()) return { kind: 'gained', waitedMs };
    if (waitedMs >= RELAUNCH_WAIT_MS) return { kind: 'gave-up', waitedMs };
  }
}

/** The one line smoke mode says for each thing a refused launch does (the app smoke reads them with the lock-refused line before them). */
export function launchWaitLine(event: LaunchWaitEvent): string {
  switch (event.kind) {
    case 'acknowledged':
      return 'aim smoke: the single-instance lock was refused and the running AIM acknowledged this launch; this launch ends with exit 0';
    case 'waiting':
      return `aim smoke: the single-instance lock was refused and no running AIM acknowledged this launch within ${LAUNCH_ACK_WAIT_MS} ms: a previous AIM is still ending; this launch waits for it for up to ${RELAUNCH_WAIT_MS} ms`;
    case 'gained':
      return `aim smoke: the single-instance lock was taken ${event.waitedMs} ms after it was refused; this launch starts`;
    case 'acknowledged-late':
      return `aim smoke: the running AIM acknowledged this launch late, ${event.waitedMs} ms after the single-instance lock was refused; the waiting box is closed and this launch ends with exit 0`;
    case 'gave-up':
      return `aim smoke: the single-instance lock was still held ${event.waitedMs} ms after it was refused; this launch gives up and ends with exit 1`;
  }
}
