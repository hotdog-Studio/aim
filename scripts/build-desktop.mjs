#!/usr/bin/env node
// scripts/build-desktop.mjs — the desktop app, built:
//
//   corepack pnpm build:desktop [--dir] [--fetch] [--target=win|linux] [--arch=x64|arm64]
//
//   dist/desktop/win-unpacked/                     the unpacked Windows app: AIM.exe, resources/app.asar (the shell), resources/aim/ (the server folder)
//   dist/desktop/AIM-<version>-win-x64-setup.exe   the per-user installer
//   dist/desktop/AIM-<version>-win-x64.zip         the same folder as a zip
//   dist/desktop/latest.yml                        the update file the app reads (the packager writes it beside the installer, and `app-update.yml` into the app, because the configuration names a `publish`)
//   dist/desktop/linux-unpacked/                   the unpacked Linux app (linux-arm64-unpacked for arm64): aim, resources/app.asar, resources/aim/
//   dist/desktop/AIM-<version>-linux-<x86_64|arm64>.AppImage   the Linux app as one file
//   dist/desktop/latest-linux.yml (latest-linux-arm64.yml for arm64)   its update file
//
// `--dir` stops after the unpacked app. The Windows app is built for x64 only (there is no Windows on Arm) and on Windows; the Linux app for x64 and arm64, on a Linux machine of that architecture.
// A Linux build runs the packager twice: first for the unpacked app alone, then the layout, the required files and the floor of the system's libraries are checked over that folder (scripts/elf-needs.mjs),
// and only then is the AppImage made from it (`--prepackaged`), so an app that would not start on the oldest system the app supports is never made into an AppImage. Every tool stays inside it: an AppImage has no
// installer to add one later. The steps of a Windows build, in order: the app's icons (scripts/app-icons.mjs), the shell's two bundles (`@aim/desktop build`), the server folder with AIM's own Node (`build:app --with-node` into
// dist/desktop-aim: the packager copies it to resources/aim), the list of what the installer installs (scripts/installer-components.mjs writes apps/desktop/build/installer-components.nsh from the tools manifest, the Electron pin and the server folder's ExifTool: the installer's components page), then electron-builder with the configuration (apps/desktop/electron-builder.config.mjs). Then the
// unpacked app is checked (`checkLayout`) and the build fails when something is wrong.
//
// The packager downloads programs (Electron's own, and for a full Windows build 7-Zip and NSIS) into its
// caches. A build never does that by surprise: without `--fetch` the script first checks that every file the packager would look for is in its cache and stops, before any slow step,
// naming what is missing and the command that fetches it; with `--fetch` the packager may download, once. The server
// folder needs AIM's own Node (`corepack pnpm tools:fetch --only=node`) and every program the build ships (`corepack pnpm tools:fetch`, fetched already on the development PC);
// both are looked for where `AIM_BUNDLED_TOOLS_DIR` names, else in the checkout's `vendor/tools/<platform>-<arch>`, and a build that cannot find them stops before it builds anything.
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { LINUX_ICON_SIZES, loadSharp, renderIcons } from './app-icons.mjs';
import { ELECTRON_CHECKSUMS, ELECTRON_VERSION, electronZipName } from '../apps/desktop/packager-pins.mjs';
import { appImageFileName, updateFileName, WINDOWS_UPDATE_FILE } from './appimage-names.mjs';
import { buildApp, findFetchedNode, findFetchedTools, findLinks, realRun, versionOf } from './build-app.mjs';
import { FLOOR, checkPath } from './elf-needs.mjs';
import { writeComponentsInclude } from './installer-components.mjs';
import { ARCHIVES_FOLDER, makeToolArchives, restoreTools, shippedToolIds } from './installer-tools.mjs';
import { modulesWord, nativeModuleProblems } from './native-modules.mjs';
import { removeWaitingSync } from './remove-waiting.mjs';
import { toolLinkProblem } from './tool-links.mjs';
import { copyrightPackages, missingTexts, pointerProblems } from './tools-licence.mjs';
import { MARKER, loadManifest, platformKey, toolsOf } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const APP = path.join(ROOT, 'apps', 'desktop');

/** The packager's configuration and the folder it writes to (apps/desktop/electron-builder.config.mjs holds the same path, and the server folder it copies in: `dist/desktop-aim`, which `build` below makes). */
export const CONFIG_FILE = path.join(APP, 'electron-builder.config.mjs');
export const OUTPUT_DIR = path.join(ROOT, 'dist', 'desktop');
export const ICON_DIR = path.join(APP, 'build', 'icons');

/** What is built when nothing says otherwise: the Windows app for x64. */
export const BUILT = { target: 'win', arch: 'x64' };

/** The platform name of each target, as Node and the manifest's keys spell it (`<platform>-<arch>`). */
const PLATFORMS = { win: 'win32', linux: 'linux' };

/** The platform of a target (`win` or `linux`), or undefined for a target there is no build for. */
export const platformOf = (target) => PLATFORMS[target];

const USAGE = 'usage: corepack pnpm build:desktop [--dir] [--fetch] [--target=win|linux] [--arch=x64|arm64]';

/** A command line the script refuses: the message says what and why, and is all that is printed. */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * The options of a command line, `{ dirOnly, target, arch, fetch }`: the target is `win` and the arch `x64` unless named; `fetch` (default false) lets the packager download. Refuses, with a message,
 * an unknown argument (`--from` is one), target or arch, and `--arch=arm64` for Windows (no Windows on Arm). Which machine may build the target is `hostProblem`'s to say.
 */
export function parseArgs(argv) {
  const options = { dirOnly: false, target: BUILT.target, arch: BUILT.arch, fetch: false };
  for (const arg of argv) {
    if (arg === '--dir') options.dirOnly = true;
    else if (arg === '--fetch') options.fetch = true;
    else if (arg === '--') continue; // `corepack pnpm build:desktop -- --dir`: some package-manager versions hand the separator on
    else if (arg.startsWith('--target=')) options.target = arg.slice('--target='.length);
    else if (arg.startsWith('--arch=')) options.arch = arg.slice('--arch='.length);
    else throw new UsageError(`unknown argument '${arg}'; ${USAGE}`);
  }
  refuseUnbuilt(options);
  return options;
}

