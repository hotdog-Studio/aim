// `AIM.exe --quit` (the installer's way to ask a running app to quit, and to know it has). Plain logic: the lock, the release and the clock
// come in as parameters, and nothing here loads Electron.
//
// A launch with this argument that finds the single-instance lock taken is, by Electron's own hand-over, a second launch of the running
// instance, which reads the argument (`shell.secondInstance`) and quits the orderly way, as closing its window does. This launch starts
// nothing: no server, no window, no settings read or written. It waits until the lock is free and tells the installer with its exit code.
export const QUIT_ARGUMENT = '--quit';

/**
 * Exactly `--quit`, as an argument (not the program's own name, the first item), wherever it is among the others. An argument after a
 * `--`, which ends the options, is data (a file or a link handed over) and is never read.
 */
export function isQuitRequest(argv: readonly string[]): boolean {
  const args = argv.slice(1);
  const end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end)).includes(QUIT_ARGUMENT);
}

/** How long the waiting launch waits for the other instance to be gone: the running import's own 30 seconds, the supervisor's bound for the rest of the stop, and room. */
export const QUIT_WAIT_MS = 90_000;

/** The pause between two asks for the lock. */
export const QUIT_POLL_MS = 500;

export interface QuitDeps {
  /** Electron's `app.requestSingleInstanceLock()`: true when no other instance holds it (this process now does). */
  tryLock: () => boolean;
  /** Electron's `app.releaseSingleInstanceLock()`. */
  releaseLock: () => void;
  sleep: (ms: number) => Promise<void>;
  /** The clock, in milliseconds: the bound is elapsed time, so an ask for the lock that itself blocks (it notifies a busy instance) uses up the wait. */
  now: () => number;
}

/**
 * The exit code of a `--quit` launch: 0 when no AIM is running now (none was, or the one that was has gone), 1 when one is still
 * running after `QUIT_WAIT_MS`. It only asks for the lock; it has no way to end the other instance, and never ends it by force.
 */
export async function waitForOtherInstance(deps: QuitDeps): Promise<number> {
  const started = deps.now();
  if (deps.tryLock()) {
    deps.releaseLock();
    return 0;
  }
  while (deps.now() - started < QUIT_WAIT_MS) {
    // One ask after another on purpose: each pause is the time the other instance is given.
    await deps.sleep(QUIT_POLL_MS); // NOSONAR S9382: sequential by design
    if (deps.tryLock()) { // NOSONAR S9382: sequential by design
      deps.releaseLock();
      return 0;
    }
  }
  return 1;
}
