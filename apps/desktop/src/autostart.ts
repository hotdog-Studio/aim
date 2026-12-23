// Start at sign-in: the system starts AIM when the user signs in, and AIM then starts hidden in the tray. Plain logic: Electron's two
// login-item calls come in as parameters, so the cases run on any machine, and nothing here loads Electron. Linux's entry file is `autostart-linux.ts`.
//
// Windows: the system's own per-user start entry, through Electron: the value `ENTRY_NAME` under
// `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (and its approval under `...\Explorer\StartupApproved\Run`, which is what Task
// Manager's "Startup apps" shows and switches). It starts the program with `--hidden`. Nothing needs an administrator.
//
// The setting follows the real state: at each start `syncAutostart` reads the entry and tells what the switch is (an entry removed by hand reads as
// off, one the user switched off with the system's own means reads as off and is left as the user made it, one for this program that is not the
// one AIM writes is replaced once), and every change of the switch makes the entry follow (`setAutostart`).
//
// What the read can see is what Electron 45's `getLoginItemSettings` shows (`browser_win.cc`, `GetLoginItemSettingsHelper` and `GetLoginItemSettings`):
// `launchItems` lists only the Run values whose program is the `path` asked about, so an entry under AIM's name for ANOTHER program (an older install, a
// zip that was moved) is not listed, and the switch reads as off. It is not replaced at a start: there is no other read. Turning the switch on writes AIM's
// entry by name and so replaces it. `args` of a listed item are Chromium's loose arguments only: `--hidden` is a switch to its parser and is never in `args`, so
// the arguments are not compared here. Whether the entry is the one AIM writes is Electron's own test, `openAtLogin`: the Run value named by the application id
// is exactly the command line Electron formats for `path` and `args`.
import type { DesktopPlatform } from './paths.ts';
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
  /** The loose arguments of the command line: a switch such as `--hidden` is not among them. */
  args: string[];
  scope: 'user' | 'machine';
  /** `false` when the user switched the entry off in Task Manager or the system's settings. */
  enabled: boolean;
}

/** What `app.getLoginItemSettings({ path, args })` answers, of what AIM reads. */
export interface LoginItemSettings {
  /** Electron's own test: the Run value named by the application id is exactly the command line it formats for `path` and `args`. */
  openAtLogin: boolean;
  /** Only the Run values whose program is `path` (no quotes, no case), with Chromium's loose arguments. */
  launchItems: readonly LaunchItem[];
}

/** Electron's two login-item calls, as `main.ts` binds them to `app`. */
export interface LoginItems {
  set: (change: LoginItemChange) => void;
  get: (options: { path: string; args: string[] }) => LoginItemSettings;
}

export interface AutostartDeps {
  login: LoginItems;
  /** The program the entry starts: this app's own executable (`process.execPath`). */
  program: string;
}

/**
 * What the system holds for AIM's start entry. `current`: Electron says the entry is the one AIM writes for this program (`openAtLogin`), enabled. `stale`: an entry of ours
 * for this program (it is listed) that is not that one (other arguments, no `--hidden`, other quoting or case). `disabled`: ours for this program, switched off by the user
 * with the system's own means. `absent`: none for this program (an entry under our name for another program is not listed, so it reads as this).
 */
export type EntryState = 'absent' | 'current' | 'stale' | 'disabled';

/** The state of the entry: the list of Electron's `launchItems` says whether there is one of ours for this program and whether it is enabled, `openAtLogin` whether it is the one AIM writes. */
function windowsState(login: LoginItems, program: string): EntryState {
  const { launchItems, openAtLogin } = login.get({ path: program, args: [HIDDEN_ARGUMENT] });
  const ours = launchItems.find((item) => item.name === ENTRY_NAME && item.scope === 'user');
  if (ours === undefined) return 'absent';
  if (!ours.enabled) return 'disabled';
  return openAtLogin ? 'current' : 'stale';
}

/** Runs `read` and answers its result as a promise: what it throws is a rejection, as the calls of this module always were. */
const settled = <T>(read: () => T): Promise<T> => Promise.resolve().then(read);

/** What the system holds for the start entry now. Rejects when it cannot be read (a call that fails). */
export function readAutostart(deps: AutostartDeps): Promise<EntryState> {
  return settled(() => windowsState(deps.login, deps.program));
}

