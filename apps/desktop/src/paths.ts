// The folders of the desktop app (design 6.3, D113, D119). Plain logic: the platform, the environment and the system's own folder names come in
// as parameters, so both systems' tables are tested on one machine, and nothing here loads Electron.
import path from 'node:path';

/** The operating systems the app runs on (the core's `Platform` without macOS: there is no Mac app, D101). */
export type DesktopPlatform = 'linux' | 'win32';

export interface DesktopPaths {
  /** The shell's own data: its settings file and its logs. `%LOCALAPPDATA%\AIM`, `~/.local/share/aim`. */
  dataDir: string;
  /** AIM's config folder (database, token, lock, user tools), inside the data folder. The core's `defaultDirs` gives the same folder in desktop mode. */
  configDir: string;
  /** The log the supervisor and its children write to (`AIM_LOG_FILE`), in a folder of its own that a menu item can open. */
  logFile: string;
  /** The shell's settings, `desktop.json` in the data folder. */
  settingsFile: string;
  /** The default import folder: `AIM` in the user's Pictures, or in the user's folder when Pictures is inside OneDrive (D119). */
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
/** The variables that name a OneDrive folder, the personal and the business one (D119). */
const ONEDRIVE_VARIABLES = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'] as const;

/** A variable's value when it is set and not empty, as the core reads the folder variables (`given` in packages/core/src/platform.ts). */
const given = (value: string | undefined): string | undefined => (value === undefined || value === '' ? undefined : value);

/** `path` for `platform`: Windows paths are built with `path.win32` and the others with `path.posix`, on whatever machine this runs. */
export const pathOf = (platform: DesktopPlatform): path.PlatformPath => (platform === 'win32' ? path.win32 : path.posix);

/**
 * The per-user data folder, by the core's rule for the config folder's parent (`desktopConfigDir` in packages/core/src/platform.ts; a test
 * compares the two, so they cannot drift). Windows: `%LOCALAPPDATA%` (else `%USERPROFILE%\AppData\Local`) and `AIM` in it. Linux:
 * `$XDG_DATA_HOME` when it is an absolute path, else `~/.local/share`, and `aim` in it. The home folder the system names stands in when the
 * environment has none; with neither there is nothing to build a folder from and this throws.
 */
function dataDirOf(platform: DesktopPlatform, env: NodeJS.ProcessEnv, home: string): string {
  const p = pathOf(platform);
  if (platform === 'win32') {
    const profile = given(env.USERPROFILE) ?? given(home);
    const local = given(env.LOCALAPPDATA) ?? (profile === undefined ? undefined : p.join(profile, 'AppData', 'Local'));
    if (local === undefined) throw new Error(NO_HOME_MESSAGE);
    return p.join(local, 'AIM');
  }
  const base = given(env.HOME) ?? given(home);
  const xdg = given(env.XDG_DATA_HOME);
  const fromHome = base === undefined ? undefined : p.join(base, '.local', 'share');
  const data = xdg !== undefined && p.isAbsolute(xdg) ? xdg : fromHome;
  if (data === undefined) throw new Error(NO_HOME_MESSAGE);
  return p.join(data, 'aim');
}

/**
 * Whether `pictures` is inside the folder one of OneDrive's variables names (D119). Windows only. The comparison is by folders, not by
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

/**
 * The shell's folders for `platform` (design 6.3). `known` is what the system says (Electron's `pictures` and `home`); `env` is the shell's
 * environment. On Windows, when Pictures is inside a OneDrive folder the import folder is `AIM` in the user's folder, so raw files and video
 * do not upload and turn into online-only placeholders (D119); the shell tells the user why (`isUnderOneDrive`).
 */
export function desktopPaths(platform: DesktopPlatform, env: NodeJS.ProcessEnv, known: KnownFolders): DesktopPaths {
  const p = pathOf(platform);
  const dataDir = dataDirOf(platform, env, known.home);
  const pictures = given(known.pictures) ?? p.join(known.home, 'Pictures');
  const importBase = isUnderOneDrive(platform, env, pictures) ? known.home : pictures;
  return {
    dataDir,
    configDir: p.join(dataDir, 'config'),
    logFile: p.join(dataDir, LOG_FOLDER, LOG_NAME),
    settingsFile: p.join(dataDir, SETTINGS_NAME),
    importRoot: p.join(importBase, 'AIM'),
  };
}
