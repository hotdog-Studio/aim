// The packager's configuration for the desktop app (design 6.10, Task 221): electron-builder 26.18.1, pinned. `corepack pnpm build:desktop` (scripts/build-desktop.mjs)
// passes this file to it as `--config`; scripts/desktop-config.test.mjs pins every value below and checks the whole object against the packager's own schema.
//
// What it makes, in `dist/desktop/`: for Windows x64 the unpacked app, a per-user installer and a zip of the same folder; for Linux (x64 and arm64) the unpacked app and a .deb:
//   dist/desktop/win-unpacked/           AIM.exe, resources/app.asar (the shell: dist/main.cjs, dist/preload.cjs, static/) and resources/aim/ (the server folder)
//   dist/desktop/AIM-<version>-win-x64-setup.exe, dist/desktop/AIM-<version>-win-x64.zip
//   dist/desktop/linux-unpacked/         (arm64: linux-arm64-unpacked) aim, chrome-sandbox, resources/app.asar and resources/aim/ (the server folder)
//   dist/desktop/aim_<version>_amd64.deb, dist/desktop/aim_<version>_arm64.deb
// The packager takes the platform and the architecture from its command line (scripts/build-desktop.mjs): the `win` block is read for `--win`, the `linux` and `deb` blocks for `--linux`.
//
// Everything that needs a program from the internet is named in the report of Task 221 (and, for the Linux package, of Task 231); the settings that keep it short are the icons (an .ico for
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

// The Debian package's facts (design 6.10): exported so that what reads a built package back compares with these and not with a second copy.
/** The package's name: the file is `aim_<version>_<arch>.deb`, the control file's Package is this. */
export const PACKAGE_NAME = 'aim';
/** The control file's Section. */
export const PACKAGE_SECTION = 'graphics';
/** Maintainer and Vendor: a person's name; there is no address of hers anywhere in the project, so none is given. */
export const PACKAGE_MAINTAINER = PUBLISHER;
/** The control file's Homepage: the project's address (the one the changelog's links use). */
export const PACKAGE_HOMEPAGE = 'https://github.com/hotdog-Studio/aim';
/** The licence the package says (the packaged package.json's own `license`). */
export const PACKAGE_LICENSE = 'MIT';
/** The program's name on Linux: set explicitly, so that it never depends on how the packager turns the package's name into one. */
export const LINUX_EXECUTABLE = 'aim';
/** Where the package installs the app (the packager's own `/opt/<product name>`) and its program; `/usr/bin/aim` is made from it by the packager's post-install script. */
export const INSTALL_FOLDER = `/opt/${PRODUCT_NAME}`;
export const INSTALL_PROGRAM = `${INSTALL_FOLDER}/${LINUX_EXECUTABLE}`;
/** The `.deb`'s file name, in the packager's pattern: `${arch}` becomes amd64 or arm64 for a `.deb`. */
export const DEB_ARTIFACT_NAME = `${PACKAGE_NAME}_\${version}_\${arch}.\${ext}`;
/**
 * The `.deb`'s Depends. Setting the option REPLACES the packager's default list, so this repeats its nine (libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1,
 * libsecret-1-0) and adds perl and udisks2 (design 6.10) and libcups2, libasound2 and libgbm1 (libraries Electron loads that the default list lacks). Four have the name Ubuntu 24.04 gave the library
 * after its 64-bit time change (`t64`) as an alternative. The four `t64` names are not read from any source in this tree: the install test of a built package in debian:12 and ubuntu:24.04 proves them.
 */
export const DEB_DEPENDS = [
  'libgtk-3-0 | libgtk-3-0t64',
  'libnotify4',
  'libnss3',
  'libxss1',
  'libxtst6',
  'xdg-utils',
  'libatspi2.0-0 | libatspi2.0-0t64',
  'libuuid1',
  'libsecret-1-0',
  'perl',
  'udisks2',
  'libcups2 | libcups2t64',
  'libasound2 | libasound2t64',
  'libgbm1',
];
/**
 * The packager's own default Recommends for a .deb (its `getDefaultRecommends`: the tray's library), repeated here because giving `recommends` REPLACES that list. scripts/desktop-config.test.mjs
 * compares it with the installed packager's, so an upgrade that changes it is seen.
 */
