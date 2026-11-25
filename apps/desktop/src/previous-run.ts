// The wait for a previous run of AIM that is still stopping (design 6.2). A supervisor that a killed shell left behind stops in order (the encode is ended at its file boundary: 8 to 9 s
// measured, 45 s at worst), and in that time a new start finds the config folder's lock held and the server answers "already running". The shell holds Electron's single-instance
// lock, so it is the only AIM.exe of this user: whoever holds the config lock is an earlier run still stopping, and the start waits for it instead of failing. Plain logic: the lock
// reader (the port module's `lockHeld`), the pause and the stop signal come in as parameters, and nothing here loads Electron.

/**
 * How long the shell waits for a previous run to be gone. The supervisor's own bound is the kill delay (38 s) plus `STOP_BOUND_MARGIN_MS` (5 s) from the first stop
 * (scripts/start.mjs): 43 s, and the 45 s a worst case was measured to be; this is that with a margin of 15 s for the start of the stop itself.
 */
export const PREVIOUS_RUN_WAIT_MS = 60_000;

/** How many times one run waits for the folder: a second "already running" after a start that went on is waited for too, within the same minute, but a flapping folder does not keep the shell in a loop. */
export const MAX_PREVIOUS_RUN_WAITS = 3;

/** The pause between two looks at the lock. */
export const PREVIOUS_RUN_POLL_MS = 250;

/** The two lines the shell's own output says about the wait (the app smoke reads them): that it began, and that it ended and how long it took. */
export const PREVIOUS_RUN_WAITING_LINE = 'aim: another run of AIM still uses the config folder (most likely the previous run, still stopping): waiting for the folder to be free';
export const previousRunStoppedLine = (waitedMs: number): string => `aim: the config folder is free (waited ${waitedMs} ms); starting`;

export interface PreviousRunDeps {
  /** Whether a live AIM holds this config folder's lock (the port module's `lockHeld`): true also when the lock cannot be read, so an unreadable lock is waited out, never taken for free. */
  lockHeld: () => Promise<boolean>;
  /** A pause that rejects when `signal` aborts (the real clock's does). */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Aborted when a stop was asked for: the wait ends at once. */
  signal: AbortSignal;
  waitMs?: number;
  pollMs?: number;
}

/** `free`: the lock is free. `held`: it was still held after `waitMs`. `stopped`: the signal ended the wait. */
export type PreviousRunOutcome = 'free' | 'held' | 'stopped';

/** Looks at the lock every `pollMs` for at most `waitMs` (counted in the pauses, as `portFreed` does). */
export async function waitForPreviousRun(deps: PreviousRunDeps): Promise<PreviousRunOutcome> {
  const waitMs = deps.waitMs ?? PREVIOUS_RUN_WAIT_MS;
  const pollMs = deps.pollMs ?? PREVIOUS_RUN_POLL_MS;
  for (let waited = 0; waited <= waitMs; waited += pollMs) {
    if (deps.signal.aborted) return 'stopped';
    if (!(await deps.lockHeld())) return 'free'; // NOSONAR S9382: each look follows the last pause
    try {
      await deps.sleep(pollMs, deps.signal); // NOSONAR S9382: the pause between two looks
    } catch {
      return 'stopped';
    }
  }
  return 'held';
}