/** Refuses the targets, architectures and combinations there is no build for. */
function refuseUnbuilt({ target, arch }) {
  if (platformOf(target) === undefined) {
    throw new UsageError(`unknown target '${target}': the target is win or linux (there is no Mac app); ${USAGE}`);
  }
  if (!['x64', 'arm64'].includes(arch)) {
    throw new UsageError(`unknown arch '${arch}': the architecture is x64 or arm64; ${USAGE}`);
  }
  if (target === 'win' && arch === 'arm64') {
    throw new UsageError('--arch=arm64 is not built for Windows: there is no Windows on Arm app');
  }
}

/**
 * Why this machine cannot build `options`, as a sentence; undefined when it can. The Windows app: Windows x64 (the helper is compiled with Windows' own C# compiler and the tools fetched are x64
 * ones). The Linux app: Linux of the same architecture (the server folder holds the native modules and the programs of the machine it is built on).
 */
export function hostProblem({ target, arch }, platform = process.platform, hostArch = process.arch) {
  if (target === 'linux') return linuxHostProblem({ arch, platform, hostArch });
  if (platform !== 'win32') return `the Windows app is built on Windows (AIM's helper is compiled with Windows' own C# compiler); this is ${platform}`;
  if (hostArch !== arch) return `the Windows ${arch} app is built on an x64 machine (the fetched programs and Node are x64 ones); this is ${hostArch}`;
  return undefined;
}

/** Why `platform` and `hostArch` cannot build the Linux app of `arch`, as a sentence; undefined when they can. */
function linuxHostProblem({ arch, platform, hostArch }) {
  if (platform !== 'linux') return `the Linux app is built on Linux (its programs and native modules are the ones of the machine that builds it); this is ${platform}`;
  if (hostArch !== arch) return `the Linux ${arch} app is built on an ${arch} machine (the programs and native modules it holds are the ones of the machine that builds it); this is ${hostArch}`;
  return undefined;
}

/**
 * The file names of a build of `version` for `platform` (`win32` unless named): what the packager's `artifactName` patterns expand to (a test compares them). Windows: `{ unpacked, installer, zip, updateFile }`.
 * Linux: `{ unpacked, appImage, updateFile }`, the AppImage named by the one rule the container build copies it out by (scripts/appimage-build.mjs). `updateFile` is the file the updater reads, which the packager
 * writes beside the installer or the AppImage because the configuration names a `publish` (`latest.yml`; `latest-linux.yml`, `latest-linux-arm64.yml`).
 */
export function artifactNames(version, arch = BUILT.arch, platform = 'win32') {
  if (platform === 'linux') return { unpacked: arch === 'x64' ? 'linux-unpacked' : `linux-${arch}-unpacked`, appImage: appImageFileName(version, arch), updateFile: updateFileName(arch) };
  return {
    unpacked: 'win-unpacked',
    installer: `AIM-${version}-win-${arch}-setup.exe`,
    zip: `AIM-${version}-win-${arch}.zip`,
    updateFile: WINDOWS_UPDATE_FILE,
  };
}

// ── The check of the unpacked app ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The files the unpacked Windows app must hold, relative to its folder: the program, the licences, the server folder (what `start.mjs` starts and what it needs). */
export const REQUIRED_FILES = [
  'AIM.exe',
  'LICENSE.electron.txt',
  'LICENSES.chromium.html',
  'resources/app.asar',
  'resources/app.asar.unpacked/static/starting.html',
  'resources/app.asar.unpacked/static/failed.html',
  'resources/THIRD-PARTY-NOTICES.md',
  'resources/LICENSE.txt',
  'resources/icons/icon.ico',
  'resources/icons/icon.png',
  'resources/icons/icon-unread.png',
  'resources/icons/icon-unread.ico',
  'resources/aim/start.mjs',
  'resources/aim/web-entry.mjs',
  'resources/aim/lan-door.mjs',
  'resources/aim/VERSION',
  'resources/aim/node/node.exe',
  'resources/aim/node/LICENSE',
  'resources/aim/helper/aim-helper.exe',
  'resources/aim/worker/dist/main.mjs',
  'resources/aim/web/apps/web/server.js',
];

/**
 * The files the unpacked Linux app must hold, relative to its folder; `<key>` is the platform folder of the tools, `linux-<arch>` (`requiredFiles` writes it). The program is `aim`; the icons of every size
 * the shell copies into the user's icon folders; the server folder with AIM's own Node, and the list of the programs the build ships (`shipped-programs.txt`, which the tools step writes).
 */
export const REQUIRED_FILES_LINUX = [
  'aim',
  'LICENSE.electron.txt',
  'LICENSES.chromium.html',
  'resources/app.asar',
  'resources/app.asar.unpacked/static/starting.html',
  'resources/app.asar.unpacked/static/failed.html',
  'resources/THIRD-PARTY-NOTICES.md',
  'resources/LICENSE.txt',
  'resources/icons/icon.png',
  'resources/icons/icon-unread.png',
  ...LINUX_ICON_SIZES.map((size) => `resources/icons/linux/${size}x${size}.png`),
  'resources/aim/start.mjs',
  'resources/aim/web-entry.mjs',
  'resources/aim/lan-door.mjs',
  'resources/aim/VERSION',
  'resources/aim/node/bin/node',
  'resources/aim/node/LICENSE',
  'resources/aim/tools/<key>/shipped-programs.txt',
  'resources/aim/worker/dist/main.mjs',
  'resources/aim/web/apps/web/server.js',
];

/** The files the unpacked app of `platform` and `arch` must hold. */
export const requiredFiles = (platform, arch) => (platform === 'linux' ? REQUIRED_FILES_LINUX.map((file) => file.replace('<key>', platformKey('linux', arch))) : REQUIRED_FILES);

/** The files the shell's archive (`resources/app.asar`) must hold: its two bundles, its two static pages and its package.json (the two pages are also unpacked, `asarUnpack`: the shell loads them from `resources/app.asar.unpacked/static`, so they are in the required files too). */
export const REQUIRED_IN_ARCHIVE = ['package.json', 'dist/main.cjs', 'dist/preload.cjs', 'static/starting.html', 'static/failed.html'];

/**
 * What an asar archive holds: `{ files, links }`, the paths of its files and of its links, from its header (4 bytes: 4, 4 bytes: the header's size, then a pickled
 * string: its length at byte 12 and the JSON from byte 16). Only the header is read.
 */