/**
 * Makes the start entry exist (on) with `--hidden`, for this program, enabled, or not exist (off). Throws when the system refuses. A call that
 * does nothing without throwing is a refusal too: `setLoginItemSettings` answers nothing, so the state is read back and must be `current` (on) or
 * `absent` (off). An entry under our name for another program is not asked about: off removes by name, on writes by name.
 */
export function setAutostart(on: boolean, deps: AutostartDeps): Promise<void> {
  return settled(() => {
    deps.login.set({ openAtLogin: on, path: deps.program, args: [HIDDEN_ARGUMENT], name: ENTRY_NAME, ...(on ? { enabled: true } : {}) });
    const state = windowsState(deps.login, deps.program);
    if (state !== (on ? 'current' : 'absent')) throw new Error(`the system did not keep the start entry: it reads ${state} after switching it ${on ? 'on' : 'off'}`);
  });
}

/**
 * Makes the setting and the entry agree at a start, and answers what the switch really is. No entry for this program: off (an entry under our
 * name for another program, an older install or a zip that was moved, is not seen and is not touched; turning the switch on replaces it). The
 * entry AIM writes, enabled: on, and nothing is written. An entry of ours for this program that is not that one (other arguments, no `--hidden`,
 * other quoting or case): replaced once, and read back as the one AIM writes; on. An entry the user switched off with the system's own means: off,
 * and the entry is left as the user made it. Throws when the state cannot be read or the replacement cannot be made or kept.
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
  /** What the switch really is, read and changing nothing (an entry of ours for this program that is enabled, whatever its arguments, is on); `undefined` when nothing is read. */
  read: () => Promise<boolean | undefined>;
  /**
   * The AppImage was renamed (an update installed it under a new name): the entry is written again for `appImage`, at once and synchronously, only when it is there, is AIM's own
   * and is switched on. Throws when it cannot be written. Absent for a system that has no AppImage.
   */
  repoint?: (appImage: string) => void;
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

/**
 * The control a launch uses (`main.ts` only calls this). Windows: the real one for a packaged app, the one that writes nothing and says why for an unpackaged run. Linux:
 * the control over the entry file for a packaged AppImage (`appImage` is `$APPIMAGE`, an absolute path, and `linux` builds the control for it; the entry names that file
 * and never the program that runs, which sits inside the AppImage's mount), else the one that writes nothing and says why: an unpackaged run and a launch with no
 * AppImage each get their own true reason.
 */
export function autostartFor(input: {
  platform: DesktopPlatform;
  packaged: boolean;
  deps: AutostartDeps;
  appImage: string | undefined;
  linux: (appImage: string) => AutostartControl;
  say: (line: string) => void;
}): AutostartControl {
  if (!input.packaged) return unpackagedControl(input.say);
  if (input.platform === 'win32') return autostartControl(input.deps);
  const { appImage } = input;
  return appImage !== undefined && appImage.startsWith('/') ? input.linux(appImage) : unpackagedControl(input.say, NO_APPIMAGE_NOTE);
}

/** The reason an unpackaged run writes no entry, said once. */
export const UNPACKAGED_NOTE =
  'AIM runs unpackaged (electron . in a clone), so Start when I sign in is only stored: an entry would start Electron itself, not AIM.';

/** The reason a Linux launch that is not an AppImage writes no entry, said once: the entry names the AppImage file, which a launch from anything else does not have. */
export const NO_APPIMAGE_NOTE =
  'AIM was not started from an AppImage, so Start when I sign in is only stored: the entry names the AppImage file and there is none.';

/**
 * The control of a launch that can write no entry: an unpackaged run (`electron .`), where the program an entry would name is Electron's own, or a Linux launch with no
 * AppImage (`note` says which). No entry is ever written; the switch is stored and nothing else happens. `say` is told why, once.
 */
export function unpackagedControl(say: (line: string) => void, note = UNPACKAGED_NOTE): AutostartControl {
  let said = false;
  return {
    sync: () => {
      if (!said) {
        said = true;
        say(note);
      }
      return Promise.resolve(undefined);
    },
    apply: () => Promise.resolve(),
    read: () => Promise.resolve(undefined),
  };
}
