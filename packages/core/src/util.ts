/** How long the web waits for a worker call that can take long (R64): a plugin test against a slow remote, an unmount, the first use of rclone's service. The worker's own bounds under it are pinned against it (rcd.test.ts). */
export const SLOW_CALL_TIMEOUT_MS = 30_000;

/** Whether `v` is a JSON object: not null, not an array. The one copy for the web, the worker and core (SW-A-08). */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One rejected field of a request: its dotted path and why. The API answers 400 `{ errors: FieldError[] }`; the web shows each beside its field. */
export interface FieldError {
  path: string;
  message: string;
}

/**
 * The promise of a synchronous body, as an `async` function's is: what `body` returns resolves it, what it throws rejects it, and
 * nothing throws at the call. For a method an interface asks to return a Promise where the work is synchronous (S7503: an `async` with no
 * `await`); a caller that writes `.catch(...)` or `Promise.all([...])` never sees a throw. `body` runs at the call: an `async` function
 * runs synchronously up to its first `await`, which is `body()` itself.
 */
export async function promised<T>(body: () => T): Promise<Awaited<T>> {
  return await body();
}
