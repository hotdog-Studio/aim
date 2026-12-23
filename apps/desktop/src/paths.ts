// The folders of the desktop app. Plain logic: the platform, the environment and the system's own folder names come in
// as parameters, so the tables are tested on any machine, and nothing here loads Electron.
import path from 'node:path';

/** The operating system the app runs on: Windows or Linux (the core's `Platform` has macOS too, which has no desktop app). The web mirrors this type (`apps/web/src/lib/desktop.ts`, pinned by `web-mirror.test.ts`). */
export type DesktopPlatform = 'win32' | 'linux';

export interface DesktopPaths {
  /** The shell's own data: its settings file and the window's storage. Windows: `%LOCALAPPDATA%\AIM`. Linux: `AIM` in `$XDG_DATA_HOME` (`~/.local/share/AIM`). */
  dataDir: string;
  /** AIM's config folder (database, token, lock, user tools), inside the data folder. The core's `defaultDirs` gives the same folder in desktop mode. */
  configDir: string;
  /** The log the supervisor and its children write to (`AIM_LOG_FILE`), in a folder of its own that a menu item can open. Linux keeps it under `$XDG_STATE_HOME` (`~/.local/state/AIM/logs`), not in the data folder. */
  logFile: string;
  /** The shell's settings, `desktop.json` in the data folder. */
  settingsFile: string;
  /** The default import folder: `AIM` in the user's Pictures, or on Windows in the user's folder when Pictures is inside OneDrive. */
  importRoot: string;
}

/** What the system knows that the environment does not: the user's Pictures folder and home folder (Electron's `app.getPath`). */
export interface KnownFolders {
  pictures: string;
  home: string;
}

/** The sentence for a launch that has no home folder to keep the data in (neither the environment nor the system names one). */
export const NO_HOME_MESSAGE = "AIM cannot find the user's home folder to keep its data in";

/** The log's place inside the data folder: `logs/aim.log`. The supervisor rotates it beside itself as `aim.log.1` to `.3`. */
const LOG_FOLDER = 'logs';
const LOG_NAME = 'aim.log';
/** The shell's settings file inside the data folder. */
const SETTINGS_NAME = 'desktop.json';
/** The variables that name a OneDrive folder, the personal and the business one. */
const ONEDRIVE_VARIABLES = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'] as const;

/** A variable's value when it is set and not empty, as the core reads the folder variables (`given` in packages/core/src/platform.ts). */
const given = (value: string | undefined): string | undefined => (value === undefined || value === '' ? undefined : value);

/** `path` for `platform`: Windows paths are built with `path.win32` and Linux ones with `path.posix`, on whatever machine this runs. */
export const pathOf = (platform: DesktopPlatform): path.PlatformPath => (platform === 'win32' ? path.win32 : path.posix);

/** The user's home on Linux: `HOME` when it is an absolute path, else the home the system names (the core's `linuxHome`); undefined when there is neither. */
export function linuxHome(env: NodeJS.ProcessEnv, home: string): string | undefined {
  const fromEnv = given(env.HOME);
  if (fromEnv !== undefined && path.posix.isAbsolute(fromEnv)) return fromEnv;
  return given(home);
}

/** A Linux base folder: the variable when it is an absolute path, else `fallback` below the user's home (undefined with no home to build it from). */
export function linuxBase(variable: string | undefined, home: string | undefined, fallback: readonly string[]): string | undefined {
  const named = given(variable);
  if (named !== undefined && path.posix.isAbsolute(named)) return named;
  return home === undefined ? undefined : path.posix.join(home, ...fallback);
}

/**
 * The per-user data folder, by the core's rule for the config folder's parent (`desktopConfigDir` in packages/core/src/platform.ts; a test
 * compares the two, so they cannot drift). Windows: `%LOCALAPPDATA%` (else `%USERPROFILE%\AppData\Local`) and `AIM` in it. Linux: `$XDG_DATA_HOME` when it is an
 * absolute path, else `~/.local/share`, and `AIM` in it. The home folder the system names stands in when the environment has none; with neither there is nothing to build a
 * folder from and this throws.
 */
