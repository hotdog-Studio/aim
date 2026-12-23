// The one place the default folders live. Server-only: it builds paths with node:path, so it is
// its own entry point (`@aim/core/platform`) and not one the browser bundle may load.
import os from 'node:os';
import path from 'node:path';

/** The operating systems AIM names; anything else reads as `linux`. */
export type Platform = 'linux' | 'win32' | 'darwin';

/** This machine's platform. The only reader of `process.platform` in the shared code; callers pass the result down. */
export function currentPlatform(): Platform {
  return process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';
}

/** AIM has no default folders on this system (macOS): the owner sets `AIM_CONFIG_DIR` and `AIM_ALLOWED_ROOTS`. */
export class ConfigDirRequired extends Error {
  constructor() {
    super('Set AIM_CONFIG_DIR and AIM_ALLOWED_ROOTS: AIM has no default folders on this system');
    this.name = 'ConfigDirRequired';
  }
}

/**
 * Whether this process behaves as the desktop app: `AIM_DESKTOP` is exactly `1`. The one switch; nothing is inferred from the
 * user id, a display, a container or Electron. The desktop app runs on Windows and Linux: a worker on macOS refuses to start
 * with it set, and the folders below follow it on Windows and Linux.
 */
export function isDesktop(env: NodeJS.ProcessEnv): boolean {
  return env.AIM_DESKTOP === '1';
}

