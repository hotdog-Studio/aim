// The packager's configuration for the desktop app (design 6.10, Task 221): electron-builder 26.18.1, pinned. `corepack pnpm build:desktop` (scripts/build-desktop.mjs)
// passes this file to it as `--config`; scripts/desktop-config.test.mjs pins every value below and checks the whole object against the packager's own schema.
//
// What it makes, in `dist/desktop/`: for Windows x64 the unpacked app, a per-user installer and a zip of the same folder; for Linux (x64 and arm64) the unpacked app alone (the .deb is gone; the Linux desktop app will ship as an AppImage):
//   dist/desktop/win-unpacked/           AIM.exe, resources/app.asar (the shell: dist/main.cjs, dist/preload.cjs, static/) and resources/aim/ (the server folder)
//   dist/desktop/AIM-<version>-win-x64-setup.exe, dist/desktop/AIM-<version>-win-x64.zip
//   dist/desktop/linux-unpacked/         (arm64: linux-arm64-unpacked) aim, chrome-sandbox, resources/app.asar and resources/aim/ (the server folder)
// The packager takes the platform and the architecture from its command line (scripts/build-desktop.mjs): the `win` block is read for `--win`, the `linux` block for `--linux`.
//
// Everything that needs a program from the internet is named in the report of Task 221; the settings that keep it short are the icons (an .ico for
// Windows, a folder of PNG files by size for Linux, so that the packager runs no icon tool) and the unsigned Windows build below.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { LINUX_ICON_FOLDER } from './linux-icons.mjs';
import { ELECTRON_CHECKSUMS, ELECTRON_VERSION, electronZipName } from './packager-pins.mjs';

const APP = import.meta.dirname;
const ROOT = path.join(APP, '..', '..');

/** The application id: the GitHub organisation's own name (hyphenated), the project and the product. Windows keys the install, the uninstall entry and the shortcuts on it. */
export const APP_ID = 'io.github.hotdog-studio.aim';
/** The product's name: the program is `AIM.exe`, the install folder `AIM`, the Start menu entry `AIM`; on Linux it names Electron's own data folder. */
export const PRODUCT_NAME = 'AIM';
/** The publisher: a person (the exe's company name and the uninstall entry's publisher come from the app's package.json `author`), no company. */
export const PUBLISHER = 'Thomas Southcott';
// Electron's version (the installed package's own: a test compares them; the packager would otherwise read it from node_modules), its zips' names and their SHA-256 are pinned in
// apps/desktop/packager-pins.mjs, which the build and the lane image's fetcher read too; they are exported from here as they always were.
export { ELECTRON_CHECKSUMS, ELECTRON_VERSION, electronZipName };
/** Electron's zip for Windows x64, and its SHA-256 in ELECTRON_CHECKSUMS. */
export const ELECTRON_ZIP = electronZipName('win32', 'x64');

// The Linux app's facts (design 6.10): exported so that what reads a built app back compares with these and not with a second copy.
/** The program's name on Linux: set explicitly, so that it never depends on how the packager turns the package's name into one. */
export const LINUX_EXECUTABLE = 'aim';
/** The menu entry's file would be `aim.desktop`. No target makes a menu entry today (the `dir` target writes no desktop file; the entry, its categories and its icons are kept for the AppImage). The packaged package.json's `desktopName` is the same name, and that alone acts now: it is what Electron names the app's windows and notifications by (its default would be `AIM.desktop`, from the product name). */
export const DESKTOP_NAME = `${LINUX_EXECUTABLE}.desktop`;
/** The menu entry's categories: Graphics, and Photography within it (the packager adds the last semicolon). No target makes the entry today; kept for the AppImage. */
export const DESKTOP_CATEGORIES = 'Graphics;Photography';
/** The folder of PNG files by size the packager takes as the package's icons (`<size>x<size>.png`, scripts/app-icons.mjs renders it), below the build resources folder. */
export { LINUX_ICON_FOLDER };
/** The server folder's place inside `resources/`: `<resources>/aim` is where the shell looks (design 6.1). */
export const SERVER_FOLDER = 'aim';
/** Where the build puts the server folder before the packager copies it into the app (scripts/build-desktop.mjs makes it with `build:app --with-node`). */
export const SERVER_BUILD_DIR = path.join(ROOT, 'dist', 'desktop-aim');
/** Where the packager writes: the unpacked app, the installer and the zip. */
export const OUTPUT_DIR = path.join(ROOT, 'dist', 'desktop');