export function asarEntries(bytes) {
  const header = JSON.parse(bytes.subarray(16, 16 + bytes.readUInt32LE(12)).toString('utf8'));
  const files = [];
  const links = [];
  const walk = (node, prefix) => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      const at = prefix === '' ? name : `${prefix}/${name}`;
      if (child.files !== undefined) walk(child, at);
      else if (child.link === undefined) files.push(at);
      else links.push(at);
    }
  };
  walk(header, '');
  return { files, links };
}

/** The lstat of `file`, or undefined when there is nothing there. */
function statOf(file) {
  try {
    return lstatSync(file);
  } catch {
    return undefined;
  }
}

/** The problems of the shell's archive, as sentences: it must be readable, hold REQUIRED_IN_ARCHIVE and no link. `tag` names it in each. */
function archiveProblems(archive, tag) {
  let entries;
  try {
    entries = asarEntries(readFileSync(archive));
  } catch (error) {
    return [`${tag}: ${archive} is not an archive the check can read (${error instanceof Error ? error.message : String(error)})`];
  }
  const problems = REQUIRED_IN_ARCHIVE.filter((name) => !entries.files.includes(name)).map((name) => `${tag}: the shell's archive holds no ${name}`);
  if (entries.links.length > 0) problems.push(`${tag}: the shell's archive holds ${entries.links.length} link(s), for example ${entries.links[0]}`);
  return problems;
}

/**
 * The problems of the tools folder of a server folder: `tools/<platform>-<arch>` must exist and hold at least one tool (no tool is silently absent on a target). `where` names the
 * folder in the message (`resources/aim` inside the app, `dist/desktop-aim` before the packager runs).
 */
export function toolsProblems(serverDir, key, where = 'the server folder') {
  const tools = path.join(serverDir, 'tools', key);
  const stats = statOf(tools);
  if (!stats?.isDirectory()) return [`${where} has no tools folder (tools/${key}): run corepack pnpm tools:fetch, then build again`];
  if (readdirSync(tools).length === 0) return [`${where}: tools/${key} is empty: run corepack pnpm tools:fetch, then build again`];
  return [];
}

/** The problems of the server folder's VERSION: it must say `version`. */
function versionProblems(appDir, version) {
  const file = path.join(appDir, 'resources', 'aim', 'VERSION');
  if (statOf(file) === undefined) return [];
  const said = readFileSync(file, 'utf8').trim();
  return said === version ? [] : [`resources/aim/VERSION says ${said}, not ${version}`];
}

/** What the layout check reads of links: the finder of the links of a folder and the packager's rule for one in a tool's folder. */
const LINK_IO = { findLinks, toolLinkProblem };

/**
 * The problems of an unpacked app, as sentences (an empty list when it is right): every file of the required list of `platform` (`win32` unless named) is a plain file; the shell's archive holds its bundles and
 * pages; the server folder's VERSION is `version`; its tools folder holds a tool, and each of `toolIds` (the optional tools, put back after the packager) holds its marker; no folder `resources/app` stands beside the archive (the packager's fuse loads only the archive); and
 * the links: a Windows app holds none (a link would not survive the installer or a zip); a Linux app holds a link only inside a tool's folder, where the rule of scripts/tool-links.mjs (relative, leading inside that folder) accepts it.
 * `io` is the seam for the links, `{ findLinks, toolLinkProblem }`: the real ones unless given. `tools` (a Linux build: the manifest's tools of the key) makes the check ask each tool that ships for its licence texts
 * (`textProblems`): a build whose app lacks a program's text is not made. A Windows app is not asked: its installer's archives refuse a tool without its texts (scripts/installer-tools.mjs), and the list of required files, and the line the app smoke matches, stay as they are.
 */
export function checkLayout(appDir, { version, arch = BUILT.arch, platform = 'win32', key = platformKey(platform, arch), toolIds = [], tools, io = LINK_IO } = {}) {
  if (statOf(appDir) === undefined) return [`${appDir} does not exist: the packager made no unpacked app`];
  const problems = [];
  for (const file of requiredFiles(platform, arch)) {
    const stats = statOf(path.join(appDir, ...file.split('/')));
    if (stats === undefined) problems.push(`${file} is missing`);
    else if (!stats.isFile()) problems.push(`${file} is not a plain file`);
  }
  if (statOf(path.join(appDir, 'resources', 'app')) !== undefined) problems.push('resources/app exists beside the archive: the app is the archive only');
  if (statOf(path.join(appDir, 'resources', 'app.asar')) !== undefined) problems.push(...archiveProblems(path.join(appDir, 'resources', 'app.asar'), 'resources/app.asar'));
  problems.push(...toolsProblems(path.join(appDir, 'resources', 'aim'), key, 'resources/aim'));
  // The optional tools are left out of the packager's copy and put back after it: each must be there whole again (its marker is written last by the fetch).
  for (const id of toolIds) {
    if (statOf(path.join(appDir, 'resources', 'aim', 'tools', key, id, MARKER)) === undefined) problems.push(`resources/aim/tools/${key}/${id}/${MARKER} is missing: the tool was not put back after the packager`);
  }
  if (version !== undefined) problems.push(...versionProblems(appDir, version));
  if (tools !== undefined) problems.push(...textProblems(appDir, key, tools));
  problems.push(...linkProblems(appDir, { platform, key, io }));
  return problems;
}

/**
 * The problems of the licence texts of the tools an unpacked app ships: each text the manifest names for a tool that ships must be a plain file in the tool's folder (`resources/aim/tools/<key>/<tool>/...`), a set's
 * `usr/share/common-licenses` must be a folder holding a plain file, and so must be the copyright file of each package of the set that the set's marker says kept its own. Each problem names the path in the app and the tool.
 */
function textProblems(appDir, key, tools) {
  return Object.entries(tools).flatMap(([name, tool]) => {
    if (tool.ships === false) return [];
    const folder = path.join(appDir, 'resources', 'aim', 'tools', key, name);
    return missingTexts(folder, tool).map((gap) => `resources/aim/tools/${key}/${name}/${gap.path} ${gap.problem}: ${textWords(name, gap)} not in the app; run corepack pnpm tools:fetch, then build again`);
  });
}

/** What a text that an app lacks is, in words: `gap` is one of `missingTexts` for the tool `name`. */
function textWords(name, gap) {
  if (gap.part !== undefined) return `the copyright file of ${gap.part} in ${name} is`;
  if (gap.path === MARKER) return `the marker of ${name}, which says which copyright files it holds, is`;
  return gap.path === 'usr/share/common-licenses' ? `the common licence texts of ${name} are` : `the licence text of ${name} is`;
}

