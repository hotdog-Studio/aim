// What the shell works out before Electron is ready (design 6.3, ruling on where things live): its folders, where the window keeps its own
// storage, where the server folder is, and the import folder's note. Plain logic: the platform, the environment and what Electron knows come
// in as parameters, so both systems' answers are tested on one machine, and nothing here loads Electron.
import { desktopPaths, isUnderOneDrive, pathOf } from './paths.ts';
import type { DesktopPaths, DesktopPlatform, KnownFolders } from './paths.ts';
import { IMPORT_FOLDER_NOTE } from './texts.ts';

/** The folder inside the data folder that holds the window's own storage (Electron's user data) on Windows, beside `config`, the logs and the settings file. */
export const WINDOW_STORAGE_FOLDER = 'window';

export interface BootInput {
  /** Node's `process.platform`. Only `win32` and `linux` have an app (D101: no Mac). */
  platform: string;
  env: NodeJS.ProcessEnv;
  /** Electron's `app.getPath('pictures')` and `'home'`. */
  known: KnownFolders;
  /** Electron's `app.isPackaged`. */
  packaged: boolean;
  /** Electron's `process.resourcesPath`: in a packaged app the folder that holds `aim` beside the app (Task 221 lays it out). */
  resourcesPath: string;
  /** Electron's `app.getAppPath()`: in an unpackaged run, `apps/desktop`. */
  appPath: string;
}

export type BootPlan =
  | {
      ok: true;
      platform: DesktopPlatform;
      paths: DesktopPaths;
      /** Where the window's storage goes, or `undefined` to keep Electron's own default (Linux). */
      userDataDir: string | undefined;
      /** The server folder: `start.mjs`, `node/` and `tools/` are in it. */
      aimDir: string;
      /** The sentence for Settings when the import folder was kept out of OneDrive, else `null`. */
      importFolderNote: string | null;
    }
  | { ok: false; message: string };

/**
 * The plan, or the reason there is none (no home folder to keep the data in). A packaged app has the server folder at `resources/aim`;
 * an unpackaged run (`electron .` in `apps/desktop`) uses the repository's build folder, `dist/aim`, which `corepack pnpm build:app` makes.
 */
export function planBoot(input: BootInput): BootPlan {
  const { platform } = input;
  if (platform !== 'win32' && platform !== 'linux') return { ok: false, message: `AIM's desktop app runs on Windows and Linux, not on ${platform}.` };
  const p = pathOf(platform);
  let paths: DesktopPaths;
  try {
    paths = desktopPaths(platform, input.env, input.known);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const pictures = input.known.pictures === '' ? p.join(input.known.home, 'Pictures') : input.known.pictures;
  return {
    ok: true,
    platform,
    paths,
    userDataDir: platform === 'win32' ? p.join(paths.dataDir, WINDOW_STORAGE_FOLDER) : undefined,
    aimDir: input.packaged ? p.join(input.resourcesPath, 'aim') : p.join(input.appPath, '..', '..', 'dist', 'aim'),
    importFolderNote: isUnderOneDrive(platform, input.env, pictures) ? IMPORT_FOLDER_NOTE : null,
  };
}
