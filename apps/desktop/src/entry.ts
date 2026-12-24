// How the shell begins: what `main.ts` does the moment Electron loads it, decided here so a test runs every path on fakes.
// Plain logic: Electron's folders, message box and exit, the file system and the shell's own start all come in as parameters, and nothing
// here loads Electron.
//
// Two launches. A normal one makes the folder Electron keeps the window's storage in, tells Electron about it, and runs the shell; if any of
// that fails a message box says why and the app exits with 1. `AIM.exe --quit` (the installer's) shows NOTHING, whatever happens, and always
// ends with exit code 0 or 1: it makes the same folder (the single-instance lock's name follows it), waits for the running app to be gone,
// and exits with what the wait says; any failure on the way is exit code 1.
//
// A launch an update makes. The updater installs the new AIM after the old one has stopped, and the new one may start while the old process is still ending: with
// `AIM_UPDATE_RESTART_PID` set (the old process's id) the launch waits for that process to be gone (`RESTART_WAIT_MS` at most), then removes the variable so the
// server never inherits it. The updater's AppImage install on a quit runs the new AppImage once, with `APPIMAGE_EXIT_AFTER_INSTALL=true`, and waits for it to end: that
// launch has nothing to do and ends at once, so no second AIM starts while the first waits. The Windows installer starts the new AIM with `--updated` after an update: it is a normal
// start, and the log says who started it.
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
  /** The launch's environment (`process.env`): the two variables of an update are read, and the restart one removed. */
  env: NodeJS.ProcessEnv;
  /** This process's id: it is never waited for. */
  pid: number;
  /** Whether process `pid` still lives. May throw: that counts as gone. */
  processAlive: (pid: number) => boolean;
  /** A pause of `ms` milliseconds. */
  sleep: (ms: number) => Promise<void>;
  /** The clock in milliseconds, for the bound of the wait. */
  now: () => number;
  /** Says one line in AIM's log (the log file is made later, so `main.ts` keeps the line until it exists). */
  note: (line: string) => void;
}

/** How long a launch an update made waits for the old AIM to be gone, and how often it looks. */
export const RESTART_WAIT_MS = 30_000;
export const RESTART_POLL_MS = 200;

/** The variable the updater's own run of the new AppImage carries, which ends the launch. */
const EXIT_AFTER_INSTALL = 'APPIMAGE_EXIT_AFTER_INSTALL';
/** The variable that names the process of the old AIM. */
export const RESTART_PID_VARIABLE = 'AIM_UPDATE_RESTART_PID';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Does `action`, and says nothing when it fails: a box or an exit that fails has nothing left to tell. */
function attempt(action: () => void): void {
  try {
    action();
  } catch {
    // Nothing more can be done.
  }
}

/** The process id the variable holds: a whole number above zero written as digits only; undefined for anything else. */
function processIdOf(value: string | undefined): number | undefined {
  const text = value?.trim() ?? '';
  const pid = /^\d+$/.test(text) ? Number(text) : 0;
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Whether process `pid` is gone; a look that fails is not a reason to hold the launch back. */
function isGone(pid: number, deps: EntryDeps): boolean {
  try {
    return !deps.processAlive(pid);
  } catch {
    return true;
  }
}

/** Waits until process `pid` is gone: true when it is, false when `RESTART_WAIT_MS` have passed. */
function waitUntilGone(pid: number, deps: EntryDeps): Promise<boolean> {
  const started = deps.now();
  const look = async (): Promise<boolean> => {
    if (isGone(pid, deps)) return true;
    if (deps.now() - started >= RESTART_WAIT_MS) return false;
    await deps.sleep(RESTART_POLL_MS);
    return look();
  };
  return look();
}

/** The wait of a launch an update made, with its lines in the log; then the variable is removed whatever happened. Never rejects. */
async function waitForOldAim(pid: number, deps: EntryDeps): Promise<void> {
  const started = deps.now();
  try {
    if (!isGone(pid, deps)) deps.note(`aim: update: waiting for the old AIM (process ${pid}) to end before starting`);
    const gone = await waitUntilGone(pid, deps);
    deps.note(gone ? `aim: update: the old AIM is gone after ${Math.round(deps.now() - started)} ms; starting` : `aim: update: the old AIM (process ${pid}) was still running after ${RESTART_WAIT_MS / 1000} s; starting anyway`);
  } catch {
    // A pause that fails is not a reason to hold the launch back.
  }
}

/** The argument the installer adds when it starts AIM after an update. */
const UPDATED_ARGUMENT = '--updated';

/** Whether the command line holds exactly `--updated` as an option: the program's own name and what follows a `--` (data) are not read. */
function startedAfterUpdate(argv: readonly string[]): boolean {
  const args = argv.slice(1);
  const end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end)).includes(UPDATED_ARGUMENT);
}

export function enter(deps: EntryDeps): void {
  if (deps.env[EXIT_AFTER_INSTALL] === 'true') {
    attempt(() => deps.exit(0));
    return;
  }
  if (startedAfterUpdate(deps.argv)) attempt(() => deps.note('aim: update: started by the installer after an update'));
  const value = deps.env[RESTART_PID_VARIABLE];
  if (value === undefined) {
    begin(deps);
    return;
  }
  // The server and everything it starts must not inherit it.
  delete deps.env[RESTART_PID_VARIABLE];
  const pid = processIdOf(value);
  if (pid === undefined || pid === deps.pid) {
    begin(deps);
    return;
  }
  void waitForOldAim(pid, deps).then(() => begin(deps));
}

/** The launch itself: the plan, the folders, then the shell (or the wait of a `--quit` launch). */
function begin(deps: EntryDeps): void {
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
