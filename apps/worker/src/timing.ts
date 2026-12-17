/** A day in milliseconds: the retention cutoffs are counted in these. */
export const DAY_MS = 86_400_000;

/** `ms` (epoch milliseconds) as the ISO-8601 text the tables and events carry. */
export const isoAt = (ms: number): string => new Date(ms).toISOString();

/**
 * "No time limit", for the waits that take a limit in milliseconds (`trueWithin`, `Stoppable.waitForFileBoundary`): an orderly stop waits
 * for the file in flight however long it takes (D154). It is `Infinity`, never handed to `setTimeout` (which would fire at once).
 */
export const NO_TIME_LIMIT = Number.POSITIVE_INFINITY;

/**
 * `wait`'s answer, held to `ms`: false when it has not answered by then, or rejects. The timer
 * never outlives the race, nor keeps the process alive. With `NO_TIME_LIMIT` there is no timer: it is the wait itself.
 */
export async function trueWithin(wait: Promise<boolean>, ms: number): Promise<boolean> {
  if (!Number.isFinite(ms)) return wait.catch(() => false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref();
  });
  try {
    return await Promise.race([wait.catch(() => false), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How long the file in flight gets when nobody is left to press Quit now (the supervisor's pipe ended: the app was killed or crashed): 30 s, as before the stop waited without a limit, then the stop is
 * the Quit now one. The same number is `PARENT_GONE_QUIT_MS` in scripts/start.mjs; a test holds them together.
 */
export const PARENT_GONE_QUIT_MS = 30_000;
