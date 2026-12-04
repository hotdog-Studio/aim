// What the shell works out before Electron is ready (design 6.3, ruling on where things live): its folders, where the window keeps its own
// storage, where the server folder is, and the import folder's note. Plain logic: the platform, the environment and what Electron knows come
// in as parameters, so both systems' answers are tested on one machine, and nothing here loads Electron.
import { NO_HOME_MESSAGE, desktopPaths, isUnderOneDrive, pathOf } from './paths.ts';
import type { DesktopPaths, DesktopPlatform, KnownFolders } from './paths.ts';
import { isQuitRequest } from './quit-request.ts';
import { effectiveLogFile, overrideProblem, withoutBadOverrides } from './server.ts';
import { IMPORT_FOLDER_NOTE } from './texts.ts';

/** The folder inside the data folder that holds the window's own storage (Electron's user data) on Windows, beside `config`, the logs and the settings file. */
export const WINDOW_STORAGE_FOLDER = 'window';

export interface BootInput {
  /** Node's `process.platform`. Only `win32` and `linux` have an app (D101: no Mac). */
  platform: string;
  env: NodeJS.ProcessEnv;
  /** Electron's `app.getPath('pictures')` and `'home'`, read by `readKnownFolders`: a Pictures folder the system cannot name is `''`. */
  known: KnownFolders;
  /** Electron's `app.isPackaged`. */
  packaged: boolean;
  /** Electron's `process.resourcesPath`: in a packaged app the folder that holds `aim` beside the app (Task 221 lays it out). */
  resourcesPath: string;
  /** Electron's `app.getAppPath()`: in an unpackaged run, `apps/desktop`. */
  appPath: string;
  /** The folder of the built main file (`__dirname` of `dist/main.cjs`): the preload is beside it and the pages are in `../static`. */
  moduleDir: string;
  /** The command line (`process.argv`): `--quit` makes this a launch that only asks the running app to quit (`quit-request.ts`). */
  argv: readonly string[];
}

/** What this launch is for: `run` the app, or `quit` the one that is running (the installer's `AIM.exe --quit`). */
export type LaunchMode = 'run' | 'quit';

export type BootPlan =
  | {
      ok: true;
      mode: LaunchMode;
      platform: DesktopPlatform;
      paths: DesktopPaths;
      /** The folders Electron is told before it is ready (`app.setPath`): the window's storage on Windows (`userData`), none on Linux, where Electron's own default stays. */
      electronPaths: { userData?: string };
      /** The preload script the window loads. */
      preloadFile: string;
      /** The folder of `starting.html` and `failed.html`. */
      staticDir: string;
      /** The folder of the icon files (the tray's): `resources/icons` of a packaged app, `apps/desktop/build/icons` (what `build:desktop` renders) in an unpackaged run. */
      iconsDir: string;
      /** Electron's `app.isPackaged`: an installed app or a zip. Only a packaged app writes a start entry, because the entry names the program, which in an unpackaged run is Electron's own (design 6.6). */
      packaged: boolean;
      /** The developer tools are allowed only in an unpackaged run. */
      devTools: boolean;
      /** The user's home folder as the system named it (read once, in `readKnownFolders`, and known to be there): the start-at-sign-in code takes it from here. */
      home: string;
      /** The server folder: `start.mjs`, `node/` and `tools/` are in it. */
      aimDir: string;
      /** The sentence for Settings when the import folder was kept out of OneDrive, else `null`. */
      importFolderNote: string | null;
    }
  | { ok: false; mode: LaunchMode; message: string };

/** Electron's `app.getPath`, as far as the launch asks it: the two folders the plan needs from the system. It throws when the system cannot name the folder. */
export type FolderGetter = (name: 'pictures' | 'home') => string;

/**
 * What the system names, as the plan takes it. A Pictures folder the system cannot name (it was deleted, or it is registered on a drive or a profile that is not there, or a
 * profile that has no `Pictures` in it, which Windows then answers with nothing) is not a reason not to start: it is an empty answer, and the plan's rule for an empty answer
 * (`<home>/Pictures`, on both systems) applies. A home folder it cannot name is the end of this launch, in AIM's own sentence, with the system's words after it.
 */
export function readKnownFolders(getPath: FolderGetter): KnownFolders {
  let home: string;
  try {
    home = getPath('home');
  } catch (error) {
    throw new Error(`${NO_HOME_MESSAGE} (the system said: ${error instanceof Error ? error.message : String(error)})`);
  }
  let pictures: string;
  try {
    pictures = getPath('pictures');
  } catch {
    pictures = '';
  }
  return { pictures, home };
}

/**
 * The plan, or the reason there is none (no home folder to keep the data in). A packaged app has the server folder at `resources/aim`;
 * an unpackaged run (`electron .` in `apps/desktop`) uses the repository's build folder, `dist/aim`, which `corepack pnpm build:app` makes.
 */
export function planBoot(input: BootInput): BootPlan {
  const { platform } = input;
  const mode: LaunchMode = isQuitRequest(input.argv) ? 'quit' : 'run';
  if (platform !== 'win32' && platform !== 'linux') return { ok: false, mode, message: `AIM's desktop app runs on Windows and Linux, not on ${platform}.` };
  const p = pathOf(platform);
  let paths: DesktopPaths;
  try {
    paths = desktopPaths(platform, input.env, input.known);
  } catch (error) {
    return { ok: false, mode, message: error instanceof Error ? error.message : String(error) };
  }
  // A normal launch ends with the sentence; a `--quit` one is not refused (the installer must still be able to stop AIM) and goes on without the overrides that are no full path.
  const problem = overrideProblem(input.env, platform);
  if (problem !== undefined && mode === 'run') return { ok: false, mode, message: problem };
  const env = problem === undefined ? input.env : withoutBadOverrides(input.env, platform);
  // The log the server writes is the one the environment names, when it names one: the failed page and the tray's log folder read the same.
  paths = { ...paths, logFile: effectiveLogFile(env, paths.logFile) };
  const pictures = input.known.pictures === '' ? p.join(input.known.home, 'Pictures') : input.known.pictures;
  return {
    ok: true,
    mode,
    platform,
    home: input.known.home,
    paths,
    electronPaths: platform === 'win32' ? { userData: p.join(paths.dataDir, WINDOW_STORAGE_FOLDER) } : {},
    preloadFile: p.join(input.moduleDir, 'preload.cjs'),
    staticDir: p.join(input.moduleDir, '..', 'static'),
    iconsDir: input.packaged ? p.join(input.resourcesPath, 'icons') : p.join(input.appPath, 'build', 'icons'),
    packaged: input.packaged,
    devTools: !input.packaged,
    aimDir: input.packaged ? p.join(input.resourcesPath, 'aim') : p.join(input.appPath, '..', '..', 'dist', 'aim'),
    importFolderNote: isUnderOneDrive(platform, input.env, pictures) ? IMPORT_FOLDER_NOTE : null,
  };
}
