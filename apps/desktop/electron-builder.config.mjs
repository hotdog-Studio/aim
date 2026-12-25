// The packager's configuration for the desktop app: electron-builder 26.18.1, pinned. `corepack pnpm build:desktop` (scripts/build-desktop.mjs)
// passes this file to it as `--config`; scripts/desktop-config.test.mjs pins every value below and checks the whole object against the packager's own schema.
//
// What it makes, in `dist/desktop/`: for Windows x64 (the desktop app is Windows-only) the unpacked app, a per-user installer and a zip of the same folder:
//   dist/desktop/win-unpacked/           AIM.exe, resources/app.asar (the shell: dist/main.cjs, dist/preload.cjs, static/) and resources/aim/ (the server folder)
//   dist/desktop/AIM-<version>-win-x64-setup.exe, dist/desktop/AIM-<version>-win-x64.zip
// The packager takes the platform and the architecture from its command line (scripts/build-desktop.mjs): the `win` block is read for `--win`.
//
// Everything that needs a program from the internet is named in scripts/build-desktop.mjs; the settings that keep it short are the icon (an .ico, so that the packager
// runs no icon tool) and the unsigned Windows build below.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { shippedToolIds } from '../../scripts/installer-tools.mjs';
import { loadManifest, platformKey } from '../../scripts/tools-manifest.mjs';
import { ELECTRON_CHECKSUMS, ELECTRON_VERSION, electronZipName } from './packager-pins.mjs';

const APP = import.meta.dirname;
const ROOT = path.join(APP, '..', '..');

/** The application id: the GitHub organisation's own name (hyphenated), the project and the product. Windows keys the install, the uninstall entry and the shortcuts on it. */
export const APP_ID = 'io.github.hotdog-studio.aim';
/** The product's name: the program is `AIM.exe`, the install folder `AIM`, the Start menu entry `AIM`. */
export const PRODUCT_NAME = 'AIM';
/** The folder under the user's app data (`%LOCALAPPDATA%`) where the updater keeps the installer it downloaded: the packager writes this name into `app-update.yml` as `updaterCacheDirName` (the app's name, in lower case, and `-updater`); a test compares it with the packager's own. */
export const UPDATER_CACHE_DIR = `${PRODUCT_NAME.toLowerCase()}-updater`;
/** The publisher: a person (the exe's company name and the uninstall entry's publisher come from the app's package.json `author`), no company. */
export const PUBLISHER = 'Thomas Southcott';
// Electron's version (the installed package's own: a test compares them; the packager would otherwise read it from node_modules), its zips' names and their SHA-256 are pinned in
// apps/desktop/packager-pins.mjs, which the build reads too; they are exported from here as they always were.
export { ELECTRON_CHECKSUMS, ELECTRON_VERSION, electronZipName };
/** Electron's zip for Windows x64, and its SHA-256 in ELECTRON_CHECKSUMS. */
export const ELECTRON_ZIP = electronZipName('win32', 'x64');

/** The server folder's place inside `resources/`: `<resources>/aim` is where the shell looks. */
export const SERVER_FOLDER = 'aim';
/** Where the build puts the server folder before the packager copies it into the app (scripts/build-desktop.mjs makes it with `build:app --with-node`). */
export const SERVER_BUILD_DIR = path.join(ROOT, 'dist', 'desktop-aim');
/** Where the packager writes: the unpacked app, the installer and the zip. */
export const OUTPUT_DIR = path.join(ROOT, 'dist', 'desktop');