/**
 * Electron's fuses (design 6.10; the shell's security review): a packaged AIM cannot be turned into a general-purpose runtime.
 * - `runAsNode: false`: `ELECTRON_RUN_AS_NODE` is not honoured, so `AIM.exe` never runs as a plain Node that runs anyone's script.
 * - `enableNodeOptionsEnvironmentVariable: false`: `NODE_OPTIONS` (and `NODE_EXTRA_CA_CERTS`) are ignored.
 * - `enableNodeCliInspectArguments: false`: `--inspect` and its kin are ignored, and SIGUSR1 starts no inspector.
 * - `onlyLoadAppFromAsar: true`: the app code is `resources/app.asar` and nothing else (no loose `resources/app` folder takes its place).
 * - `enableEmbeddedAsarIntegrityValidation: true`: the archive's header hash, which the packager writes into the program, is checked when the archive loads (Electron 30 and later).
 * One set for every platform. Whether the Linux app starts with all five is shown by the app smoke (Task 232), not here.
 * The server folder is outside the archive and is not covered: it is plain files, started by AIM's own Node as a child process, never by Electron.
 */
export const FUSES = {
  runAsNode: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  onlyLoadAppFromAsar: true,
  enableEmbeddedAsarIntegrityValidation: true,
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
 * The configuration for `version`. `serverDir` is the server folder to copy into `resources/aim/`, `outputDir` where the packager writes. Both default to the
 * build's own folders; a test hands others. `target` is `win` (the default export of this file: what the Windows packager reads) or `linux` (the default export of
 * electron-builder.linux.config.mjs): the two differ in the packaged package.json's metadata alone, which the Windows installer would otherwise show (below).
 */