/** `AIM_IMPORT_ROOT` when it is set and not blank: the import folder in every mode, on every platform. */
function importRootOverride(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.AIM_IMPORT_ROOT?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** `value` when it is a non-empty variable, else undefined. */
const given = (value: string | undefined): string | undefined => (value === undefined || value === '' ? undefined : value);

/** The per-user config folder of the Windows desktop app: `<LOCALAPPDATA>\AIM\config` (`<USERPROFILE>\AppData\Local` when that is missing). No profile to build it from throws ConfigDirRequired, as macOS does. */
function windowsDesktopConfigDir(env: NodeJS.ProcessEnv): string {
  const profile = given(env.USERPROFILE);
  const local = given(env.LOCALAPPDATA) ?? (profile === undefined ? undefined : path.win32.join(profile, 'AppData', 'Local'));
  if (local === undefined) throw new ConfigDirRequired();
  return path.win32.join(local, 'AIM', 'config');
}

/** The default import folder of the Windows desktop app: `<USERPROFILE>\Pictures\AIM`; no profile throws ConfigDirRequired. */
function windowsDesktopImportRoot(env: NodeJS.ProcessEnv): string {
  const home = given(env.USERPROFILE);
  if (home === undefined) throw new ConfigDirRequired();
  return path.win32.join(home, 'Pictures', 'AIM');
}

/** The user's home on Linux: `HOME` when it is an absolute path, else the system's answer for this user (`homedir`, default `os.homedir()`), so Linux never lacks one. */
function linuxHome(env: NodeJS.ProcessEnv, homedir: () => string): string {
  const home = given(env.HOME);
  return home !== undefined && path.posix.isAbsolute(home) ? home : homedir();
}

/** The data folder of a Linux desktop install: `<XDG_DATA_HOME>/AIM` when that is an absolute path, else `<home>/.local/share/AIM`. */
function linuxDataDir(env: NodeJS.ProcessEnv, homedir: () => string): string {
  const xdg = given(env.XDG_DATA_HOME);
  if (xdg !== undefined && path.posix.isAbsolute(xdg)) return path.posix.join(xdg, 'AIM');
  return path.posix.join(linuxHome(env, homedir), '.local', 'share', 'AIM');
}

/**
 * The platform's default config folder, whatever `AIM_CONFIG_DIR` says: the per-user one in the desktop app (Windows `<LOCALAPPDATA>\AIM\config`; Linux `<data>/config`, the
 * data folder being `<XDG_DATA_HOME>/AIM` or `<home>/.local/share/AIM`), else Linux `/config`, Windows `<ProgramData>\AIM`. macOS throws. `homedir` is the home of a Linux
 * desktop user whose `HOME` is not an absolute path (default `os.homedir()`).
 */
export function defaultConfigDirOf(platform: Platform, env: NodeJS.ProcessEnv, homedir: () => string = os.homedir): string {
  if (platform === 'darwin') throw new ConfigDirRequired();
  if (platform === 'win32' && isDesktop(env)) return windowsDesktopConfigDir(env);
  if (platform === 'linux') return isDesktop(env) ? path.posix.join(linuxDataDir(env, homedir), 'config') : '/config';
  return path.win32.join(env.ProgramData || String.raw`C:\ProgramData`, 'AIM');
}

/**
 * The config folder and the default import root of `platform`. Not in desktop mode: Linux `/config` and `/import`; Windows
 * `<ProgramData>\AIM` and `<SystemDrive>\AIM\import` (`C:\ProgramData` and `C:` when the variables are missing). In desktop mode
 * (`isDesktop`): the per-user folders: Windows `<LOCALAPPDATA>\AIM\config` and `<USERPROFILE>\Pictures\AIM`; Linux `<data>/config` and `<home>/Pictures/AIM`
 * (see `defaultConfigDirOf`). `AIM_IMPORT_ROOT`, when set, is the import root in every mode. macOS has no default and throws ConfigDirRequired. Windows paths are built with `path.win32` and the others with
 * `path.posix`, so a row gives the same answer on every machine.
 */
export function defaultDirs(platform: Platform, env: NodeJS.ProcessEnv, homedir: () => string = os.homedir): { configDir: string; importRoot: string } {
  if (platform === 'darwin') throw new ConfigDirRequired();
  const configDir = defaultConfigDirOf(platform, env, homedir);
  const override = importRootOverride(env);
  if (override !== undefined) return { configDir, importRoot: override };
  if (platform === 'win32' && isDesktop(env)) return { configDir, importRoot: windowsDesktopImportRoot(env) };
  if (platform === 'linux') return { configDir, importRoot: isDesktop(env) ? path.posix.join(linuxHome(env, homedir), 'Pictures', 'AIM') : '/import' };
  // A bare `C:` is drive-relative to the current folder on that drive; the trailing separator makes it the root.
  const systemDrive = path.win32.join(env.SystemDrive || 'C:', '\\');
  return { configDir, importRoot: path.win32.join(systemDrive, 'AIM', 'import') };
}

/** `AIM_CONFIG_DIR` when set (it wins on every platform, macOS included), else the platform's config folder. */
export function configDirOf(env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): string {
  return env.AIM_CONFIG_DIR ?? defaultConfigDirOf(platform, env);
}

/**
 * Whether any folder on the computer may be used: `AIM_ALLOWED_ROOTS` is exactly `*` (after trimming), or it is unset or
 * blank in the desktop app (Windows and Linux). A `*` beside other entries is not this: `allowedRootsOf` reads those entries and drops the `*`. macOS has no
 * desktop app (the worker refuses `AIM_DESKTOP=1` there) and no default (its unset value stays a refusal), so only an explicit `*` is any folder there.
 */
export function anyRootAllowed(env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): boolean {
  const raw = env.AIM_ALLOWED_ROOTS?.trim() ?? '';
  if (raw === '*') return true;
  return raw === '' && isDesktop(env) && platform !== 'darwin';
}

/** The entries of `AIM_ALLOWED_ROOTS`: split on the platform's delimiter (`;` on Windows, `:` elsewhere), trimmed, empty entries and a lone `*` dropped. */
function listedRootsOf(env: NodeJS.ProcessEnv, platform: Platform): string[] {
  return (env.AIM_ALLOWED_ROOTS ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .map((r) => r.trim())
    .filter((r) => r !== '' && r !== '*');
}

/** The import root: `AIM_IMPORT_ROOT` first (macOS included), else the platform's default (macOS refuses with ConfigDirRequired). */
function importRootOf(env: NodeJS.ProcessEnv, platform: Platform): string {
  return importRootOverride(env) ?? defaultDirs(platform, env).importRoot;
}

/**
 * The folders AIM may use, as real folders. `AIM_ALLOWED_ROOTS` split on the platform's delimiter (`;` on Windows, `:` elsewhere),
 * trimmed, empty entries and a `*` among other entries dropped; the import root when that leaves nothing (macOS refuses with
 * ConfigDirRequired). With any folder allowed (`anyRootAllowed`) it is the import root alone, so a caller that was not taught about
 * any-folder fails closed, never open: ask `anyRootAllowed` first.
 */
export function allowedRootsOf(env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): string[] {
  if (anyRootAllowed(env, platform)) return [importRootOf(env, platform)];
  const roots = listedRootsOf(env, platform);
  return roots.length > 0 ? roots : [importRootOf(env, platform)];
}

/**
 * The root a new Folder or Manifest exporter starts with: `AIM_IMPORT_ROOT` when set, else the platform's import root. macOS has no
 * default, so it takes the first listed entry of `AIM_ALLOWED_ROOTS` (and refuses with ConfigDirRequired when there is none).
 */
export function defaultImportRoot(env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): string {
  const override = importRootOverride(env);
  if (override !== undefined) return override;
  if (platform !== 'darwin') return defaultDirs(platform, env).importRoot;
  const [first] = listedRootsOf(env, platform);
  if (first === undefined) throw new ConfigDirRequired();
  return first;
}
