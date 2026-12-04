// Start at sign-in (design 6.6, D109): the system starts AIM when the user signs in, and AIM then starts hidden in the tray. Plain logic: Electron's two
// login-item calls come in as parameters, so the cases run on any machine, and nothing here loads Electron.
//
// The system's own per-user start entry, through Electron: the value `ENTRY_NAME` under
// `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (and its approval under `...\Explorer\StartupApproved\Run`, which is what Task
// Manager's "Startup apps" shows and switches). It starts the program with `--hidden`. Nothing needs an administrator.
//
// The setting follows the real state: at each start `syncAutostart` reads the entry and tells what the switch is (an entry removed by hand reads as
// off, one the user switched off with the system's own means reads as off and is left as the user made it, one that points at another program is
// replaced), and every change of the switch makes the entry follow (`setAutostart`).
import { isQuitRequest } from './quit-request.ts';

/**
 * The entry's name on Windows: the value's name under the Run key. It is the application id (the packager's `appId`, `APP_USER_MODEL_ID` in `notify.ts`; a test
 * compares them), which is the name Electron itself uses when none is given (`name` of `Settings`: "value name to write into registry. Defaults to the app's
 * AppUserModelId()"), and no other program's value can have it. The installer's uninstaller deletes the entry by this same name (`build/installer.nsh`; a test compares the two).
 */
export const ENTRY_NAME = 'io.github.hotdog-studio.aim';

/** The argument the start entry gives the program: the window is made and not shown. */
export const HIDDEN_ARGUMENT = '--hidden';

/**
 * Whether this launch is the start entry's: exactly `--hidden` as an argument (not the program's own name, the first item), wherever it is among
 * the others; an argument after a `--`, which ends the options, is data and is never read. `--quit` wins: a launch that asks the running AIM to
 * quit is not a hidden start (the same form as `isQuitRequest`).
 */
export function isHiddenStart(argv: readonly string[]): boolean {
  if (isQuitRequest(argv)) return false;
  const args = argv.slice(1);
  const end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end)).includes(HIDDEN_ARGUMENT);
}

/** What Electron's `app.setLoginItemSettings` takes of these: `path` and `args` make the entry's command line, `name` is the registry value's name. */
export interface LoginItemChange {
  openAtLogin: boolean;
  path: string;
  args: string[];
  name: string;
  /** `true` makes the entry approved again in Task Manager and the system's settings. */
  enabled?: boolean;
}

/** A registry entry of Electron's `getLoginItemSettings().launchItems`. */
export interface LaunchItem {
  name: string;
  path: string;
  args: string[];
  scope: 'user' | 'machine';
  /** `false` when the user switched the entry off in Task Manager or the system's settings. */
  enabled: boolean;
}

/** Electron's two login-item calls, as `main.ts` binds them to `app`. */
export interface LoginItems {
  set: (change: LoginItemChange) => void;
  get: (options: { path: string; args: string[] }) => { launchItems: readonly LaunchItem[] };
}

export interface AutostartDeps {
  login: LoginItems;
  /** The program the entry starts: this app's own executable (`process.execPath`). */
  program: string;
}

/** What the system holds for AIM's start entry. `current`: an entry for this program with `--hidden`, enabled. `stale`: ours, but for another program or without `--hidden`. `disabled`: switched off by the user with the system's own means. `absent`: none. */
export type EntryState = 'absent' | 'current' | 'stale' | 'disabled';

/** A Windows path as the system compares it: no quotes, one kind of separator, no case. */
const windowsPathKey = (file: string): string => file.replaceAll('"', '').replaceAll('/', '\\').toLowerCase();

const sameArguments = (found: readonly string[]): boolean => found.length === 1 && found[0] === HIDDEN_ARGUMENT;

/** The state of the entry, read from Electron's list of the user's start entries by AIM's own name. */
function windowsState(login: LoginItems, program: string): EntryState {
  const { launchItems } = login.get({ path: program, args: [HIDDEN_ARGUMENT] });
  const ours = launchItems.find((item) => item.name === ENTRY_NAME && item.scope === 'user');
  if (ours === undefined) return 'absent';
  if (!ours.enabled) return 'disabled';
  return windowsPathKey(ours.path) === windowsPathKey(program) && sameArguments(ours.args) ? 'current' : 'stale';
}

