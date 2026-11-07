/** A day in milliseconds: the retention cutoffs are counted in these. */
export const DAY_MS = 86_400_000;

/** `ms` (epoch milliseconds) as the ISO-8601 text the tables and events carry. */
export const isoAt = (ms: number): string => new Date(ms).toISOString();

/**
 * `wait`'s answer, held to `ms`: false when it has not answered by then, or rejects. The timer
 * never outlives the race, nor keeps the process alive.
 */
export async function trueWithin(wait: Promise<boolean>, ms: number): Promise<boolean> {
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