function dataDirOf(platform: DesktopPlatform, env: NodeJS.ProcessEnv, home: string): string {
  const p = pathOf(platform);
  if (platform === 'win32') {
    const profile = given(env.USERPROFILE) ?? given(home);
    const local = given(env.LOCALAPPDATA) ?? (profile === undefined ? undefined : p.join(profile, 'AppData', 'Local'));
    if (local === undefined) throw new Error(NO_HOME_MESSAGE);
    return p.join(local, 'AIM');
  }
  const data = linuxBase(env.XDG_DATA_HOME, linuxHome(env, home), ['.local', 'share']);
  if (data === undefined) throw new Error(NO_HOME_MESSAGE);
  return p.join(data, 'AIM');
}

/**
 * The folder of the log file (`logs/aim.log` inside it). Windows keeps it in the data folder. Linux keeps state apart from data: `AIM` in `$XDG_STATE_HOME` when that is an
 * absolute path, else `~/.local/state`.
 */
function logDirOf(platform: DesktopPlatform, env: NodeJS.ProcessEnv, home: string, dataDir: string): string {
  if (platform === 'win32') return pathOf(platform).join(dataDir, LOG_FOLDER);
  const state = linuxBase(env.XDG_STATE_HOME, linuxHome(env, home), ['.local', 'state']);
  if (state === undefined) throw new Error(NO_HOME_MESSAGE);
  return path.posix.join(state, 'AIM', LOG_FOLDER);
}

/**
 * Whether `pictures` is inside the folder one of OneDrive's variables names. Windows only: Linux has no such rule, and a Pictures folder there is kept as it is. The comparison is by folders, not by
 * letters (`OneDrive2` is not inside `OneDrive`), ignores case as Windows does, and counts the OneDrive folder itself as inside.
 */
export function isUnderOneDrive(platform: DesktopPlatform, env: NodeJS.ProcessEnv, pictures: string): boolean {
  if (platform !== 'win32') return false;
  return ONEDRIVE_VARIABLES.some((name) => {
    const oneDrive = env[name]?.trim();
    if (oneDrive === undefined || oneDrive === '') return false;
    const inside = path.win32.relative(oneDrive, pictures);
    const outside = inside === '..' || inside.startsWith('..\\');
    return !outside && !path.win32.isAbsolute(inside);
  });
}

/** The folder Pictures is taken from when the system names none: the home folder (on Linux the one `HOME` or the system names, as the core's default import folder has it; with none this throws). */
function picturesHome(platform: DesktopPlatform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === 'win32') return home;
  const found = linuxHome(env, home);
  if (found === undefined) throw new Error(NO_HOME_MESSAGE);
  return found;
}

/**
 * The shell's folders for `platform`. `known` is what the system says (Electron's `pictures` and `home`); `env` is the shell's environment. On Windows, when Pictures is
 * inside a OneDrive folder the import folder is `AIM` in the user's folder, so raw files and video do not upload and turn into online-only placeholders; the shell tells the user why
 * (`isUnderOneDrive`). On Linux the import folder is always `AIM` in Pictures.
 */
export function desktopPaths(platform: DesktopPlatform, env: NodeJS.ProcessEnv, known: KnownFolders): DesktopPaths {
  const p = pathOf(platform);
  const dataDir = dataDirOf(platform, env, known.home);
  const pictures = given(known.pictures) ?? p.join(picturesHome(platform, env, known.home), 'Pictures');
  const importBase = isUnderOneDrive(platform, env, pictures) ? known.home : pictures;
  return {
    dataDir,
    configDir: p.join(dataDir, 'config'),
    logFile: p.join(logDirOf(platform, env, known.home, dataDir), LOG_NAME),
    settingsFile: p.join(dataDir, SETTINGS_NAME),
    importRoot: p.join(importBase, 'AIM'),
  };
}