/**
 * The problems of the pointers of the sets an unpacked app ships (an empty list when every one leads to a text): in the folder of each set that ships, every common text that the copyright file of a package
 * of the set names (`/usr/share/common-licenses/<name>`) must be carried by the set, as the fetch proves of the folder it makes. Each problem is the sentence of `pointerProblems`, which names the set,
 * the package and the text. Async, as `pointerProblems` is, so it is asked beside `checkLayout`, which is not. A set whose folder is not in the app has no pointers to read: `checkLayout` names what
 * is missing of it (its marker and its common texts), so it is left to that list and not read here.
 */
export async function licencePointerProblems(appDir, key, tools) {
  const sets = Object.entries(tools)
    .filter(([, tool]) => tool.kind === 'deb-set' && tool.ships !== false)
    .map(([name]) => ({ name, stage: path.join(appDir, 'resources', 'aim', 'tools', key, name) }))
    .filter(({ stage }) => statOf(stage)?.isDirectory() === true);
  const found = await Promise.all(sets.map(({ name, stage }) => pointerProblems({ set: name, stage, packages: copyrightPackages(stage) ?? [] })));
  return found.flat();
}

/**
 * The problems of the symbolic links of an unpacked app. Windows: every link is one. Linux: a link is accepted only below `resources/aim/tools/<key>/<tool>/` and only when the rule for a link in a tool's folder
 * (the tool's own folder, which the link must lead inside) accepts it; every other link is a problem that names it.
 */
function linkProblems(appDir, { platform, key, io }) {
  const found = io.findLinks(appDir);
  if (platform !== 'linux') return found.map((link) => `${path.relative(appDir, link)} is a symbolic link or junction: the app holds copies only`);
  return found.flatMap((link) => {
    const relative = path.relative(appDir, link).split(path.sep).join('/');
    const [resources, aim, tools, platformFolder, tool, ...inside] = relative.split('/');
    if (resources !== 'resources' || aim !== 'aim' || tools !== 'tools' || platformFolder !== key || tool === undefined || inside.length === 0) {
      return [`${relative} is a symbolic link outside a tool's folder: the app holds links only inside resources/aim/tools/${key}/<tool>, leading inside that tool's folder`];
    }
    const problem = io.toolLinkProblem(path.join(appDir, 'resources', 'aim', 'tools', platformFolder, tool), link);
    return problem === undefined ? [] : [problem];
  });
}

/** The problems of the packager's output folder after a full build: on Windows the installer, the zip and the update file, on Linux the AppImage and its update file, by name, each a non-empty file. */
export function checkOutputs(outDir, version, { arch = BUILT.arch, platform = 'win32' } = {}) {
  const names = artifactNames(version, arch, platform);
  const wanted = platform === 'linux' ? [names.appImage, names.updateFile] : [names.installer, names.zip, names.updateFile];
  return wanted.flatMap((name) => {
    const stats = statOf(path.join(outDir, name));
    if (stats === undefined) return [`${name} was not made`];
    return stats.isFile() && stats.size > 0 ? [] : [`${name} is empty or not a file`];
  });
}

