// How this copy of AIM was installed, which decides what the updater may do with it. Plain logic: the platform, the program's path and the file check come in
// as parameters, and nothing here loads Electron.
import path from 'node:path';
import type { DesktopPlatform } from './paths.ts';

/**
 * The installer is the per-user Windows installer (the updater runs it); the zip is the Windows program run from where it was unpacked (the updater only points to the release
 * page); the AppImage is the Linux file (the updater replaces it); unpacked is a clone's `electron .` or anything else with nothing to update.
 */
export type InstallKind = 'installer' | 'zip' | 'appimage' | 'unpacked';

/** The uninstaller the installer puts beside the program, and that a zip does not have. */
export const UNINSTALLER_NAME = 'Uninstall AIM.exe';

export interface InstallKindFacts {
  platform: DesktopPlatform;
  /** `app.isPackaged`. */
  packaged: boolean;
  /** `process.execPath`: the program that runs. */
  execPath: string;
  /** `$APPIMAGE`, the AppImage file the user has. */
  appImage: string | undefined;
  /** Whether a file is there. */
  exists: (file: string) => boolean;
}

/**
 * The kind of install. Windows, packaged: the installer when `Uninstall AIM.exe` is beside the program, else the zip. Linux, packaged, with `$APPIMAGE` set: the AppImage.
 * Everything else, an unpackaged run among it, is unpacked.
 */
export function installKindOf(facts: InstallKindFacts): InstallKind {
  if (!facts.packaged) return 'unpacked';
  if (facts.platform === 'win32') return facts.exists(path.win32.join(path.win32.dirname(facts.execPath), UNINSTALLER_NAME)) ? 'installer' : 'zip';
  return facts.appImage !== undefined && facts.appImage !== '' ? 'appimage' : 'unpacked';
}

/**
 * The AppImage file that this AIM runs from, or none. The AppImage runtime sets `$APPIMAGE` (the file) and `$APPDIR` (the folder it mounted, or the one extract-and-run unpacked into)
 * before it starts the app, so a program that really runs from its AppImage is under `$APPDIR`. An AIM that is not (an unpacked build, or a tree someone extracted by hand) and was
 * started from a program that itself runs in an AppImage inherits that program's `$APPIMAGE`; it is not this AIM's file, and no menu entry, start entry or update may name it.
 */
export function ownAppImage(env: { APPIMAGE?: string; APPDIR?: string }, execPath: string): string | undefined {
  const { APPIMAGE: appImage, APPDIR: appDir } = env;
  if (appImage === undefined || appImage === '' || appDir === undefined || !path.posix.isAbsolute(appDir) || !path.posix.isAbsolute(execPath)) return undefined;
  const inside = path.posix.relative(appDir, execPath);
  return inside !== '' && inside !== '..' && !inside.startsWith('../') && !path.posix.isAbsolute(inside) ? appImage : undefined;
}