/** Runs `read` and answers its result as a promise: what it throws is a rejection, as the calls of this module always were. */
const settled = <T>(read: () => T): Promise<T> => new Promise<T>((resolve) => resolve(read()));

/** What the system holds for the start entry now. Rejects when it cannot be read (a call that fails). */
export function readAutostart(deps: AutostartDeps): Promise<EntryState> {
  return settled(() => windowsState(deps.login, deps.program));
}

/**
 * Makes the start entry exist (on) with `--hidden`, for this program, enabled, or not exist (off). Throws when the system refuses. A call that
 * does nothing without throwing is a refusal too: `setLoginItemSettings` answers nothing, so the state is read back and must be `current` (on) or
 * `absent` (off). That judgement is the same whether the registry's list holds every entry or only those for this program (an entry for another
 * program is not asked about: off removes by name, on writes by name).
 */
export function setAutostart(on: boolean, deps: AutostartDeps): Promise<void> {
  return settled(() => {
    deps.login.set({ openAtLogin: on, path: deps.program, args: [HIDDEN_ARGUMENT], name: ENTRY_NAME, ...(on ? { enabled: true } : {}) });
    const state = windowsState(deps.login, deps.program);
    if (state !== (on ? 'current' : 'absent')) throw new Error(`the system did not keep the start entry: it reads ${state} after switching it ${on ? 'on' : 'off'}`);
  });
}

/**
 * Makes the setting and the entry agree at a start, and answers what the switch really is. No entry: off. An entry for this program with
 * `--hidden`: on. An entry for another program (an older install, a zip that was moved) or without `--hidden`: replaced by one for this program,
 * on. An entry the user switched off with the system's own means: off, and the entry is left as the user made it. Throws when the state cannot
 * be read or the replacement cannot be made (nothing is changed then).
 */
export async function syncAutostart(deps: AutostartDeps): Promise<boolean> {
  const state = await readAutostart(deps);
  if (state === 'stale') await setAutostart(true, deps);
  return state === 'current' || state === 'stale';
}

/** What the shell asks of the start entry (`ShellDeps.autostart`). */
export interface AutostartControl {
  /** The start's read (`syncAutostart`): what the switch really is, or `undefined` when nothing was read and nothing is known. */
  sync: () => Promise<boolean | undefined>;
  /** A change of the switch: makes the entry follow. Rejects when the system refuses, and when it says nothing and keeps nothing (read back). */
  apply: (on: boolean) => Promise<void>;
  /** What the switch really is, read and changing nothing (an entry that is there, current or for another program, is on); `undefined` when nothing is read. */
  read: () => Promise<boolean | undefined>;
}

/** The control over the real entry. */
export function autostartControl(deps: AutostartDeps): AutostartControl {
  return {
    sync: () => syncAutostart(deps),
    apply: (on) => setAutostart(on, deps),
    read: async () => {
      const state = await readAutostart(deps);
      return state === 'current' || state === 'stale';
    },
  };
}

/** The control a launch uses (`main.ts` only calls this): the real one for a packaged app, the one that writes nothing and says why for an unpackaged run. */
export function autostartFor(input: { packaged: boolean; deps: AutostartDeps; say: (line: string) => void }): AutostartControl {
  return input.packaged ? autostartControl(input.deps) : unpackagedControl(input.say);
}

/** The reason an unpackaged run writes no entry, said once. */
export const UNPACKAGED_NOTE =
  'AIM runs unpackaged (electron . in a clone), so Start when I sign in is only stored: an entry would start Electron itself, not AIM.';

/**
 * The control of an unpackaged run (`electron .`): the program an entry would name is Electron's own, so no entry is ever written; the switch is
 * stored and nothing else happens. `say` is told why, once.
 */
export function unpackagedControl(say: (line: string) => void): AutostartControl {
  let said = false;
  return {
    sync: () => {
      if (!said) {
        said = true;
        say(UNPACKAGED_NOTE);
      }
      return Promise.resolve(undefined);
    },
    apply: () => Promise.resolve(),
    read: () => Promise.resolve(undefined),
  };
}
