// `AIM.exe --quit` (the installer's way to ask a running app to quit, and to know it has). Plain logic: the lock, the release and the clock
// come in as parameters, and nothing here loads Electron.
//
// A launch with this argument that finds the single-instance lock taken is, by Electron's own hand-over, a second launch of the running
// instance, which reads the argument (`shell.secondInstance`) and quits the orderly way, as closing its window does. This launch starts
// nothing: no server, no window, no settings read or written. It waits until the lock is free AND the config folder's lock is free AND no program runs from the install's
// server folder (the server of the run that is ending holds its files, the install folder's among them, until it has ended) and tells the installer with its exit code.
//
// How long it waits (D156): AIM finishes the file it is copying before it quits, however long that takes, so a launch that waits for it waits as long as the stopping AIM says it is finishing a
// file (the mark of `finishing-mark.ts`), and keeps `QUIT_WAIT_MS` from the last time it said so (or from the start, when it never did). `--quit --bounded` (the silent installer's) never waits
// longer than `QUIT_WAIT_MS`: a run nobody watches does not wait without end.
export const QUIT_ARGUMENT = '--quit';

/** The argument that keeps the wait to `QUIT_WAIT_MS` whatever the running AIM is doing; read only together with `--quit`. */
export const BOUNDED_ARGUMENT = '--bounded';

/**
 * Exactly `--quit`, as an argument (not the program's own name, the first item), wherever it is among the others. An argument after a
 * `--`, which ends the options, is data (a file or a link handed over) and is never read.
 */
export function isQuitRequest(argv: readonly string[]): boolean {
  return optionsOf(argv).includes(QUIT_ARGUMENT);
}

/** `--quit` with `--bounded`: the wait never goes past `QUIT_WAIT_MS`. */
export function isBoundedQuit(argv: readonly string[]): boolean {
  const options = optionsOf(argv);
  return options.includes(QUIT_ARGUMENT) && options.includes(BOUNDED_ARGUMENT);
}

/** The arguments, without the program's own name and without what follows a `--`. */
function optionsOf(argv: readonly string[]): readonly string[] {
  const args = argv.slice(1);
  const end = args.indexOf('--');
  return end === -1 ? args : args.slice(0, end);
}

/** How long the waiting launch waits for the other instance to be gone when AIM is not finishing a file: the supervisor's bound for a stop, and room. */
export const QUIT_WAIT_MS = 90_000;

/** The pause between two asks for the lock. */
export const QUIT_POLL_MS = 500;

export interface QuitDeps {
  /** Electron's `app.requestSingleInstanceLock()`: true when no other instance holds it (this process now does). */
  tryLock: () => boolean;
  /** Electron's `app.releaseSingleInstanceLock()`. */
  releaseLock: () => void;
  /** Whether a live AIM holds the config folder's lock (the port module's `lockIsHeld`): the server of the instance that is quitting, which outlives its window. */
  configLockHeld: () => Promise<boolean>;
  /** Whether any program still runs from this install's `resources/aim` folder (`install-programs.ts`): the supervisor ends the web and lets the helper's job go after the worker has released the lock, and an installer in that gap meets files in use. A listing that fails counts as running. */
  programsRunning: () => Promise<boolean>;
  /** Whether the running AIM says it is finishing a file (`finishing-mark.ts`). Never asked for a bounded wait; a rejection counts as no. */
  finishing: () => Promise<boolean>;
  /** `--bounded`: the wait never goes past `QUIT_WAIT_MS`. */
  bounded: boolean;
  sleep: (ms: number) => Promise<void>;
  /** The clock, in milliseconds: the bound is elapsed time, so an ask for the lock that itself blocks (it notifies a busy instance) uses up the wait. */
  now: () => number;
}

/**
 * The exit code of a `--quit` launch: 0 when no AIM is running now (none was, or the one that was has gone), 1 when one is still
 * running `QUIT_WAIT_MS` after the start, or after the last time it said it was finishing a file (never, for a bounded wait: then `QUIT_WAIT_MS` from the start). No AIM is running when BOTH the single-instance lock is free (the shell has gone) AND the config folder's lock is free (the server has gone:
 * it outlives the window by the supervisor's stop, and holds its files until then, so an installer that ran in that gap would meet open files). It only asks; it has no way to
 * end the other instance, and never ends it by force.
 */
export async function waitForOtherInstance(deps: QuitDeps): Promise<number> {
  let started = deps.now();
  if (await bothFree(deps)) return 0;
  while (deps.now() - started < QUIT_WAIT_MS) {
    // One ask after another on purpose: each pause is the time the other instance is given.
    await deps.sleep(QUIT_POLL_MS); // NOSONAR S9382: sequential by design
    if (await bothFree(deps)) return 0; // NOSONAR S9382: sequential by design
    if (!deps.bounded && (await isFinishing(deps))) started = deps.now(); // NOSONAR S9382: sequential by design
  }
  return 1;
}

/** Whether the running AIM says it is finishing a file; a look that fails is a no. */
async function isFinishing(deps: QuitDeps): Promise<boolean> {
  try {
    return await deps.finishing();
  } catch {
    return false;
  }
}

/**
 * True when the single-instance lock was taken (and is given back at once: nothing is held while the wait sleeps) and the config folder's lock is free. A look at the config lock
 * that fails is not a lock that is free.
 */
async function bothFree(deps: QuitDeps): Promise<boolean> {
  if (!deps.tryLock()) return false;
  try {
    return !(await deps.configLockHeld()) && !(await deps.programsRunning());
  } catch {
    return false;
  } finally {
    deps.releaseLock();
  }
}
