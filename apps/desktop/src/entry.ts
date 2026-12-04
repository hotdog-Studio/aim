// How the shell begins (design 6.1, 6.2): what `main.ts` does the moment Electron loads it, decided here so a test runs every path on fakes.
// Plain logic: Electron's folders, message box and exit, the file system and the shell's own start all come in as parameters, and nothing
// here loads Electron.
//
// Two launches. A normal one makes the folder Electron keeps the window's storage in, tells Electron about it, and runs the shell; if any of
// that fails a message box says why and the app exits with 1. `AIM.exe --quit` (the installer's) shows NOTHING, whatever happens, and always
// ends with exit code 0 or 1: it makes the same folder (the single-instance lock's name follows it), waits for the running app to be gone,
// and exits with what the wait says; any failure on the way is exit code 1.
import type { BootPlan, LaunchMode } from './boot.ts';
import { isQuitRequest } from './quit-request.ts';

export interface EntryDeps {
  /** The command line (`process.argv`). */
  argv: readonly string[];
  /** `planBoot` on what Electron knows. May throw (a folder Electron cannot name). */
  makePlan: () => BootPlan;
  /** Makes a folder with its parents; nothing when it is there (`mkdirSync` with `recursive`). */
  makeFolder: (folder: string) => void;
  /** Electron's `app.setPath`, which throws for a folder that does not exist. */
  setPath: (name: string, folder: string) => void;
  /** A native message box (`dialog.showErrorBox`). Never used by a `--quit` launch. */
  showError: (message: string) => void;
  /** Electron's `app.exit`. */
  exit: (code: number) => void;
  /** `waitForOtherInstance` on Electron's lock and the plan's config folder: resolves 0 or 1. */
  waitForQuit: (plan: Extract<BootPlan, { ok: true }>) => Promise<number>;
  /** Builds the shell and starts it (registers Electron's events and waits for `ready`). */
  runShell: (plan: Extract<BootPlan, { ok: true }>) => void;
  /**
   * Smoke mode only (absent otherwise): says in one line why this launch cannot go on, and which launch it is. Called before the message box, which waits for a click,
   * and before the exit, so the line is out first; it must be written whole before it returns.
   */
  smokeFailed?: (mode: LaunchMode, message: string) => void;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Does `action`, and says nothing when it fails: a box or an exit that fails has nothing left to tell. */
function attempt(action: () => void): void {
  try {
    action();
  } catch {
    // Nothing more can be done.
  }
}

export function enter(deps: EntryDeps): void {
  let plan: BootPlan;
  try {
    plan = deps.makePlan();
  } catch (error) {
    // Even a plan that cannot be made has a mode: it is the command line's.
    plan = { ok: false, mode: isQuitRequest(deps.argv) ? 'quit' : 'run', message: messageOf(error) };
  }
  const { mode } = plan;
  /**
   * A launch that cannot go on: a normal one says why in a message box; a `--quit` one shows nothing. Both exit with 1. In smoke mode (and only then) the reason is also
   * one line of smoke mode's own, first of all: the box waits for a click, and the exit ends the process.
   */
  const fail = (message: string): void => {
    attempt(() => deps.smokeFailed?.(mode, message));
    if (mode === 'run') attempt(() => deps.showError(message));
    attempt(() => deps.exit(1));
  };

  if (!plan.ok) {
    fail(plan.message);
    return;
  }
  try {
    // Electron's setPath throws for a folder that is not there, which is the case on a machine where AIM has never run.
    for (const [name, folder] of Object.entries(plan.electronPaths)) {
      deps.makeFolder(folder);
      deps.setPath(name, folder);
    }
  } catch (error) {
    fail(`AIM could not prepare the folder for its window: ${messageOf(error)}`);
    return;
  }
  if (mode === 'quit') {
    // The wait is exactly 0 or 1 for the installer, whatever it returns or throws.
    const exitWith = (code: number): void => attempt(() => deps.exit(code === 0 ? 0 : 1));
    const ready = plan;
    void Promise.resolve()
      .then(() => deps.waitForQuit(ready))
      .then(
        (code) => {
          // An answer other than 0 is the wait running out (or its looks at the lock and the program list failing, which count as "still running"): in smoke mode the launch says so.
          if (code !== 0) attempt(() => deps.smokeFailed?.(mode, 'a running AIM did not go away within the wait (or its look at the lock or the program list failed)'));
          exitWith(code);
        },
        (error: unknown) => {
          // The wait itself failed (the lock could not be asked): the answer is 1, and in smoke mode the reason comes first.
          attempt(() => deps.smokeFailed?.(mode, `the wait for a running AIM failed: ${messageOf(error)}`));
          exitWith(1);
        },
      );
    return;
  }
  try {
    deps.runShell(plan);
  } catch (error) {
    fail(`AIM could not start: ${messageOf(error)}`);
  }
}