// ── What the packager would download ─────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The archives the packager fetches for the full build (the 7-Zip it makes the zip and the installer's archive with, and the two NSIS archives of its default toolset), each with
 * the SHA-256 the packager holds for it (a test compares them with its source) and the variable that names a local copy instead (an absolute path to a `file` or a `directory`, as the packager's `resolveEnvToolsetPath` asks). The packager keeps each, after a download, at
 * `<cache>/<release>/<file>` (its `downloadAndExtract`: it looks there first and checks the hash before it touches the network). `--dir` needs none of them.
 */
export const BUILDER_ARCHIVES = [
  { label: '7-Zip', release: '7zip@1.0.0', file: '7zip-win-x64.tar.gz', sha256: 'be071f15bd6da2f78fe81c6ddef2009b0c4d8a51f36b780cb806c7e6df95e1b3', env: 'ELECTRON_BUILDER_7ZIP_PATH', type: 'file' },
  { label: 'NSIS', release: 'nsis-3.0.4.1', file: 'nsis-3.0.4.1.7z', sha256: '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa', env: 'ELECTRON_BUILDER_NSIS_DIR', type: 'directory' },
  { label: 'NSIS resources', release: 'nsis-resources-3.4.1', file: 'nsis-resources-3.4.1.7z', sha256: '593a9a92ef958321293ac6a2ee61e64bf1bd543142a5bd6b3d310709cc924103', env: 'ELECTRON_BUILDER_NSIS_RESOURCES_DIR', type: 'directory' },
];

/**
 * The archive the packager fetches for the Linux AppImage: the toolset of the static runtime (`toolsets.appimage` 1.0.3 of the configuration: the AppImage needs no libfuse2 on the user's machine), with the
 * SHA-256 the packager holds for it (a test compares it with its source). It keeps it, as the others, at `<cache>/<release>/<file>`; `APPIMAGE_TOOLS_PATH` names an extracted copy (a folder) instead.
 * The unpacked app needs none of it.
 */
export const BUILDER_ARCHIVES_LINUX = [
  { label: 'AppImage tools', release: 'appimage@1.0.3', file: 'appimage-tools-runtime-20251108.tar.gz', sha256: '84021a78ee214ae6fd33a2d62a92ba25542dd10bc86bf117a9b2d0bba44e7665', env: 'APPIMAGE_TOOLS_PATH', type: 'directory' },
];

/** The archives a build for `platform` looks for in the packager's cache. */
export const archivesOf = (platform) => (platform === 'linux' ? BUILDER_ARCHIVES_LINUX : BUILDER_ARCHIVES);

/**
 * The variables that send the packager's builder programs to another release folder or URL, where this check cannot know the cache's place. The four custom-folder names count
 * as set when they are set at all, even to nothing (`binDownload.js` tests `value != null`, and an empty folder name still changes the release folder); the override URL counts
 * when it is not blank (`parseValidEnvVarUrl` reads a blank one as unset).
 */
const CUSTOM_DIR_VARIABLES = [
  'ELECTRON_BUILDER_BINARIES_CUSTOM_DIR',
  'NPM_CONFIG_ELECTRON_BUILDER_BINARIES_CUSTOM_DIR',
  'npm_config_electron_builder_binaries_custom_dir',
  'npm_package_config_electron_builder_binaries_custom_dir',
];
const OVERRIDE_URL_VARIABLE = 'ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL';
export const redirectingVariables = (env) => [
  ...CUSTOM_DIR_VARIABLES.filter((name) => env[name] !== undefined),
  ...((env[OVERRIDE_URL_VARIABLE] ?? '').trim() === '' ? [] : [OVERRIDE_URL_VARIABLE]),
];

/** The SHA-256 of a file, read as a stream. */
function sha256Of(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/** What is wrong with the file the packager would look for, `[{ label, file, why }]`; an empty list when it is there and is the one expected. */
async function fileProblems(label, file, sha256) {
  const stats = statOf(file);
  if (!stats?.isFile()) return [{ label, file, why: 'is not there' }];
  const actual = await sha256Of(file).catch(() => undefined);
  return actual === sha256 ? [] : [{ label, file, why: 'is not the file expected (its SHA-256 differs)' }];
}

/**
 * The problem of a variable that names a local copy: none when it is not set, or names an existing absolute path of the right type (the archive is then not looked for, `skip`);
 * otherwise a `fix` item. The packager's `resolveEnvToolsetPath` stops with an error on a relative path, a missing one or one of the wrong type, and does not download, so `--fetch`
 * would not help: the message says what is true.
 */
function localCopy(archive, env) {
  if (archive.env === undefined) return { skip: false, problems: [] };
  const value = (env[archive.env] ?? '').trim();
  if (value === '') return { skip: false, problems: [] };
  const stats = path.isAbsolute(value) ? statOf(value) : undefined;
  const right = stats !== undefined && (archive.type === 'file' ? stats.isFile() : stats.isDirectory());
  if (right) return { skip: true, problems: [] };
  const why = `is named by ${archive.env}, which is not an existing absolute path of a ${archive.type}: the packager stops on that, it does not download; correct or unset the variable`;
  return { skip: true, problems: [{ label: archive.label, file: value, why, kind: 'fix' }] };
}

/**
 * What the packager would have to download for this build, as `[{ label, file, why, kind? }]` (empty when its caches hold everything): Electron's zip, and for a `full` build the
 * builder archives. `electron` is `{ label, file, sha256 }`, `file` being where @electron/get looks; `builderCacheDir` is the packager's own cache folder. An archive whose own
 * variable names an existing local copy is not looked for; one that names something else is a `fix` item (the packager stops on it). When a variable that moves the builder
 * programs elsewhere is set, the check cannot know where the packager would look or fetch from, so it stops, for either build (`kind: 'unjudged'`). Nothing is downloaded or changed.
 */
export async function missingDownloads({ electron, builderCacheDir, archives = BUILDER_ARCHIVES, full, env = process.env }) {
  const redirected = redirectingVariables(env);
  const note = full ? '' : ' (the unpacked app needs no builder program; the build is stopped only because it cannot be judged)';
  const unjudged = redirected.length === 0 ? [] : [{ label: "the packager's environment", why: `${redirected.join(', ')} is set: the packager would then take its programs from another place, and this check cannot say what it would fetch; unset it, or use --fetch${note}`, kind: 'unjudged' }];
  const missing = await fileProblems(electron.label, electron.file, electron.sha256);
  if (!full) return [...missing, ...unjudged];
  const local = archives.map((a) => localCopy(a, env));
  const wanted = archives.filter((_, i) => !local[i].skip);
  const checks = await Promise.all(wanted.map((a) => fileProblems(a.label, path.join(builderCacheDir, a.release, a.file), a.sha256)));
  return [...missing, ...checks.flat(), ...local.flatMap((l) => l.problems), ...unjudged];
}

/** The words of a command line that repeat a build's options (not `--fetch`): `--dir` when asked, and the target and architecture of a Linux build (the Windows one is the plain command). */
function commandWords({ dirOnly, target, arch }) {
  return (dirOnly ? ' --dir' : '') + (target === 'linux' ? ` --target=linux --arch=${arch}` : '');
}

/**
 * The text of a build that stops for want of downloads: each problem with where the packager looks. For what `--fetch` can mend (a file not in its cache) the command that fetches
 * it and that later builds need none; a variable the packager stops on (`fix`) is to be corrected first; one this check cannot judge (`unjudged`) is to be unset or the build run with `--fetch`.
 */
export function fetchAdvice(missing, { dirOnly, target, arch }) {
  const lines = missing.map((m) => (m.file === undefined ? `  - ${m.label}: ${m.why}` : `  - ${m.label}: ${m.file} ${m.why}`));
  const command = `corepack pnpm build:desktop${commandWords({ dirOnly, target, arch })} --fetch`;
  const absent = missing.some((m) => m.kind === undefined);
  return [
    'the packager would have to download programs, or cannot be judged, and this build was not told it may download (no --fetch). Not settled:',
    ...lines,
    ...(missing.some((m) => m.kind === 'fix') ? ['Correct the variable named above first: --fetch would not help with it.'] : []),
    ...(absent ? [`Fetch what is missing once, with: ${command} (the packager uses what it already has and downloads only what it lacks)`, 'Later builds need no --fetch: they run from the caches and download nothing.'] : []),
  ].join('\n');
}

/**
 * Where the packager looks, from the packager's own code (its @electron/get and its builder cache), so that no cache layout is guessed: `{ electron: { label, file, sha256 },
 * builderCacheDir, archives }`. Electron's zip is in @electron/get's cache under the folder its `Cache` makes of the download URL; the builder cache is `getCacheDirectory` of the packager.
 * `platform` (`win32` unless named) and `arch` choose Electron's zip, and the archives are the platform's own.
 */
export async function packagerCaches({ app = APP, arch = BUILT.arch, platform = 'win32' } = {}) {
  const fromBuilder = createRequire(createRequire(path.join(app, 'package.json')).resolve('electron-builder/package.json'));
  const libDir = path.dirname(fromBuilder.resolve('app-builder-lib/package.json'));
  const fromLib = createRequire(path.join(libDir, 'package.json'));
  const getDir = path.dirname(fromLib.resolve('@electron/get'));
  const { Cache } = fromLib(path.join(getDir, 'Cache.js'));
  const { getArtifactFileName, getArtifactRemoteURL, getArtifactVersion } = fromLib(path.join(getDir, 'artifact-utils.js'));
  const { getCacheDirectory } = fromLib(path.join(libDir, 'out', 'util', 'electronGet.js'));
  const details = { version: ELECTRON_VERSION, platform, arch, artifactName: 'electron', mirrorOptions: {} };
  details.version = getArtifactVersion(details);
  const url = await getArtifactRemoteURL(details);
  return {
    electron: { label: `Electron ${ELECTRON_VERSION} for ${platform === 'linux' ? 'Linux' : 'Windows'} ${arch}`, file: new Cache().getCachePath(url, getArtifactFileName(details)), sha256: ELECTRON_CHECKSUMS[electronZipName(details.platform, arch)] },
    builderCacheDir: getCacheDirectory({ allowEnvVarOverride: true }),
    archives: archivesOf(platform),
  };
}

// ── The build ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * The environment laid over the packager's own (and nothing else of it is touched). Always `NO_UPDATE_NOTIFIER=1`: the packager's command asks the npm registry whether a newer
 * electron-builder exists, at most once a day (`cli/cli-util.js checkIsOutdated`), a request nobody asked for (AIM pins the packager). Without `--fetch`, also
 * `ELECTRON_DOWNLOAD_CACHE_MODE=0`, `ReadWrite`, the packager's own default: `@electron/get` reads its cache first. The variable can otherwise be `2` (WriteOnly) or `3` (Bypass),
 * which make it ignore the cache and download Electron's zip after this script's check passed. With `--fetch` the variable is left as the environment has it. Jenkins's BUILD_NUMBER is left as it is: on Windows it is the fourth part of the program's file version.
 */
export function packagerEnv({ fetch }) {
  return { NO_UPDATE_NOTIFIER: '1', ...(fetch ? {} : { ELECTRON_DOWNLOAD_CACHE_MODE: '0' }) };
}

/**
 * What the server folder needs that a build cannot make: AIM's own Node and every program the build ships, fetched where `AIM_BUNDLED_TOOLS_DIR` names (else in the checkout's own
 * `vendor/tools`). Returns the problems as sentences (none when all is there): it is asked before any slow step, so a build that cannot succeed says so at once. `platform` and `arch`
 * (Windows x64 unless named) choose which fetched folder is meant.
 */
export function serverInputProblems({ root = ROOT, manifest = loadManifest(), env = process.env, platform = 'win32', arch = 'x64' } = {}) {
  const input = { root, platform, arch, manifest, env };
  const node = findFetchedNode(input);
  const tools = findFetchedTools(input);
  const fetchNode = node.command === undefined ? '' : '; fetch it with: ' + node.command;
  return [...(node.ok ? [] : [node.reason + fetchNode]), ...(tools.ok ? [] : [tools.reason])];
}

/**
 * The packager's command line: its program run by Node (no shell, no bare name), the configuration, the target and the architecture (`--x64`), nothing published. Windows (`--win`): `--dir` stops at the
 * unpacked app. Linux (`--linux`) has two runs: without `prepackaged` the unpacked app alone (`--linux dir`), and with it (the unpacked app's folder, after its checks) the AppImage made from that folder
 * (`--prepackaged <folder> --linux AppImage`: the app is not packed again).
 */
export function packagerArgs({ cli, dirOnly, arch = BUILT.arch, configFile = CONFIG_FILE, platform = 'win32', prepackaged }) {
  const head = [process.execPath, cli, '--config', configFile];
  if (platform === 'linux') return [...head, ...(prepackaged === undefined ? ['--linux', 'dir'] : ['--prepackaged', prepackaged, '--linux', 'AppImage']), `--${arch}`, '--publish', 'never'];
  return [...head, '--win', `--${arch}`, '--publish', 'never', ...(dirOnly ? ['--dir'] : [])];
}

/**
 * Where the module that is the packager's configuration for a Linux build of `arch` is written: `dist/desktop-config/electron-builder.linux-<arch>.config.mjs` (`dist` is git-ignored and this build's own).
 */
export const linuxConfigFile = (root, arch) => path.join(root, 'dist', 'desktop-config', `electron-builder.linux-${arch}.config.mjs`);

/**
 * Writes the packager's configuration for a Linux build and answers its path. The packager reads the DEFAULT EXPORT of the file it is given, and the default export of
 * apps/desktop/electron-builder.config.mjs is the Windows configuration; the packager calls nothing with a platform. So a Linux build gives it this small module instead: it imports `createConfig`
 * from the real file and exports the Linux configuration, with the run's values written as literals. No environment variable is read, and the real file is unchanged.
 */
export function writeLinuxConfig({ root, arch, version, serverDir, outputDir, configFile = CONFIG_FILE }) {
  const file = linuxConfigFile(root, arch);
  const text = [
    `import { createConfig } from ${JSON.stringify(pathToFileURL(configFile).href)};`,
    '',
    `export default createConfig({ platform: 'linux', arch: ${JSON.stringify(arch)}, version: ${JSON.stringify(version)}, serverDir: ${JSON.stringify(serverDir)}, outputDir: ${JSON.stringify(outputDir)}, toolIds: [] });`,
    '',
  ].join('\n');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** The packager's own command file, found from the desktop app's folder (the root package.json does not depend on it). */
export function packagerCli(app = APP) {
  const packageFile = createRequire(path.join(app, 'package.json')).resolve('electron-builder/package.json');
  return path.join(path.dirname(packageFile), 'cli.js');
}

/** The output folder emptied before a build, so that an older version's files never stand beside the new ones. Only dist/desktop of this repository. */
export function clearOutput(outDir, root = ROOT) {
  const relative = path.relative(path.join(root, 'dist'), outDir);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`${outDir} is not a folder inside this repository's dist/: it is not cleared`);
  removeWaitingSync(outDir);
}

/** A size as megabytes for the summary. */
const megabytes = (bytes) => `${(bytes / 1_048_576).toFixed(1)} MB`;

/** The server folder of a build: made from this tree with AIM's own Node. */
function makeServerFolder({ root, out, options }) {
  return buildApp({ root, out, withNode: true, toolsFromFetchedDir: true, platform: platformOf(options.target), arch: options.arch });
}

/** What the server folder needs, as the problems that stop the build: Node and the tools fetched for this target. */
function inputProblems({ root, options }) {
  return serverInputProblems({ root, platform: platformOf(options.target), arch: options.arch });
}

/** The line that says the unpacked app is right: the one the app smoke matches. */
const layoutLine = () => `build-desktop: the layout is right (${REQUIRED_FILES.length} files, the shell's archive, the tools, no link)`;

/** The line that says the unpacked Linux app is right: a Linux app holds links, but only inside a tool's folder. */
const linuxLayoutLine = (arch) => `build-desktop: the layout is right (${requiredFiles('linux', arch).length} files, the shell's archive, the tools, links only inside a tool's folder)`;

/**
 * The problems the floor of the system's libraries finds in the whole unpacked app (Electron, Node, every `.node` module, every tool and library), as sentences that name the file and what it asks for, and how many
 * ELF files were read: `{ problems, elf, files }`. The floor is the one of scripts/elf-needs.mjs: the oldest system the app promises to run on.
 */
export async function floorProblems(appDir) {
  const done = await checkPath(appDir, { floor: FLOOR });
  return { problems: done.problems.map(({ file, problem }) => `${file === '.' ? 'the app' : file} ${problem}`), elf: done.elf, files: done.files };
}

/** The floor as the summary says it: `GLIBC_2.35, GLIBCXX_3.4.30, CXXABI_1.3.13`. */
const floorText = () => Object.entries(FLOOR).map(([family, numbers]) => `${family}_${numbers.join('.')}`).join(', ');

/**
 * The reader of the native modules of the folder that ships, for the real build: `nativeModuleProblems` over `appDir` (`resources/aim` of the unpacked app) with the
 * manifest, the key of `arch` and `env` (the process's own unless given), each module named with its `resources/aim/` path. The tests inject their own reader. It reads
 * PE images.
 */
export const modulesCheck = ({ root, arch, env = process.env }) => (appDir) =>
  nativeModuleProblems({ appDir, root, manifest: loadManifest(), key: platformKey('win32', arch), env, label: 'resources/aim/' });

/**
 * The problems of the unpacked app, as sentences, and how many native modules were read: the layout, then the native modules of the folder that ships, read again where the installer and
 * the zip take them from (a module that does not load on a PC with nothing but Windows is a build that is not made), and, for a full build, the outputs. `checkModules` is the reader
 * (`modulesCheck` unless given).
 */
async function unpackedProblems({ unpacked, version, outDir, options, root, toolIds, checkModules = modulesCheck({ root, arch: options.arch }) }) {
  const { arch } = options;
  const modules = await checkModules(path.join(unpacked, 'resources', 'aim'));
  const problems = [...checkLayout(unpacked, { version, arch, toolIds }), ...modules.problems, ...(options.dirOnly ? [] : checkOutputs(outDir, version, { arch }))];
  return { problems, modules: modules.modules };
}

/**
 * The whole build. `run(argv, { cwd, env })` resolves with an exit code, `makeIcons()` writes the icons, `makeServer({ out })` makes the server folder (with Node, from this tree).
 * The packager is the one command that downloads programs, it runs only here, and without `options.fetch` only when `checkDownloads({ full })` finds nothing missing.
 * `checkInputs()` answers what the server folder lacks. Returns `{ version, unpacked, installer, zip, updateFile }` (the last three undefined with `--dir`).
 * The five optional tools are the installer's own archives: `makeArchives({ serverDir, key, ids, outDir, say })` makes them (a full build only: a `--dir` build has no installer) and
 * answers `{ <id>: { file, last } }` for the list the installer is generated from; the packager leaves the tools out of its copy of the server folder (apps/desktop/electron-builder.config.mjs),
 * and `putToolsBack({ serverDir, unpackedDir, zipFile, key, ids })` puts them into the unpacked app and the zip (no zip with `--dir`) before the layout is checked.
 * `manifest` (the tools manifest unless given) tells each build which tools ship for the platform and which licence text each must carry.
 */
export async function buildDesktop({
  options,
  root = ROOT,
  app = APP,
  run = realRun,
  makeIcons = () => renderIcons({ root, outDir: ICON_DIR, sharp: loadSharp(root) }),
  makeServer = ({ out }) => makeServerFolder({ root, out, options }),
  cli = packagerCli(app),
  outDir = path.join(root, 'dist', 'desktop'),
  serverDir = path.join(root, 'dist', 'desktop-aim'),
  checkDownloads = async ({ full }) => missingDownloads({ ...(await packagerCaches({ app, arch: options.arch, platform: platformOf(options.target) })), full }),
  checkInputs = () => inputProblems({ root, options }),
  makeArchives = ({ serverDir, key, ids, tools, outDir, say }) => makeToolArchives({ serverDir, key, ids, tools, outDir, say }),
  // The installer's list of what it installs (components page): written from the manifest, the Electron pin, the server folder's ExifTool, the tools' sizes and their archives before the packager reads installer.nsh.
  makeComponents = ({ serverDir, version, archives }) => writeComponentsInclude({ serverDir, aimVersion: version, archives }),
  putToolsBack = ({ serverDir, unpackedDir, zipFile, key, ids }) => restoreTools({ serverDir, unpackedDir, zipFile, key, ids }),
  checkModules,
  checkFloor = floorProblems,
  manifest = loadManifest(),
  log = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  const version = versionOf(root);
  const { arch } = options;
  const platform = platformOf(options.target);
  const names = artifactNames(version, arch, platform);
  log(`build-desktop: AIM ${version}, ${options.target} ${arch}${options.dirOnly ? ' (unpacked app only)' : ''}`);
  const step = async (label, argv, cwd, env = {}) => {
    log(`build-desktop: ${label}`);
    const code = await run(argv, { cwd, env });
    if (code !== 0) throw new Error(`${label} exited with ${code}`);
  };
  if (!options.fetch) {
    // Nothing is downloaded by surprise: the packager's caches are checked before any slow step, and a missing file ends the build here with the command that fetches it.
    const missing = await checkDownloads({ full: !options.dirOnly });
    if (missing.length > 0) throw new Error(fetchAdvice(missing, options));
  }
  // Node and the tools the server folder carries are looked for next, before any build step: a build that cannot succeed stops now, not after the web build.
  const absent = checkInputs();
  if (absent.length > 0) throw new Error(`the server folder cannot be made, so nothing is built:\n  ${absent.join('\n  ')}`);
  log(`build-desktop: icons -> ${ICON_DIR}`);
  await makeIcons();
  await step('the shell (@aim/desktop build)', ['corepack', 'pnpm', '--filter', '@aim/desktop', 'build'], root);
  log(`build-desktop: the server folder with Node -> ${serverDir}`);
  await makeServer({ out: serverDir });
  // The tools are checked here, before the packager and its slow compression, not only in the layout after them.
  const key = platformKey(platform, arch);
  const missing = toolsProblems(serverDir, key, serverDir);
  if (missing.length > 0) throw new Error(`the server folder is wrong, so the packager is not run: ${missing.join('; ')}`);
  const shared = { options, root, app, cli, outDir, serverDir, version, arch, key, names, step, log, manifest };
  if (platform === 'linux') return buildLinux({ ...shared, checkFloor });
  return buildWindows({ ...shared, makeArchives, makeComponents, putToolsBack, checkModules });
}

/** The label of a packager run: whether it may download. */
const downloadWords = ({ fetch }) => (fetch ? 'may download programs: --fetch' : 'downloads no program unless a cache file is removed before it reads it: its caches were checked');

/**
 * The rest of a Linux build, after the server folder: the packager makes the unpacked app alone, the layout, the required files and the floor are checked over that folder, and only then the AppImage is
 * made from it (`--prepackaged`), so an app above the floor never becomes an AppImage. `--dir` stops after the checks. No tool is left out of the server folder, so nothing is put back.
 * Returns `{ version, unpacked, appImage, updateFile }` (the last two undefined with `--dir`).
 */
async function buildLinux({ options, root, app, cli, outDir, serverDir, version, arch, key, names, step, log, checkFloor, manifest }) {
  clearOutput(outDir, root);
  const unpacked = path.join(outDir, names.unpacked);
  // The packager's configuration is a module written here, in dist/desktop-config (git-ignored, this build's own folder), not the real file: that file's default export is the Windows configuration.
  const configFile = writeLinuxConfig({ root, arch, version, serverDir, outputDir: outDir });
  await step(`electron-builder (the unpacked app; ${downloadWords(options)})`, packagerArgs({ cli, arch, platform: 'linux', configFile }), app, packagerEnv(options));
  const floor = await checkFloor(unpacked);
  const tools = toolsOf(manifest, key);
  const problems = [...checkLayout(unpacked, { version, arch, platform: 'linux', tools }), ...(await licencePointerProblems(unpacked, key, tools)), ...floor.problems];
  if (problems.length > 0) throw new Error(`the build is wrong (${problems.length} problem(s)):\n  ${problems.join('\n  ')}`);
  log(`build-desktop: the programs and libraries of the app are within the floor (${floorText()}; ${floor.elf} ELF file${floor.elf === 1 ? '' : 's'} read)`);
  log(linuxLayoutLine(arch));
  log(`build-desktop: ${unpacked}`);
  if (options.dirOnly) return { version, unpacked };
  await step(`electron-builder (the AppImage, made from the unpacked app; ${downloadWords(options)})`, packagerArgs({ cli, arch, platform: 'linux', configFile, prepackaged: unpacked }), app, packagerEnv(options));
  const outputs = checkOutputs(outDir, version, { arch, platform: 'linux' });
  if (outputs.length > 0) throw new Error(`the build is wrong (${outputs.length} problem(s)):\n  ${outputs.join('\n  ')}`);
  return { version, unpacked, ...madeFiles({ files: { appImage: names.appImage, updateFile: names.updateFile }, outDir, log }) };
}

/**
 * The rest of a Windows build, after the server folder: the archives of the optional tools and the installer's list, the packager, the tools put back, then the layout and the native modules.
 * Returns `{ version, unpacked, installer, zip, updateFile }` (the last three undefined with `--dir`).
 */
async function buildWindows({ options, root, app, cli, outDir, serverDir, version, arch, key, names, step, log, manifest, makeArchives, makeComponents, putToolsBack, checkModules }) {
  const toolIds = shippedToolIds(manifest, key);
  if (!options.dirOnly) {
    // One archive for each optional tool, which the installer unpacks when its box is ticked; the packager's copy of the server folder has none of them.
    log(`build-desktop: the archives of the optional tools -> ${path.join(root, 'dist', ARCHIVES_FOLDER)}`);
    const archives = await makeArchives({ serverDir, key, ids: toolIds, tools: toolsOf(manifest, key), outDir: path.join(root, 'dist', ARCHIVES_FOLDER), say: log });
    log('build-desktop: the list of what the installer installs -> apps/desktop/build/installer-components.nsh');
    await makeComponents({ serverDir, version, archives });
  }
  clearOutput(outDir, root);
  await step(`electron-builder (${downloadWords(options)})`, packagerArgs({ cli, dirOnly: options.dirOnly, arch }), app, packagerEnv(options));
  const unpacked = path.join(outDir, names.unpacked);
  // The tools the packager left out are put back into the unpacked app and the zip, which stay whole; the layout check and the native modules' check read them there.
  log(`build-desktop: the optional tools back into ${options.dirOnly ? 'the unpacked app' : 'the unpacked app and the zip'}`);
  await putToolsBack({ serverDir, unpackedDir: unpacked, zipFile: options.dirOnly ? undefined : path.join(outDir, names.zip), key, ids: toolIds });
  const { problems, modules } = await unpackedProblems({ unpacked, version, outDir, options, root, toolIds, checkModules });
  if (problems.length > 0) throw new Error(`the build is wrong (${problems.length} problem(s)):\n  ${problems.join('\n  ')}`);
  log(`build-desktop: the native modules of resources/aim meet their imports (${modulesWord(modules)} read)`);
  log(layoutLine());
  log(`build-desktop: ${unpacked}`);
  return { version, unpacked, ...(options.dirOnly ? {} : madeFiles({ files: { installer: names.installer, zip: names.zip, updateFile: names.updateFile }, outDir, log })) };
}

/** The files of a full build, `{ installer, zip, updateFile }` for Windows or `{ appImage, updateFile }` for Linux, as absolute paths (`files` names them), each logged with its size. */
function madeFiles({ files, outDir, log }) {
  const made = {};
  for (const [kind, name] of Object.entries(files)) {
    log(`build-desktop: ${path.join(outDir, name)} (${megabytes(statSync(path.join(outDir, name)).size)})`);
    made[kind] = path.join(outDir, name);
  }
  return made;
}

/** Whether the file is the one a user ran (so importing this module for a test starts nothing). */
const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;

if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const problem = hostProblem(options);
    if (problem !== undefined) throw new UsageError(problem);
    await buildDesktop({ options });
  } catch (error) {
    process.stderr.write(`build-desktop: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
