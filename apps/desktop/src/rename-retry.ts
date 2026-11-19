// The shell's own copy of the worker's rename retry (apps/worker/src/fsutil.ts, `renameRetry`; design 5.3). The shell has no runtime
// dependency and cannot import the worker, so the codes and the waits are written here, and rename-retry.test.ts compares them with
// the worker's. On Windows a rename of a finished file into place, and a read of a file just written, can be refused for a moment while an
// antivirus scanner, the search indexer or a sync tool holds the file; every such site in AIM retries instead of failing. This is the one
// file of the shell that calls the file system's rename (`apps/worker/src/rename-sites.test.ts` allows it by name).
import { rename } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

/** The waits before each retry of a refused call: six retries, about one second in all. Equal to the worker's. */
export const RENAME_RETRY_WAITS_MS: readonly number[] = [20, 40, 80, 160, 320, 400];

/** What the file system answers while a scanner, the indexer or a sync tool still holds a file for a moment. Equal to the worker's. */
export const RENAME_RETRY_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** The real wait. */
export const waitFor = (ms: number): Promise<void> => sleep(ms);

/** The file system's rename, once: the one place the shell calls it. */
export const renameOnce = (from: string, to: string): Promise<void> => rename(from, to);

/** The seams of {@link renameRetry}: a test replaces both to refuse the rename and to skip the waits. */
export interface RenameRetryDeps {
  rename?: (from: string, to: string) => Promise<void>;
  wait?: (ms: number) => Promise<void>;
}

/**
 * Runs `attempt`, and again after each refusal with EPERM, EBUSY or EACCES, waiting 20, 40, 80, 160, 320 and 400 ms (six retries); any
 * other error surfaces at once, and after the sixth retry the original error does.
 */
export async function retryRefused<T>(attempt: () => Promise<T>, wait: (ms: number) => Promise<void> = waitFor): Promise<T> {
  for (let retry = 0; ; retry += 1) {
    try {
      return await attempt(); // NOSONAR S9382: each retry follows the refusal before it
    } catch (error) {
      const pause = RENAME_RETRY_WAITS_MS[retry];
      const code = (error as NodeJS.ErrnoException).code;
      if (pause === undefined || code === undefined || !RENAME_RETRY_CODES.has(code)) throw error;
      await wait(pause); // NOSONAR S9382: the wait before the next attempt
    }
  }
}

/** `rename(from, to)` that retries a refusal as {@link retryRefused} says. For a FINISHED file renamed into place only. */
export async function renameRetry(from: string, to: string, deps: RenameRetryDeps = {}): Promise<void> {
  const move = deps.rename ?? renameOnce;
  await retryRefused(() => move(from, to), deps.wait);
}