export function createConfig({ version = releaseVersion(), serverDir = SERVER_BUILD_DIR, outputDir = OUTPUT_DIR, target = 'win' } = {}) {
  return {
    appId: APP_ID,
    productName: PRODUCT_NAME,
    copyright: `Copyright © 2026 ${PUBLISHER}`,
    electronVersion: ELECTRON_VERSION,
    // The zip's hash, given to the packager's downloader: it then checks a cached or downloaded zip against it and never fetches the release's SHASUMS256.txt, which it otherwise fetches
    // on every build, cached zip or not. So a build with Electron's zip in the cache touches no network.
    electronDownload: { checksums: { ...ELECTRON_CHECKSUMS } },
    // The app's own version is the release's: the file names, `app.getVersion()` and the exe's version info all take it from here (package.json keeps the sprint's 1.N.0).
    // The name is the packaged package.json's only: a one-click per-user installer takes its install folder from the package's NAME, not the product name (`getWindowsInstallationDirName`
    // in the packager's targets/targetUtil.js, used for NSIS's APP_FILENAME), and the workspace's `@aim/desktop` would make `%LOCALAPPDATA%\Programs\@aimdesktop`. The workspace package keeps its name.
    // The Linux app needs one more fact in the packaged package.json: Electron names the app's windows and notifications by `desktopName`, which must be the menu entry's file name. Only the Linux
    // configuration has it, so the Windows metadata stays what it always was.
    extraMetadata: { name: PRODUCT_NAME, version, ...(target === 'linux' ? { desktopName: DESKTOP_NAME } : {}) },
    directories: { output: outputDir, buildResources: 'build' },
    // The shell's two bundles and its two static pages, and package.json (the packager adds it). The shell has no runtime dependency (design 6.1): nothing of node_modules goes in.
    files: ['dist/**/*', 'static/**/*'],
    asar: true,
    // The packager rebuilds native modules for Electron's ABI unless told not to. AIM's own (better-sqlite3, sharp, argon2) run under AIM's own Node in the server folder, and the shell
    // has none. `npmRebuild: false` alone would still make the packager list the app's dependencies through `pnpm list` (and fail where pnpm is not on PATH, as with `corepack pnpm`
    // here); a `beforeBuild` that answers false is the packager's own way to say "node_modules are handled outside": no rebuild, no collection, no pnpm.
    beforeBuild: () => false,
    // The server folder, the notice and the licence beside the archive. A program cannot be started from inside an archive, so `aim/` (Node, the helper, the tools) is plain files.
    extraResources: [
      { from: serverDir, to: SERVER_FOLDER },
      { from: path.join(ROOT, 'THIRD-PARTY-NOTICES.md'), to: 'THIRD-PARTY-NOTICES.md' },
      { from: path.join(ROOT, 'LICENSE'), to: 'LICENSE.txt' },
      { from: path.join(APP, 'build', 'icons', 'icon.png'), to: 'icons/icon.png' },
      { from: path.join(APP, 'build', 'icons', 'icon-unread.png'), to: 'icons/icon-unread.png' },
    ],
    electronFuses: { ...FUSES },
    // No update server: the packager writes no `app-update.yml` into the app (it would otherwise guess one from the repository) and nothing is published.
    publish: null,
    // No `toolsets`: the packager's defaults. In 26.18.1 an unsigned Windows build fetches no `winCodeSign` archive at all (the icon and the version are put into AIM.exe in JavaScript,
    // `util/resEdit.js`; signtool and the Windows Kits are reached only through signing and the AppX target), and NSIS is its legacy toolset (nsis-3.0.4.1 and its resources).
    win: {
      target: [
        { target: 'nsis', arch: ['x64'] },
        { target: 'zip', arch: ['x64'] },
      ],
      // A 256 pixel .ico, rendered by scripts/app-icons.mjs: given as an .ico the packager converts nothing, so it fetches no icon tool.
      icon: 'icons/icon.ico',
      // The two .ico files of the program's own window and tray: Windows only (the Linux package carries none).
      extraResources: [
        { from: path.join(APP, 'build', 'icons', 'icon.ico'), to: 'icons/icon.ico' },
        { from: path.join(APP, 'build', 'icons', 'icon-unread.ico'), to: 'icons/icon-unread.ico' },
      ],
      // The program asks for no elevation (the manifest says asInvoker).
      requestedExecutionLevel: 'asInvoker',
      // Unsigned (D111, D120): nothing is signed and no certificate is configured. Say so, so that the packager does not look at every program of the server folder (node.exe, ffmpeg.exe, ...)
      // to sign it, and never changes one of them. The icon and the version are still put into AIM.exe.
      signExecutable: false,
      artifactName: 'AIM-${version}-win-${arch}.${ext}',
    },
    nsis: {
      artifactName: 'AIM-${version}-win-${arch}-setup.${ext}',
      // One click, for the signed-in user only: no choice of folder, Start menu and uninstall entries. What keeps it from asking for administrator rights is `perMachine: false` with
      // `oneClick` (the installer's template then says `RequestExecutionLevel user`). `allowElevation` is read only by the assisted installer; it is a no-op here and stays as a statement.
      oneClick: true,
      perMachine: false,
      allowElevation: false,
      createStartMenuShortcut: true,
      createDesktopShortcut: false,
      runAfterFinish: true,
      // Uninstalling removes the app and leaves the user's data (the settings, the database, the log in %LOCALAPPDATA%\AIM). With --delete-app-data the packager's uninstaller also removes %APPDATA%\AIM (Roaming), where AIM keeps nothing; AIM's own data stays either way.
      deleteAppDataOnUninstall: false,
      // No auto-update in this release: no blockmap, no differential package, and no elevation helper beside the program (it exists for per-machine installs).
      differentialPackage: false,
      packElevateHelper: false,
      // The orderly stop in place of the packager's forced one (design 6.10); `build/installer.nsh`, found in the build resources folder.
      include: 'installer.nsh',
      // `warningsAsErrors` is left at the packager's default (true), on purpose: it shows no compiler output unless DEBUG is set, so a warning in a script nobody has compiled would pass unseen
      // if this were off; on, the first build stops with the compiler's own message.
    },
    // The Linux app: the unpacked folder alone, for the architecture the command line names (`--x64` or `--arm64`), until the AppImage (Sprint 20): the `dir` target says so, where the packager's
    // own default for Linux would be an AppImage. There is no package block.
    linux: {
      target: [{ target: 'dir' }],
      executableName: LINUX_EXECUTABLE,
      // A folder of PNG files named by size, which the packager installs into the icon theme as they are: given a single picture it would run an icon tool, which it downloads.
      icon: LINUX_ICON_FOLDER,
      category: DESKTOP_CATEGORIES,
      // No target makes a menu entry today (the `dir` target writes no `aim.desktop`), so the category, the icons and `syncDesktopName` are kept for the AppImage. `desktopName` of the packaged
      // package.json (extraMetadata above) acts already: Electron names the app's windows and notifications by it. What a real desktop does with it (grouping the windows under the entry's icon,
      // showing a notification's source) is not shown by anything here.
      syncDesktopName: true,
    },
  };
}

export default createConfig();