/**
 * Electron's fuses (the shell's security review): a packaged AIM cannot be turned into a general-purpose runtime.
 * - `runAsNode: false`: `ELECTRON_RUN_AS_NODE` is not honoured, so `AIM.exe` never runs as a plain Node that runs anyone's script.
 * - `enableNodeOptionsEnvironmentVariable: false`: `NODE_OPTIONS` (and `NODE_EXTRA_CA_CERTS`) are ignored.
 * - `enableNodeCliInspectArguments: false`: `--inspect` and its kin are ignored, and SIGUSR1 starts no inspector.
 * - `onlyLoadAppFromAsar: true`: the app code is `resources/app.asar` and nothing else (no loose `resources/app` folder takes its place).
 * - `enableEmbeddedAsarIntegrityValidation: true`: the archive's header hash, which the packager writes into the program, is checked when the archive loads (Electron 30 and later).
 * - `grantFileProtocolExtraPrivileges: false`: a page loaded from `file:` has no more than a page in a browser has (no `fetch` of other `file:` assets, no service worker, no access to every other `file:` frame).
 *   The shell's only `file:` pages are its starting page and its failed page; they are in `asarUnpack` below, and the shell loads them from `app.asar.unpacked/static` (apps/desktop/src/boot.ts).
 * Whether the app starts with all six, and the two pages show their text, is shown by the app smoke, not here.
 * The server folder is outside the archive and is not covered: it is plain files, started by AIM's own Node as a child process, never by Electron.
 */
export const FUSES = {
  runAsNode: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  onlyLoadAppFromAsar: true,
  enableEmbeddedAsarIntegrityValidation: true,
  grantFileProtocolExtraPrivileges: false,
};

/** Whether `version` has the release's form, MAJOR.MINOR.PATCH, the one form every packaging step accepts (a value that goes into a command is checked with this first). */
export const isReleaseVersion = (version) => typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version);

/** The version in the root package.json: the release's, which the stamp (`stampVersion` in scripts/ci-images.mjs) writes there before a Jenkins build. */
export function releaseVersion(root = ROOT) {
  const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (!isReleaseVersion(version)) throw new Error(`${path.join(root, 'package.json')} has no MAJOR.MINOR.PATCH version`);
  return version;
}

/**
 * The tools the installer carries as archives of their own: the ones the Windows x64 platform ships in the manifest (`shippedToolIds`). The packager's copy of the server folder
 * leaves their folders out, so its archive of the app holds none of them; scripts/build-desktop.mjs makes one archive for each and puts the folders back into the unpacked app and the zip.
 */
const WINDOWS_KEY = platformKey('win32', 'x64');

/** The packager's `filter` for the server folder: everything but the folder of each of `toolIds` (`tools/<key>/<id>`, and what is inside it). */
export const serverFilter = (toolIds, key = WINDOWS_KEY) => ['**/*', ...toolIds.map((id) => `!tools/${key}/${id}{,/**/*}`)];

/**
 * The Windows blocks of the configuration, read by the packager for `--win`: `win` (the zip, the program's icon, no signing) and `nsis` (the per-user installer).
 */
