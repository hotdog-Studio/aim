// Start at sign-in (design 6.6, D109): the system starts AIM when the user signs in, and AIM then starts hidden in the tray. Plain logic: Electron's two
// login-item calls, the file system, the environment and the platform come in as parameters, so both systems' cases run on one machine, and nothing
// here loads Electron.
//
//   Windows  the system's own per-user start entry, through Electron: the value `ENTRY_NAME` under
//            `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (and its approval under `...\Explorer\StartupApproved\Run`, which is what Task
//            Manager's "Startup apps" shows and switches). It starts the program with `--hidden`. Nothing needs an administrator.
//   Linux    one desktop file, `<config home>/autostart/aim.desktop`, whose `Exec` starts the program with `--hidden`.
//
// The setting follows the real state: at each start `syncAutostart` reads the entry and tells what the switch is (an entry removed by hand reads as
// off, one the user switched off with the system's own means reads as off and is left as the user made it, one that points at another program is
// replaced), and every change of the switch makes the entry follow (`setAutostart`).
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { pathOf } from './paths.ts';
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

/** The Linux file's name inside `autostart`. */
export const DESKTOP_FILE_NAME = 'aim.desktop';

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

/** What Electron's `app.setLoginItemSettings` takes of these (Windows): `path` and `args` make the entry's command line, `name` is the registry value's name. */
export interface LoginItemChange {
  openAtLogin: boolean;
  path: string;
  args: string[];
  name: string;
  /** `true` makes the entry approved again in Task Manager and the system's settings. */
  enabled?: boolean;
}

/** A registry entry of Electron's `getLoginItemSettings().launchItems` (Windows). */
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

/** The file system calls the Linux entry uses. `readFile` answers `undefined` for a file that is not there and throws for any other failure. */
export interface AutostartFs {
  readFile: (file: string) => Promise<string | undefined>;
  writeFile: (file: string, text: string) => Promise<void>;
  mkdir: (folder: string) => Promise<void>;
  /** Removes a file; nothing, and no error, when it is not there. */
  rm: (file: string) => Promise<void>;
}

/** The real file system. */
export const nodeFs: AutostartFs = {
  readFile: async (file) => {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  },
  writeFile: (file, text) => writeFile(file, text, 'utf8'),
  mkdir: async (folder) => {
    await mkdir(folder, { recursive: true });
  },
  rm: (file) => rm(file, { force: true }),
};

export interface AutostartDeps {
  login: LoginItems;
  fs: AutostartFs;
  /** The shell's environment (`XDG_CONFIG_HOME`, `HOME`). */
  env: NodeJS.ProcessEnv;
  /** The user's home folder as the system names it (Electron's `app.getPath('home')`): stands in for `HOME` when the environment has none. */
  home: string;
  /** The program the entry starts: this app's own executable (`process.execPath`). */
  program: string;
}

/** What the system holds for AIM's start entry. `current`: an entry for this program with `--hidden`, enabled. `stale`: ours, but for another program or without `--hidden`. `disabled`: switched off by the user with the system's own means. `absent`: none. */
export type EntryState = 'absent' | 'current' | 'stale' | 'disabled';

/** A variable's value when it is set and not empty. */
const given = (value: string | undefined): string | undefined => (value === undefined || value === '' ? undefined : value);

/**
 * The Linux file: `autostart/aim.desktop` in the config home, which is `XDG_CONFIG_HOME` when it is set to an absolute path and `~/.config`
 * otherwise (the Desktop Entry autostart rule of the XDG base directories). Built as a Linux path on any machine; throws when there is no home.
 */
export function desktopFilePath(env: NodeJS.ProcessEnv, home: string): string {
  const p = pathOf('linux');
  const xdg = given(env.XDG_CONFIG_HOME);
  const base = given(env.HOME) ?? given(home);
  if (xdg !== undefined && p.isAbsolute(xdg)) return p.join(xdg, 'autostart', DESKTOP_FILE_NAME);
  if (base === undefined) throw new Error('AIM cannot find the user\'s home folder to keep its start entry in');
  return p.join(base, '.config', 'autostart', DESKTOP_FILE_NAME);
}

/** The Desktop Entry Specification's string escapes ("Basic format of the file"): a backslash, a new line, a tab and a carriage return. */
function stringEscape(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', String.raw`\n`).replaceAll('\t', String.raw`\t`).replaceAll('\r', String.raw`\r`);
}

/**
 * The program as the specification's "The Exec key" writes it: in double quotes, with `"`, a backquote, `$` and a backslash each escaped by a
 * backslash inside them, and a literal `%` doubled (a lone `%` starts a field code); then, because that backslash is itself a character of a
 * string value, the general string escapes are applied to the whole (so one literal backslash in the path is four in the file).
 */
