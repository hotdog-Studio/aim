// The launches a running AIM has been told of. A launch that waits for an AIM it takes to be ending asks for the lock every 500 ms, and each ask reaches a running AIM as another
// `second-instance`: the first one raises the window, the ones after it only rewrite the ack. The ids are kept for a minute (a launch ends long before that). Plain logic over a clock.

/** How long a launch id is remembered, counted from the first time it was seen. */
export const SEEN_LAUNCH_MS = 60_000;

/** How many ids are remembered at most: when more come within the minute the oldest are dropped first (a flood of ids cannot make the memory grow). */
export const MAX_SEEN_LAUNCHES = 256;

export interface SeenLaunches {
  /** True the first time `id` is seen (and again once a minute has passed since); false for every ask after it. */
  first: (id: string) => boolean;
  /** How many ids are remembered now (for a test). */
  size: () => number;
}

/** The memory of seen launch ids, on `now` in milliseconds (a clock that cannot go backwards). */
export function createSeenLaunches(now: () => number): SeenLaunches {
  const seen = new Map<string, number>();
  const forgetOld = (): void => {
    const current = now();
    for (const [id, at] of seen) {
      if (current - at >= SEEN_LAUNCH_MS) seen.delete(id);
    }
  };
  return {
    first: (id) => {
      forgetOld();
      if (seen.has(id)) return false;
      seen.set(id, now());
      // A map keeps its keys in the order they were added, so the first key is the oldest.
      for (const oldest of seen.keys()) {
        if (seen.size <= MAX_SEEN_LAUNCHES) break;
        seen.delete(oldest);
      }
      return true;
    },
    size: () => seen.size,
  };
}
