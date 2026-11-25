// The start's worker takes the config folder's lock, or its supervisor ends because it could not (design 6.2). The web is healthy once the database is migrated, long before the worker
// has taken the lock: on a PC that is slow, or when the previous run's worker is still stopping and holds the lock, the web of a new start can answer its health route and give its
// proof, and the window go to `running`, while the worker is still on its way to being refused ("AIM is already running", exit code 3). The supervisor then stops the web and ends, and a
// shell that is already `running` can only say "AIM stopped unexpectedly (exit code 3)" (the app smoke's red of 2026-11-25).
//
// So the shell does not go on to the proof and the page until the lock has changed hands: the lock's token (every acquisition writes a token of its own) is not the one that was there before
// this start, which means the start's worker holds the folder and cannot be refused any more; or the supervisor has ended, which the shell then reads as it reads any end of a start (an
// exit code 3 is the wait for the previous run); or the bound has run out and the start goes on as it always did. Plain logic: the lock's reader, the pause and the supervisor's end
// come in as parameters, and nothing here loads Electron.

/**
 * How long the shell waits for the worker to take the lock. The worker takes it before it opens the database and before any tool is started, a second or two after the supervisor starts it;
 * this is the room for a PC that is as slow as the 2-core build agent and for a previous run that releases the lock late. After it the start goes on, as before.
 */
export const WORKER_LOCK_WAIT_MS = 60_000;

/** The pause between two looks at the lock. */
export const WORKER_LOCK_POLL_MS = 100;

/** How the wait ended: the lock has a token that is not the old one; the supervisor ended first; the bound ran out; or the start is not the live one any more. */
export type WorkerLockOutcome = 'taken' | 'exited' | 'timeout' | 'stopped';

export interface WorkerLockDeps {
  /** The lock's token before this start began (none when there was no lock, or it could not be read). */
  before: string | undefined;
  /** The lock's token now; undefined when there is no lock. A read that fails counts as no token. */
  read: () => Promise<string | undefined>;
  /** A pause that rejects when `signal` aborts (the real clock's does). */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Settles when the supervisor has exited. */
  exited: Promise<unknown>;
  /** This start is still the one under way (no stop, no start again). */
  live: () => boolean;
  waitMs?: number;
  pollMs?: number;
}

async function look(deps: WorkerLockDeps, signal: AbortSignal): Promise<WorkerLockOutcome> {
  const waitMs = deps.waitMs ?? WORKER_LOCK_WAIT_MS;
  const pollMs = deps.pollMs ?? WORKER_LOCK_POLL_MS;
  for (let waited = 0; waited <= waitMs; waited += pollMs) {
    if (!deps.live()) return 'stopped';
    const token = await deps.read().catch(() => undefined); // NOSONAR S9382: each look follows the last pause
    if (token !== undefined && token !== deps.before) return 'taken';
    try {
      await deps.sleep(pollMs, signal); // NOSONAR S9382: the pause between two looks
    } catch {
      return 'stopped';
    }
  }
  return 'timeout';
}

/** Waits until the lock has a token that is not the old one, the supervisor has exited, the bound has run out, or the start is no longer the live one. */
export async function waitForWorkerLock(deps: WorkerLockDeps): Promise<WorkerLockOutcome> {
  const stop = new AbortController();
  const ended = deps.exited.then((): WorkerLockOutcome => 'exited');
  try {
    return await Promise.race([ended, look(deps, stop.signal)]);
  } finally {
    stop.abort();
  }
}