export function execValue(program: string): string {
  const escaped = program.replaceAll(/["`$\\]/g, (character) => `\\${character}`).replaceAll('%', '%%');
  const quoted = `"${escaped}"`;
  return `${stringEscape(quoted)} ${HIDDEN_ARGUMENT}`;
}

/** The Linux file's whole text, written with LF line ends. `TryExec` lets a desktop skip the entry once AIM has been removed. */
export function desktopFileText(program: string): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=AIM',
    `Exec=${execValue(program)}`,
    `TryExec=${stringEscape(program)}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

/** The keys of the `[Desktop Entry]` group of a desktop file (the first of each key; comments and other groups are ignored). */
function entryKeys(text: string): Map<string, string> | undefined {
  const keys = new Map<string, string>();
  let inEntry = false;
  let found = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inEntry = line === '[Desktop Entry]';
      found ||= inEntry;
      continue;
    }
    const at = line.indexOf('=');
    if (!inEntry || line.startsWith('#') || at < 1) continue;
    const key = line.slice(0, at).trim();
    if (!keys.has(key)) keys.set(key, line.slice(at + 1).trim());
  }
  return found ? keys : undefined;
}

/** The state of the Linux file: `Hidden=true` and `X-GNOME-Autostart-enabled=false` are how a desktop (and its settings tool) switches an entry off. */
function linuxState(text: string | undefined, program: string): EntryState {
  if (text === undefined) return 'absent';
  const keys = entryKeys(text);
  if (keys === undefined) return 'stale';
  if (keys.get('Hidden') === 'true' || keys.get('X-GNOME-Autostart-enabled') === 'false') return 'disabled';
  return keys.get('Exec') === execValue(program) ? 'current' : 'stale';
}

/** A Windows path as the system compares it: no quotes, one kind of separator, no case. */
const windowsPathKey = (file: string): string => file.replaceAll('"', '').replaceAll('/', '\\').toLowerCase();

const sameArguments = (found: readonly string[]): boolean => found.length === 1 && found[0] === HIDDEN_ARGUMENT;

/** The state of the Windows entry, read from Electron's list of the user's start entries by AIM's own name. */
function windowsState(login: LoginItems, program: string): EntryState {
  const { launchItems } = login.get({ path: program, args: [HIDDEN_ARGUMENT] });
  const ours = launchItems.find((item) => item.name === ENTRY_NAME && item.scope === 'user');
  if (ours === undefined) return 'absent';
  if (!ours.enabled) return 'disabled';
  return windowsPathKey(ours.path) === windowsPathKey(program) && sameArguments(ours.args) ? 'current' : 'stale';
}

/** What the system holds for the start entry now. Throws when it cannot be read (a call that fails, a file that cannot be read). */
export async function readAutostart(platform: DesktopPlatform, deps: AutostartDeps): Promise<EntryState> {
  if (platform === 'win32') return windowsState(deps.login, deps.program);
  return linuxState(await deps.fs.readFile(desktopFilePath(deps.env, deps.home)), deps.program);
}

/**
 * Makes the start entry exist (on) with `--hidden`, for this program, enabled, or not exist (off). Throws when the system refuses. On Windows a call that
 * does nothing without throwing is a refusal too: `setLoginItemSettings` answers nothing, so the state is read back and must be `current` (on) or
 * `absent` (off). That judgement is the same whether the registry's list holds every entry or only those for this program (an entry for another
 * program is not asked about: off removes by name, on writes by name).
 */
export async function setAutostart(on: boolean, platform: DesktopPlatform, deps: AutostartDeps): Promise<void> {
  if (platform === 'win32') {
    deps.login.set({ openAtLogin: on, path: deps.program, args: [HIDDEN_ARGUMENT], name: ENTRY_NAME, ...(on ? { enabled: true } : {}) });
    const state = windowsState(deps.login, deps.program);
    if (state !== (on ? 'current' : 'absent')) throw new Error(`the system did not keep the start entry: it reads ${state} after switching it ${on ? 'on' : 'off'}`);
    return;
  }
  const file = desktopFilePath(deps.env, deps.home);
  if (on) {
    await deps.fs.mkdir(pathOf('linux').dirname(file));
    await deps.fs.writeFile(file, desktopFileText(deps.program));
  } else {
    await deps.fs.rm(file);
  }
}

/**
 * Makes the setting and the entry agree at a start, and answers what the switch really is. No entry: off. An entry for this program with
 * `--hidden`: on. An entry for another program (an older install, a zip that was moved) or without `--hidden`: replaced by one for this program,
 * on. An entry the user switched off with the system's own means: off, and the entry is left as the user made it. Throws when the state cannot
 * be read or the replacement cannot be made (nothing is changed then).
 */
export async function syncAutostart(platform: DesktopPlatform, deps: AutostartDeps): Promise<boolean> {
  const state = await readAutostart(platform, deps);
  if (state === 'stale') await setAutostart(true, platform, deps);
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

/** The control over the real entry for `platform`. */
export function autostartControl(platform: DesktopPlatform, deps: AutostartDeps): AutostartControl {
  return {
    sync: () => syncAutostart(platform, deps),
    apply: (on) => setAutostart(on, platform, deps),
    read: async () => {
      const state = await readAutostart(platform, deps);
      return state === 'current' || state === 'stale';
    },
  };
}

/** The control a launch uses (`main.ts` only calls this): the real one for a packaged app, the one that writes nothing and says why for an unpackaged run. */
export function autostartFor(input: { packaged: boolean; platform: DesktopPlatform; deps: AutostartDeps; say: (line: string) => void }): AutostartControl {
  return input.packaged ? autostartControl(input.platform, input.deps) : unpackagedControl(input.say);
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