function windowsBlocks() {
  return {
    // No `toolsets`: the packager's defaults. In 26.18.1 an unsigned Windows build fetches no `winCodeSign` archive at all (the icon and the version are put into AIM.exe in JavaScript,
    // `util/resEdit.js`; signtool and the Windows Kits are reached only through signing and the AppX target), and NSIS is its legacy toolset (nsis-3.0.4.1 and its resources).
    win: {
      target: [
        { target: 'nsis', arch: ['x64'] },
        { target: 'zip', arch: ['x64'] },
      ],
      // A 256 pixel .ico, rendered by scripts/app-icons.mjs: given as an .ico the packager converts nothing, so it fetches no icon tool.
      icon: 'icons/icon.ico',
      // The two .ico files of the program's own window and tray.
      extraResources: [
        { from: path.join(APP, 'build', 'icons', 'icon.ico'), to: 'icons/icon.ico' },
        { from: path.join(APP, 'build', 'icons', 'icon-unread.ico'), to: 'icons/icon-unread.ico' },
      ],
      // The program asks for no elevation (the manifest says asInvoker).
      requestedExecutionLevel: 'asInvoker',
      // Unsigned: nothing is signed and no certificate is configured. Say so, so that the packager does not look at every program of the server folder (node.exe, ffmpeg.exe, ...)
      // to sign it, and never changes one of them. The icon and the version are still put into AIM.exe.
      signExecutable: false,
      artifactName: 'AIM-${version}-win-${arch}.${ext}',
    },
    nsis: {
      artifactName: 'AIM-${version}-win-${arch}-setup.${ext}',
      // A short wizard for the signed-in user only: the components page (what AIM installs, with the optional tools to untick), the progress page and the Finish page
      // ("Run AIM", "Start when I sign in"). No welcome, licence or folder page: the folder is %LOCALAPPDATA%\Programs\AIM, as it was. What keeps it from ever asking for administrator
      // rights is `perMachine: false` (the template then says `RequestExecutionLevel user`), `allowElevation: false` (no all-users choice) and build/installer.nsh, which answers the
      // install-mode page "the current user" so that the page never shows. The pages, the choices and the Finish page's two boxes are installer.nsh's; scripts/desktop-config.test.mjs pins them.
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      // English only: the wizard's own texts are English (the app has one language), and a stable text on every button and page is what the installer's check drives.
      multiLanguageInstaller: false,
      createStartMenuShortcut: true,
      createDesktopShortcut: false,
      // Uninstalling removes the app and leaves the user's data (the settings, the database, the log in %LOCALAPPDATA%\AIM). With --delete-app-data the packager's uninstaller also removes %APPDATA%\AIM (Roaming), where AIM keeps nothing; AIM's own data stays either way.
      deleteAppDataOnUninstall: false,
      // The update is the whole installer: no blockmap, no differential package, and no elevation helper beside the program (it exists for per-machine installs).
      differentialPackage: false,
      packElevateHelper: false,
      // The orderly stop in place of the packager's forced one; `build/installer.nsh`, found in the build resources folder.
      include: 'installer.nsh',
      // `warningsAsErrors` is left at the packager's default (true), on purpose: it shows no compiler output unless DEBUG is set, so a warning in a script nobody has compiled would pass unseen
      // if this were off; on, the first build stops with the compiler's own message.
    },
  };
}

/** The platforms the configuration is made for, with the architectures each is built for (Node's platform names): there is no Windows on Arm app, and no Mac app. */
export const BUILT_ARCHES = { win32: ['x64'], linux: ['x64', 'arm64'] };

/**
 * The Linux blocks of the configuration, read by the packager for `--linux`: the AppImage of `arch` on the static runtime (toolset `appimage` 1.0.3: the file needs no libfuse2 on the user's
 * machine; its archive is named in scripts/build-desktop.mjs with the hash the packager holds for it). The names agree: the executable is `aim`, the application name Electron reports (`desktopName`)
 * is the shell's menu entry name and `.desktop` (apps/desktop/src/autostart.ts `ENTRY_NAME`), and the AppImage's own desktop entry carries it as `StartupWMClass` (the class of the window). The icons are the set
 * scripts/app-icons.mjs writes (`<n>x<n>.png`): the packager takes its own from that folder, and the same folder goes beside the archive for the shell, which copies the sizes into the user's icon folders.
 */
function linuxBlocks(arch) {
  return {
    toolsets: { appimage: '1.0.3' },
    linux: {
      target: [{ target: 'AppImage', arch: [arch] }],
      executableName: 'aim',
      icon: 'icons/linux',
      category: 'Graphics;Photography',
      desktop: { entry: { StartupWMClass: APP_ID } },
      artifactName: 'AIM-${version}-linux-${arch}.${ext}',
      extraResources: [{ from: path.join(APP, 'build', 'icons', 'linux'), to: 'icons/linux' }],
    },
  };
}

/**
 * The configuration for `version`, for `platform` (`win32` unless named) and `arch`. `serverDir` is the server folder to copy into `resources/aim/`, `outputDir` where the packager writes. Both default to the
 * build's own folders; a test hands others. `toolIds` are the tools left out of the copy: on Windows the installer's own archives carry them, on Linux none is left out (an AppImage has no installer
 * to add a tool later), so the default there is no tool and the whole server folder is copied.
 */
