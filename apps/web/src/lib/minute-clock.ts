import { useSyncExternalStore } from 'react';

/** How often the clock ticks: the cadence of every "(N min ago)" (R427). */
export const MINUTE_CLOCK_MS = 60_000;

const listeners = new Set<() => void>();
let current = 0;
let timer: ReturnType<typeof setInterval> | undefined;

function notify(): void {
  for (const listener of listeners) listener();
}

/**
 * Joins the one clock: the first subscriber starts its single `setInterval`, the last one stops it.
 * A joiner reads the time anew, so an entry that mounts between two ticks never starts from a stale
 * minute.
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  current = Date.now();
  timer ??= setInterval(() => {
    current = Date.now();
    notify();
  }, MINUTE_CLOCK_MS);
  notify();
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    clearInterval(timer);
    timer = undefined;
    current = 0;
  };
}

/**
 * The time of the shared minute clock, in ms, or 0 on the server, in the browser's first render
 * and while the clock is stopped, so what reads the clock prints nothing there (R352, no hydration
 * mismatch) and fills in once mounted. Every reader shares one timer (Task 127b, item 26).
 */
export function useMinuteClock(): number {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => 0,
  );
}
