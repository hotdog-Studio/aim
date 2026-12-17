// A deadline that does not run while the PC sleeps. A timer set for 90 s that is still pending when Windows sleeps fires the moment it
// wakes, whatever the time asleep was, and a deadline that raises a user-visible error then reports a hang that never happened. No clock
// can tell the sleep from a slow call (the monotonic one counts it as well, and the wall clock is one a person can set), so the deadline is
// taken in short slices on the same timer: a slice that ended far too late still counts as no more than its planned length.

/** One slice of a deadline, in ms. A sleep costs the deadline at most this much; a hang that lasts the deadline awake is raised within a slice of it. */
export const AWAKE_SLICE_MS = 5000;

/** A one-shot timer as the worker's injectable ones are: runs `fn` after `ms`, `what` names the bound for a test, the result cancels it. */
export type OneShotTimer = (fn: () => void, ms: number, what: string) => () => void;

/**
 * Runs `fn` once `ms` of awake time has passed on `timer`, counted in slices of `sliceMs` (the last may be shorter); the returned function
 * cancels it. Each slice is one call of `timer`, scheduled when the one before has fired, so a pending sleep ends the slice it was in and
 * nothing more. A stall of the event loop counts the same way, which only makes a deadline longer.
 */
export function afterAwake(timer: OneShotTimer, fn: () => void, ms: number, what: string, sliceMs: number = AWAKE_SLICE_MS): () => void {
  let left = ms;
  let cancelled = false;
  let cancelSlice: (() => void) | undefined;
  const nextSlice = (): void => {
    const slice = Math.min(sliceMs, left);
    cancelSlice = timer(
      () => {
        if (cancelled) return;
        left -= slice;
        if (left > 0) nextSlice();
        else fn();
      },
      slice,
      what,
    );
  };
  nextSlice();
  return () => {
    cancelled = true;
    cancelSlice?.();
  };
}
