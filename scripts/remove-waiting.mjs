// A folder removal that waits when the system still holds the folder: the one the checks and their tests use where Node's own retry options are not to be trusted.
//
// On Windows a folder can stay held for a moment after the process that had it as its working folder is gone (its handles are released a little after its exit is reported), and a virus scanner
// may hold a file just made. `fs.rmSync` ignores `maxRetries` and `retryDelay` there: it fails with `EPERM` after no time at all (measured on Node 24.20). `fs.promises.rm` does wait with them. This
// helper makes the wait explicit and bounded, and names what it gave up on. `removeWaitingSync` is its twin for a caller that cannot become async: the same codes, bound, pause and words, with a
// pause that blocks the thread (`Atomics.wait` on a buffer nobody else touches).
import { rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { setTimeout as sleepMs } from 'node:timers/promises';

/** The codes of a removal the system may let through a moment later: a held file (`EPERM`, `EBUSY`) and a folder that is not empty yet (`ENOTEMPTY`). Any other error is not waited for. */
export const LOCK_CODES = ['EPERM', 'EBUSY', 'ENOTEMPTY'];

/** How long a removal is tried for, and the pause between two tries. */
export const REMOVAL_BOUND_MS = 60_000;
export const REMOVAL_PAUSE_MS = 500;

/** What a removal is made of: the removal itself, the pause, the clock, and the bound and the pause in milliseconds. A test hands in its own, the checks use these. */
const SYSTEM = {
  remove: (target) => rm(target, { recursive: true, force: true }),
  sleep: (ms) => sleepMs(ms),
  now: () => Date.now(),
  boundMs: REMOVAL_BOUND_MS,
  pauseMs: REMOVAL_PAUSE_MS,
};

/** The error of a removal given up on: the target, the last code, the tries and the time waited. */
const gaveUp = (target, error, tries, waitedMs, boundMs) =>
  new Error(`could not remove ${target}: still ${error.code} after ${tries} tries over ${waitedMs} ms (the bound is ${boundMs} ms)`, { cause: error });

/** The pause of the synchronous twin: the thread waits `ms` on a shared buffer that no one ever signals. */
export const sleepSync = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** What the synchronous twin is made of, as `SYSTEM` is for the async one. */
const SYSTEM_SYNC = {
  remove: (target) => rmSync(target, { recursive: true, force: true }),
  sleep: sleepSync,
  now: SYSTEM.now,
  boundMs: REMOVAL_BOUND_MS,
  pauseMs: REMOVAL_PAUSE_MS,
};

/**
 * Removes `target` with everything in it. A lock code (`LOCK_CODES`) is tried again after `pauseMs` (never past the bound), for at most `boundMs` from the first try; then it fails naming the target, the last
 * code and how long it waited. Any other error fails at once, with that error. A target that is not there is not an error (the removal is forced). Answers `{ tries, waitedMs }`.
 */
export async function removeWaiting(target, deps = SYSTEM) {
  const { remove, sleep, now, boundMs, pauseMs } = deps;
  const started = now();
  for (let tries = 1; ; tries += 1) {
    try {
      await remove(target); // NOSONAR S9382: one try after another, a pause between
      return { tries, waitedMs: now() - started };
    } catch (error) {
      if (!LOCK_CODES.includes(error?.code)) throw error;
      const waitedMs = now() - started;
      if (waitedMs >= boundMs) throw gaveUp(target, error, tries, waitedMs, boundMs);
      await sleep(Math.min(pauseMs, boundMs - waitedMs)); // NOSONAR S9382: a pause between two tries
    }
  }
}

/** `removeWaiting` for a caller that cannot wait for a promise: the same tries, the same bound and pause, the same error; the pause blocks. Answers `{ tries, waitedMs }`. */
export function removeWaitingSync(target, deps = SYSTEM_SYNC) {
  const { remove, sleep, now, boundMs, pauseMs } = deps;
  const started = now();
  for (let tries = 1; ; tries += 1) {
    try {
      remove(target);
      return { tries, waitedMs: now() - started };
    } catch (error) {
      if (!LOCK_CODES.includes(error?.code)) throw error;
      const waitedMs = now() - started;
      if (waitedMs >= boundMs) throw gaveUp(target, error, tries, waitedMs, boundMs);
      sleep(Math.min(pauseMs, boundMs - waitedMs));
    }
  }
}
