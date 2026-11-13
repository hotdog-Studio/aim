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
 * The config folder and the default import root of `platform`: Linux `/config` and `/import`; Windows `<ProgramData>\AIM` and
 * `<SystemDrive>\AIM\import` (`C:\ProgramData` and `C:` when the variables are missing). macOS has none and throws
 * ConfigDirRequired. Windows paths are built with `path.win32` and the others with `path.posix`, so a row gives the same answer
 * on every machine.
 */
export function defaultDirs(platform: Platform, env: NodeJS.ProcessEnv): { configDir: string; importRoot: string } {
  if (platform === 'darwin') throw new ConfigDirRequired();
  if (platform === 'linux') return { configDir: '/config', importRoot: '/import' };
  const programData = env.ProgramData || String.raw`C:\ProgramData`;
  // A bare `C:` is drive-relative to the current folder on that drive; the trailing separator makes it the root.
  const systemDrive = path.win32.join(env.SystemDrive || 'C:', '\\');
  return { configDir: path.win32.join(programData, 'AIM'), importRoot: path.win32.join(systemDrive, 'AIM', 'import') };
}

/** `AIM_CONFIG_DIR` when set (it wins on every platform, macOS included), else the platform's config folder. */
export function configDirOf(env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): string {
  return env.AIM_CONFIG_DIR ?? defaultDirs(platform, env).configDir;
}

/**
 * `AIM_ALLOWED_ROOTS` split on the platform's delimiter (`;` on Windows, `:` elsewhere), trimmed, empty entries dropped; the
 * platform's import root when that leaves nothing (macOS refuses with ConfigDirRequired).
 */
export function allowedRootsOf(env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): string[] {
  const roots = (env.AIM_ALLOWED_ROOTS ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .map((r) => r.trim())
    .filter((r) => r !== '');
  return roots.length > 0 ? roots : [defaultDirs(platform, env).importRoot];
}

/**
 * The root a new Folder or Manifest exporter starts with: the platform's import root. macOS has none, so it takes the first of
 * `AIM_ALLOWED_ROOTS` (and refuses with ConfigDirRequired when that is unset too).
 */
export function defaultImportRoot(env: NodeJS.ProcessEnv, platform: Platform = currentPlatform()): string {
  return platform === 'darwin' ? allowedRootsOf(env, platform)[0]! : defaultDirs(platform, env).importRoot;
}