export function createConfig({ version = releaseVersion(), serverDir = SERVER_BUILD_DIR, outputDir = OUTPUT_DIR, platform = 'win32', arch = 'x64', toolIds = platform === 'win32' ? shippedToolIds(loadManifest(), WINDOWS_KEY) : [] } = {}) {
  if (BUILT_ARCHES[platform] === undefined) throw new Error(`there is no configuration for ${platform}: the desktop app is built for ${Object.keys(BUILT_ARCHES).join(' and ')}`);
  if (!BUILT_ARCHES[platform].includes(arch)) throw new Error(`${platform} has no ${arch} build: its builds are ${BUILT_ARCHES[platform].join(' and ')}`);
  const linux = platform === 'linux';
  return {
    appId: APP_ID,
    productName: PRODUCT_NAME,
    copyright: `Copyright © 2026 ${PUBLISHER}`,
    electronVersion: ELECTRON_VERSION,
    // The zip's hash, given to the packager's downloader: it then checks a cached or downloaded zip against it and never fetches the release's SHASUMS256.txt, which it otherwise fetches
    // on every build, cached zip or not. So a build with Electron's zip in the cache touches no network.
    electronDownload: { checksums: { ...ELECTRON_CHECKSUMS } },
    // The app's own version is the release's: the file names, `app.getVersion()` and the exe's version info all take it from here (package.json keeps the sprint's 1.N.0).
    // The name is the packaged package.json's only: the packager takes the install folder from the package's NAME where it does not use the product name (`getWindowsInstallationDirName`
    // in the packager's targets/targetUtil.js, used for NSIS's APP_FILENAME), and the workspace's `@aim/desktop` would make `%LOCALAPPDATA%\Programs\@aimdesktop`. The workspace package keeps its name.
    extraMetadata: { name: PRODUCT_NAME, version, ...(linux ? { desktopName: `${APP_ID}.desktop` } : {}) },
    directories: { output: outputDir, buildResources: 'build' },
    // The shell's two bundles and its two static pages, and package.json (the packager adds it). The shell has no runtime dependency: nothing of node_modules goes in.
    files: ['dist/**/*', 'static/**/*'],
    asar: true,
    // The shell's two pages stay outside the archive: with the fuse above off, a `file:` page is read from a plain folder (`app.asar.unpacked/static`, where boot.ts points the shell).
    asarUnpack: ['static/**'],
    // The packager rebuilds native modules for Electron's ABI unless told not to. AIM's own (better-sqlite3, sharp, argon2) run under AIM's own Node in the server folder, and the shell
    // has none. `npmRebuild: false` alone would still make the packager list the app's dependencies through `pnpm list` (and fail where pnpm is not on PATH, as with `corepack pnpm`
    // here); a `beforeBuild` that answers false is the packager's own way to say "node_modules are handled outside": no rebuild, no collection, no pnpm.
    beforeBuild: () => false,
    // The server folder, the notice and the licence beside the archive. A program cannot be started from inside an archive, so `aim/` (Node, the helper, the tools) is plain files.
    // The server folder is copied whole, except on Windows (`toolIds`): there the five optional tools are left out of the app's archive, because the installer carries each as an archive of
    // its own and unpacks the ticked ones after the app (installer.nsh); the build puts them back into the unpacked app and the zip (scripts/build-desktop.mjs), which stay whole.
    extraResources: [
      { from: serverDir, to: SERVER_FOLDER, filter: serverFilter(toolIds, platformKey(platform, arch)) },
      { from: path.join(ROOT, 'THIRD-PARTY-NOTICES.md'), to: 'THIRD-PARTY-NOTICES.md' },
      { from: path.join(ROOT, 'LICENSE'), to: 'LICENSE.txt' },
      { from: path.join(APP, 'build', 'icons', 'icon.png'), to: 'icons/icon.png' },
      { from: path.join(APP, 'build', 'icons', 'icon-unread.png'), to: 'icons/icon-unread.png' },
    ],
    electronFuses: { ...FUSES },
    // Where the app reads its updates: the GitHub release. With this set the packager writes `app-update.yml` into the app and the update file (`latest.yml`, `latest-linux.yml`,
    // `latest-linux-arm64.yml`) beside the installer or the AppImage. `--publish never` on every packager run still uploads nothing: the release is made by the release scripts.
    publish: { provider: 'github', owner: 'hotdog-studio', repo: 'aim' },
    ...(linux ? linuxBlocks(arch) : windowsBlocks()),
  };
}

export default createConfig();
