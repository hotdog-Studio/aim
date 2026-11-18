// The one place the default folders live (design 5.1, D67, D69). Server-only: it builds paths with node:path, so it is
// its own entry point (`@aim/core/platform`) and not one the browser bundle may load.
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
 * Whether this process behaves as a desktop install: `AIM_DESKTOP` is exactly `1` (D122). The one switch; nothing is inferred from the
 * user id, a display, a container or Electron.
 */
export function isDesktop(env: NodeJS.ProcessEnv): boolean {
  return env.AIM_DESKTOP === '1';
}

/** `AIM_IMPORT_ROOT` when it is set and not blank: the import folder in every mode, on every platform (D113). */
function importRootOverride(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.AIM_IMPORT_ROOT?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** `value` when it is a non-empty variable, else undefined. */
const given = (value: string | undefined): string | undefined => (value === undefined || value === '' ? undefined : value);

/** The per-user config folder of a desktop install (D113): Windows `<LOCALAPPDATA>\AIM\config` (`<USERPROFILE>\AppData\Local` when that is missing); Linux `<XDG_DATA_HOME>/aim/config` when that is an absolute path, else `<HOME>/.local/share/aim/config`. No home to build it from throws ConfigDirRequired, as macOS does. */
function desktopConfigDir(platform: 'linux' | 'win32', env: NodeJS.ProcessEnv): string {
  if (platform === 'win32') {
    const profile = given(env.USERPROFILE);
    const local = given(env.LOCALAPPDATA) ?? (profile === undefined ? undefined : path.win32.join(profile, 'AppData', 'Local'));
    if (local === undefined) throw new ConfigDirRequired();
    return path.win32.join(local, 'AIM', 'config');
  }
  const home = given(env.HOME);
  const xdg = given(env.XDG_DATA_HOME);
  const fromHome = home === undefined ? undefined : path.posix.join(home, '.local', 'share');
  const data = xdg !== undefined && path.posix.isAbsolute(xdg) ? xdg : fromHome;
  if (data === undefined) throw new ConfigDirRequired();
  return path.posix.join(data, 'aim', 'config');
}

/** The default import folder of a desktop install (D113): `<USERPROFILE>\Pictures\AIM` on Windows, `<HOME>/Pictures/AIM` on Linux; no home throws ConfigDirRequired. */
function desktopImportRoot(platform: 'linux' | 'win32', env: NodeJS.ProcessEnv): string {
  const home = given(platform === 'win32' ? env.USERPROFILE : env.HOME);
  if (home === undefined) throw new ConfigDirRequired();
  return platform === 'win32' ? path.win32.join(home, 'Pictures', 'AIM') : path.posix.join(home, 'Pictures', 'AIM');
}

/** The platform's default config folder, whatever `AIM_CONFIG_DIR` says: the per-user one in desktop mode (`desktopConfigDir`), else Linux `/config`, Windows `<ProgramData>\AIM`. macOS throws. It needs no home for the import folder, as `defaultDirs` does. */
export function defaultConfigDirOf(platform: Platform, env: NodeJS.ProcessEnv): string {
  if (platform === 'darwin') throw new ConfigDirRequired();
  if (isDesktop(env)) return desktopConfigDir(platform, env);
  if (platform === 'linux') return '/config';
  return path.win32.join(env.ProgramData || String.raw`C:\ProgramData`, 'AIM');
}

/**
 * The config folder and the default import root of `platform`. Not in desktop mode: Linux `/config` and `/import`; Windows
 * `<ProgramData>\AIM` and `<SystemDrive>\AIM\import` (`C:\ProgramData` and `C:` when the variables are missing). In desktop mode
 * (`isDesktop`): the per-user folders of `desktopConfigDir` and `desktopImportRoot`. `AIM_IMPORT_ROOT`, when set, is the import root
 * in every mode. macOS has no default and throws ConfigDirRequired. Windows paths are built with `path.win32` and the others with
 * `path.posix`, so a row gives the same answer on every machine.
 */
export function defaultDirs(platform: Platform, env: NodeJS.ProcessEnv): { configDir: string; importRoot: string } {
  if (platform === 'darwin') throw new ConfigDirRequired();
  const configDir = defaultConfigDirOf(platform, env);
  const override = importRootOverride(env);
  if (override !== undefined) return { configDir, importRoot: override };
  if (isDesktop(env)) return { configDir, importRoot: desktopImportRoot(platform, env) };
  if (platform === 'linux') return { configDir, importRoot: '/import' };
  // A bare `C:` is drive-relative to the current folder on that drive; the trailing separator makes it the root.
  const systemDrive = path.win32.join(env.SystemDrive || 'C:', '\\');
  return { configDir, importRoot: path.win32.join(systemDrive, 'AIM', 'import') };
}

/** `AIM_CONFIG_DIR` when set (it wins on every platform, macOS included), else the platform's config folder. */
export function configDirOf(env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): string {
  return env.AIM_CONFIG_DIR ?? defaultConfigDirOf(platform, env);
}

/**
 * Whether any folder on the computer may be used (D113, D122): `AIM_ALLOWED_ROOTS` is exactly `*` (after trimming), or it is unset or
 * blank in desktop mode. A `*` beside other entries is not this: `allowedRootsOf` reads those entries and drops the `*`. macOS has no
 * desktop default (its unset value stays a refusal), so only an explicit `*` is any folder there.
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