export const DEB_DEFAULT_RECOMMENDS = ['libappindicator3-1'];
/**
 * The `.deb`'s Recommends: the packager's default, then `gphoto2`. The worker runs `gphoto2` by name for a USB camera (the PTP source), so the package asks apt for the distribution's own: apt installs
 * Recommends by default, and the distribution builds, updates and licenses it. Nothing of gphoto2 or libgphoto2 is bundled or fetched. A Recommends, not a Depends: an install with
 * `--no-install-recommends` works, and a camera source then says that the package `gphoto2` is missing.
 */
export const DEB_RECOMMENDS = [...DEB_DEFAULT_RECOMMENDS, 'gphoto2'];
/** The menu entry's file is `aim.desktop`; the packaged package.json's `desktopName` is the same name, which is what Electron names the app's windows and notifications by (its default would be `AIM.desktop`, from the product name). */
export const DESKTOP_NAME = `${LINUX_EXECUTABLE}.desktop`;
/** The menu entry's categories: Graphics, and Photography within it (the packager adds the last semicolon). */
export const DESKTOP_CATEGORIES = 'Graphics;Photography';
/** The folder of PNG files by size the packager takes as the package's icons (`<size>x<size>.png`, scripts/app-icons.mjs renders it), below the build resources folder. */
export { LINUX_ICON_FOLDER };
/** The maintainer scripts AIM adds: dpkg runs the pre-install one before it unpacks and the pre-removal one before it removes, each asking a running AIM to stop (apps/desktop/build/linux/). */
export const BEFORE_INSTALL_SCRIPT = path.join(APP, 'build', 'linux', 'aim-preinst.sh');
export const BEFORE_REMOVE_SCRIPT = path.join(APP, 'build', 'linux', 'aim-prerm.sh');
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
    // The Linux package needs two more facts in the packaged package.json: the packager takes the .deb's Homepage from the metadata's homepage and refuses to build without one, and Electron names the
    // app's windows and notifications by `desktopName`, which must be the menu entry's file name. Only the Linux configuration has them: the Windows installer writes a homepage into the uninstall
    // entry as four links (help, about, update and readme), so the Windows metadata stays what it always was.
    extraMetadata: { name: PRODUCT_NAME, version, ...(target === 'linux' ? { homepage: PACKAGE_HOMEPAGE, desktopName: DESKTOP_NAME } : {}) },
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
      // Uninstalling removes the app and leaves the user's data (the settings, the database, the log): nothing here is deleted unless the user passes --delete-app-data.
      deleteAppDataOnUninstall: false,
      // No auto-update in this release: no blockmap, no differential package, and no elevation helper beside the program (it exists for per-machine installs).
      differentialPackage: false,
      packElevateHelper: false,
      // The orderly stop in place of the packager's forced one (design 6.10); `build/installer.nsh`, found in the build resources folder.
      include: 'installer.nsh',
      // `warningsAsErrors` is left at the packager's default (true), on purpose: it shows no compiler output unless DEBUG is set, so a warning in a script nobody has compiled would pass unseen
      // if this were off; on, the first build stops with the compiler's own message.
    },
    // The Linux package: a .deb alone, for the architecture the command line names (`--x64` or `--arm64`). The packager's own post-install and post-removal scripts stay as they are (the
    // /usr/bin link through update-alternatives, Chromium's sandbox, the AppArmor profile); AIM adds a pre-install and a pre-removal script (below), which ask a running AIM to stop.
    linux: {
      target: [{ target: 'deb' }],
      executableName: LINUX_EXECUTABLE,
      // A folder of PNG files named by size, which the packager installs into the icon theme as they are: given a single picture it would run an icon tool, which it downloads.
      icon: LINUX_ICON_FOLDER,
      category: DESKTOP_CATEGORIES,
      // The menu entry is named by the packaged package.json's `desktopName` (extraMetadata above) and carries it as StartupWMClass, so that the windows belong to it. What a real desktop does with that
      // (grouping the windows under the entry's icon, showing a notification's source) is not shown by anything here.
      syncDesktopName: true,
    },
    deb: {
      packageName: PACKAGE_NAME,
      packageCategory: PACKAGE_SECTION,
      maintainer: PACKAGE_MAINTAINER,
      vendor: PACKAGE_MAINTAINER,
      synopsis: 'AIM, the Automatic Import Machine',
      artifactName: DEB_ARTIFACT_NAME,
      depends: [...DEB_DEPENDS],
      recommends: [...DEB_RECOMMENDS],
      // Straight to fpm, which writes each file as the whole preinst and prerm: dpkg calls them with its own arguments (no upgrade-only script).
      fpm: ['--before-install', BEFORE_INSTALL_SCRIPT, '--before-remove', BEFORE_REMOVE_SCRIPT],
    },
  };
}

export default createConfig();
