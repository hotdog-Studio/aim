#!/usr/bin/env node
// scripts/build-desktop.mjs — the desktop app, built (design 6.10, Task 221):
//
//   corepack pnpm build:desktop [--dir] [--fetch] [--target=win|linux] [--arch=x64|arm64]
//
//   dist/desktop/win-unpacked/                     the unpacked Windows app: AIM.exe, resources/app.asar (the shell), resources/aim/ (the server folder)
//   dist/desktop/AIM-<version>-win-x64-setup.exe   the per-user installer
//   dist/desktop/AIM-<version>-win-x64.zip         the same folder as a zip
//   dist/desktop/linux-unpacked/                   the unpacked Linux app (linux-arm64-unpacked for arm64): aim, chrome-sandbox, resources/app.asar, resources/aim/
//
// `--dir` stops after the unpacked app. The defaults are the Windows x64 app. `--target=linux` builds the unpacked Linux app, on a Linux machine only, and only with `--dir` (there is no Linux package yet:
// the Linux app will ship as an AppImage): each architecture is built on a machine of its own (the server folder's programs and native modules are the host's): `--arch=x64` on an x64 machine, `--arch=arm64` on an
// arm64 one, where only `--dir --arch=arm64` is built (the app smoke's input). There is no Windows on Arm. (A `--from=<folder>` that copied an arm64 server folder into an x64 machine's build is gone: it served
// the arm64 .deb only, and nothing called it once the .deb was removed (D140).)
// The steps, in order: the app's icons (scripts/app-icons.mjs), the shell's two bundles (`@aim/desktop build`), the server folder with AIM's own Node (`build:app --with-node` into
// dist/desktop-aim: the packager copies it to resources/aim), then electron-builder with the configuration of the target (apps/desktop/electron-builder.config.mjs for Windows, apps/desktop/electron-builder.linux.config.mjs for Linux). Then the
// unpacked app is checked (`checkLayout`) and the build fails when something is wrong.
//
// The packager downloads programs (Electron's own, and for a full Windows build 7-Zip and NSIS: Task 221's report lists each, with its hash) into its
// caches. A build never does that by surprise: without `--fetch` the script first checks that every file the packager would look for is in its cache and stops, before any slow step,
// naming what is missing and the command that fetches it; with `--fetch` the packager may download, once. The server
// folder needs AIM's own Node (`corepack pnpm tools:fetch --only=node`) and every program the build ships (`corepack pnpm tools:fetch`, fetched already on the development PC);
// both are looked for where `AIM_BUNDLED_TOOLS_DIR` names, else in the checkout's `vendor/tools/<platform>-<arch>`, and a build that cannot find them stops before it builds anything.
// The packager would turn Jenkins's BUILD_NUMBER (and five other CI build numbers) into a Linux package's version `<version>-<n>` (fpm's iteration): no Linux package is built today, and a Linux build removes
// all six from the packager's environment all the same, so that a Linux build's version is the release's exactly.
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { loadSharp, renderIcons } from './app-icons.mjs';
import { LINUX_EXECUTABLE } from '../apps/desktop/electron-builder.config.mjs';
import { ELECTRON_CHECKSUMS, ELECTRON_VERSION, electronZipName } from '../apps/desktop/packager-pins.mjs';
import { buildApp, findFetchedNode, findFetchedTools, findForbiddenLinks, findGroupOtherWritable, findLinks, realRun, versionOf } from './build-app.mjs';
import { modulesWord, nativeModuleProblems } from './native-modules.mjs';
import { loadManifest, nodeProgramOf, platformKey } from './tools-manifest.mjs';


const ROOT = path.join(import.meta.dirname, '..');
const APP = path.join(ROOT, 'apps', 'desktop');

/** The packager's configuration, the folder it writes to and the server folder it copies in (apps/desktop/electron-builder.config.mjs and electron-builder.linux.config.mjs, one function, hold the same paths). */
export const CONFIG_FILE = path.join(APP, 'electron-builder.config.mjs');
/** The Linux target's own configuration file (the same function, with the one fact of the packaged metadata the Windows installer must not carry). */
export const LINUX_CONFIG_FILE = path.join(APP, 'electron-builder.linux.config.mjs');
export const OUTPUT_DIR = path.join(ROOT, 'dist', 'desktop');
export const SERVER_BUILD_DIR = path.join(ROOT, 'dist', 'desktop-aim');
export const ICON_DIR = path.join(APP, 'build', 'icons');

/** What is built when nothing says otherwise: the Windows app for x64. */
export const BUILT = { target: 'win', arch: 'x64' };

/** The platform name of each target, as Node and the manifest's keys spell it (`<platform>-<arch>`). */
const PLATFORM_OF = { win: 'win32', linux: 'linux' };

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
 * an unknown argument (`--from` is one), target or arch, and `--arch=arm64` for Windows (no Windows on Arm; arm64 is the Linux app's).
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
  if (!['win', 'linux'].includes(target)) {
    throw new UsageError(`unknown target '${target}': the targets are win and linux (there is no Mac app, D101); ${USAGE}`);
  }
  if (!['x64', 'arm64'].includes(arch)) {
    throw new UsageError(`unknown arch '${arch}': the architectures are x64 and arm64; ${USAGE}`);
  }
  if (target === 'win' && arch === 'arm64') {
    throw new UsageError("--arch=arm64 is not built for Windows: there is no Windows on Arm app (design 6.10); arm64 is the Linux app's: --target=linux --arch=arm64 --dir");
  }
}

/** The Linux half of `hostProblem`: Linux only, and only the unpacked app (`--dir`: there is no Linux package until the AppImage); each architecture is built on a machine of its own (the fetched programs, Node and the native modules are the host's). */
function linuxHostProblem({ arch, dirOnly }, platform, hostArch) {
  if (platform !== 'linux') return `the Linux app is built on Linux (the server folder's programs and native modules are the host's); this is ${platform}`;
  if (!dirOnly) return 'the Linux app is built unpacked only for now (the AppImage is not built yet): add --dir';
  if (hostArch !== 'x64' && hostArch !== 'arm64') return `the Linux app is built on an x64 or an arm64 machine; this is ${hostArch}`;
  if (arch !== hostArch) return `the Linux ${arch} app is built on an ${arch} machine (the fetched programs, Node and the native modules are the host's); this is ${hostArch}`;
  return undefined;
}

/**
 * Why this machine cannot build `options`, as a sentence; undefined when it can. The Windows app: Windows x64 (the helper is compiled with Windows' own C# compiler and the tools fetched are x64
 * ones). The Linux app: Linux, x64 or arm64 (see `linuxHostProblem`).
 */
export function hostProblem({ target, arch, dirOnly = false }, platform = process.platform, hostArch = process.arch) {
  if (target === 'linux') return linuxHostProblem({ arch, dirOnly }, platform, hostArch);
  if (target !== 'win') return undefined;
  if (platform !== 'win32') return `the Windows app is built on Windows (AIM's helper is compiled with Windows' own C# compiler); this is ${platform}`;
  if (hostArch !== arch) return `the Windows ${arch} app is built on an x64 machine (the fetched programs and Node are x64 ones); this is ${hostArch}`;
  return undefined;
}

/**
 * The file names of a build of `version`: what the packager's `artifactName` patterns expand to (a test compares them). Windows: `{ unpacked, installer, zip }`; Linux: `{ unpacked }`, the
 * unpacked folder `linux-unpacked` for x64 and `linux-arm64-unpacked` for arm64 (the packager's own names).
 */
export function artifactNames(version, arch = BUILT.arch, target = BUILT.target) {
  if (target === 'linux') return { unpacked: arch === 'x64' ? 'linux-unpacked' : `linux-${arch}-unpacked` };
  return {
    unpacked: 'win-unpacked',
    installer: `AIM-${version}-win-${arch}-setup.exe`,
    zip: `AIM-${version}-win-${arch}.zip`,
  };
}

// ── The check of the unpacked app ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The files the unpacked Windows app must hold, relative to its folder: the program, the licences, the server folder (what `start.mjs` starts and what it needs). */
export const REQUIRED_FILES = [
  'AIM.exe',
  'LICENSE.electron.txt',
  'LICENSES.chromium.html',
  'resources/app.asar',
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

/** The files the shell's archive (`resources/app.asar`) must hold: its two bundles, its two static pages and its package.json. */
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

/** The files the unpacked Linux app must hold, relative to its folder (the packager's own layout: Electron's program renamed `aim`, `chrome-sandbox` beside it, Electron's licence as LICENSE.electron.txt, no `resources/app`). */
export const REQUIRED_FILES_LINUX = [
  LINUX_EXECUTABLE,
  'chrome-sandbox',
  'LICENSE.electron.txt',
  'LICENSES.chromium.html',
  'resources/app.asar',
  'resources/THIRD-PARTY-NOTICES.md',
  'resources/LICENSE.txt',
  'resources/icons/icon.png',
  'resources/icons/icon-unread.png',
  'resources/aim/start.mjs',
  'resources/aim/web-entry.mjs',
  'resources/aim/lan-door.mjs',
  'resources/aim/VERSION',
  `resources/aim/node/${nodeProgramOf('linux-x64')}`,
  'resources/aim/node/LICENSE',
  'resources/aim/worker/dist/main.mjs',
  'resources/aim/web/apps/web/server.js',
];

/** The files of the Linux app that are programs and so need an execute bit: AIM's program, Chromium's sandbox helper and AIM's own Node. */
const LINUX_PROGRAMS = [LINUX_EXECUTABLE, 'chrome-sandbox', `resources/aim/node/${nodeProgramOf('linux-x64')}`];

/** The files a target's unpacked app must hold. */
const requiredFilesOf = (target) => (target === 'linux' ? REQUIRED_FILES_LINUX : REQUIRED_FILES);

/** The names of the folders directly below `<server>/tools/<key>` (the tools a build placed), none when there is no such folder. */
function placedTools(server, key) {
  const folder = path.join(server, 'tools', key);
  return statOf(folder)?.isDirectory() ? readdirSync(folder) : [];
}

/**
 * The problems of the links of an unpacked Linux app: a link is allowed only inside a bundled tool's folder (Debian's libraries, the links of Hugin's set) and there only by the rule `build:app`
 * applies to its own folder (`findForbiddenLinks`: relative, leading inside that tool); a link anywhere else, and a link of a tool that breaks the rule, fails with its name.
 */
function linuxLinkProblems(appDir, key) {
  const server = path.join(appDir, 'resources', 'aim');
  // A link AT resources/aim (relative path '') is outside too: the server folder must be a folder.
  const outside = findLinks(appDir).filter((link) => ['', '..'].includes(path.relative(server, link).split(path.sep)[0]));
  const { stray, broken } = findForbiddenLinks(server, { platform: 'linux', key, tools: placedTools(server, key) });
  const name = (link) => `${path.relative(appDir, link)} is a symbolic link outside a bundled tool's folder: the Linux app holds links only inside a tool's own folder`;
  return [...outside.map((link) => name(link)), ...stray.map((link) => name(link)), ...broken];
}

/** The problems of the programs of an unpacked Linux app: each of LINUX_PROGRAMS that is there must have its execute bit. */
function programProblems(appDir) {
  return LINUX_PROGRAMS.filter((file) => {
    const stats = statOf(path.join(appDir, ...file.split('/')));
    return stats?.isFile() === true && (stats.mode & 0o100) === 0;
  }).map((file) => `${file} has no execute bit`);
}

/** How many writable entries a sentence list names one by one before it counts the rest. */
const MAX_NAMED_WRITABLE = 10;

/** The sentences for entries that the group or others may write (`found` from `findGroupOtherWritable`): the first ten by name and mode, the rest as a count. `describe(rel, mode)` writes one; `rest(count)` the count. */
function writableSentences(root, found, describe, rest) {
  const named = found.slice(0, MAX_NAMED_WRITABLE).map((entry) => describe(path.relative(root, entry.path), entry.mode.toString(8)));
  return found.length > MAX_NAMED_WRITABLE ? [...named, rest(found.length - MAX_NAMED_WRITABLE)] : named;
}

/**
 * The problems of an unpacked app, as sentences (an empty list when it is right): every file of the target's required list is a plain file; the shell's archive holds its bundles and
 * pages; the server folder's VERSION is `version`; its tools folder holds a tool; no folder `resources/app` stands beside the archive (the packager's fuse loads only the archive).
 * Windows: no symbolic link or junction is anywhere in the folder (a link would not survive the installer or a zip). Linux (`target: 'linux'`): links only inside a bundled tool's folder
 * under the build folder's rule (a link anywhere else fails with its name), and the program, the sandbox helper and Node have their execute bit (`modes`, on by default for Linux: a tree
 * made on a machine with no execute bits turns it off).
 */
export function checkLayout(appDir, { version, target = BUILT.target, arch = BUILT.arch, key = platformKey(PLATFORM_OF[target], arch), modes = target === 'linux', writable = findGroupOtherWritable } = {}) {
  if (statOf(appDir) === undefined) return [`${appDir} does not exist: the packager made no unpacked app`];
  const problems = [];
  for (const file of requiredFilesOf(target)) {
    const stats = statOf(path.join(appDir, ...file.split('/')));
    if (stats === undefined) problems.push(`${file} is missing`);
    else if (!stats.isFile()) problems.push(`${file} is not a plain file`);
  }
  if (statOf(path.join(appDir, 'resources', 'app')) !== undefined) problems.push('resources/app exists beside the archive: the app is the archive only');
  if (statOf(path.join(appDir, 'resources', 'app.asar')) !== undefined) problems.push(...archiveProblems(path.join(appDir, 'resources', 'app.asar'), 'resources/app.asar'));
  problems.push(...toolsProblems(path.join(appDir, 'resources', 'aim'), key, 'resources/aim'));
  if (version !== undefined) problems.push(...versionProblems(appDir, version));
  if (target === 'linux') problems.push(...linuxLinkProblems(appDir, key));
  else for (const link of findLinks(appDir)) problems.push(`${path.relative(appDir, link)} is a symbolic link or junction: the app holds copies only`);
  if (modes) problems.push(...programProblems(appDir));
  // Every entry of the unpacked Linux app, the packager's own files and Electron's included, is closed to the group and to others: nothing here clears a bit, so a build that finds one says which.
  if (modes && target === 'linux') {
    const describe = (rel, mode) => `${rel === '' ? "the app's own folder" : rel} is writable by its group or by others (mode ${mode}): the Linux app holds no such entry`;
    problems.push(...writableSentences(appDir, writable(appDir), describe, (count) => `and ${count} more entries are writable by their group or by others`));
  }
  return problems;
}

/** The problems of the packager's output folder after a full Windows build: the installer and the zip, by name, each a non-empty file (a Linux build is unpacked only: it has none). */
export function checkOutputs(outDir, version, { target = BUILT.target, arch = BUILT.arch } = {}) {
  const names = artifactNames(version, arch, target);
  const wanted = target === 'linux' ? [] : [names.installer, names.zip];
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

/** The words of a command line that repeat a build's options (not `--fetch`): for Windows x64 just `--dir` when asked; for Linux the target and the architecture. */
function commandWords({ dirOnly, target, arch }) {
  const words = [...(target === 'linux' ? [`--target=${target}`, `--arch=${arch}`] : []), ...(dirOnly ? ['--dir'] : [])];
  return words.map((word) => ` ${word}`).join('');
}

/**
 * The text of a build that stops for want of downloads: each problem with where the packager looks. For what `--fetch` can mend (a file not in its cache) the command that fetches
 * it and that later builds need none; a variable the packager stops on (`fix`) is to be corrected first; one this check cannot judge (`unjudged`) is to be unset or the build run with `--fetch`.
 */
export function fetchAdvice(missing, { dirOnly, target = BUILT.target, arch = BUILT.arch }) {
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
 * `target` and `arch` choose Electron's zip (the TARGET's: win32 x64, linux x64, linux arm64) and the archives: Windows' own, or for Linux none (the unpacked app needs only Electron's zip).
 */
export async function packagerCaches({ app = APP, target = BUILT.target, arch = BUILT.arch } = {}) {
  const fromBuilder = createRequire(createRequire(path.join(app, 'package.json')).resolve('electron-builder/package.json'));
  const libDir = path.dirname(fromBuilder.resolve('app-builder-lib/package.json'));
  const fromLib = createRequire(path.join(libDir, 'package.json'));
  const getDir = path.dirname(fromLib.resolve('@electron/get'));
  const { Cache } = fromLib(path.join(getDir, 'Cache.js'));
  const { getArtifactFileName, getArtifactRemoteURL, getArtifactVersion } = fromLib(path.join(getDir, 'artifact-utils.js'));
  const { getCacheDirectory } = fromLib(path.join(libDir, 'out', 'util', 'electronGet.js'));
  const details = { version: ELECTRON_VERSION, platform: PLATFORM_OF[target], arch, artifactName: 'electron', mirrorOptions: {} };
  details.version = getArtifactVersion(details);
  const url = await getArtifactRemoteURL(details);
  const system = target === 'linux' ? 'Linux' : 'Windows';
  return {
    electron: { label: `Electron ${ELECTRON_VERSION} for ${system} ${arch}`, file: new Cache().getCachePath(url, getArtifactFileName(details)), sha256: ELECTRON_CHECKSUMS[electronZipName(details.platform, arch)] },
    builderCacheDir: getCacheDirectory({ allowEnvVarOverride: true }),
    archives: target === 'linux' ? [] : BUILDER_ARCHIVES,
  };
}

// ── The build ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * The variables the packager reads to number a build (`appInfo.js`: the first that is set; a test compares this list with the packager's own inventory of the variables it reads).
 * Jenkins sets BUILD_NUMBER, and the packager would turn it into a Linux package's version `<version>-<n>` (fpm's iteration). No Linux package is built today; a Linux build removes all six from the
 * packager's environment all the same, so that a Linux build's version is the release's exactly. The Windows build leaves them as they are (BUILD_NUMBER there is the fourth part of the program's file version, which has always been so).
 */
export const BUILD_NUMBER_VARIABLES = ['BUILD_NUMBER', 'TRAVIS_BUILD_NUMBER', 'APPVEYOR_BUILD_NUMBER', 'CIRCLE_BUILD_NUM', 'BUILD_BUILDNUMBER', 'CI_PIPELINE_IID'];

/**
 * The environment laid over the packager's own (and nothing else of it is touched). Always `NO_UPDATE_NOTIFIER=1`: the packager's command asks the npm registry whether a newer
 * electron-builder exists, at most once a day (`cli/cli-util.js checkIsOutdated`), a request nobody asked for (AIM pins the packager). Without `--fetch`, also
 * `ELECTRON_DOWNLOAD_CACHE_MODE=0`, `ReadWrite`, the packager's own default: `@electron/get` reads its cache first. The variable can otherwise be `2` (WriteOnly) or `3` (Bypass),
 * which make it ignore the cache and download Electron's zip after this script's check passed. With `--fetch` the variable is left as the environment has it. For a Linux build every
 * variable of BUILD_NUMBER_VARIABLES is laid over as `undefined`, which a child process's environment leaves out: the packager then finds none.
 */
export function packagerEnv({ fetch, target = BUILT.target }) {
  const noBuildNumber = target === 'linux' ? Object.fromEntries(BUILD_NUMBER_VARIABLES.map((name) => [name, undefined])) : {};
  return { NO_UPDATE_NOTIFIER: '1', ...(fetch ? {} : { ELECTRON_DOWNLOAD_CACHE_MODE: '0' }), ...noBuildNumber };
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
 * The packager's command line: its program run by Node (no shell, no bare name), the configuration, the target (`--win` or `--linux`) and the architecture (`--x64` or `--arm64`; Windows x64 and
 * the unpacked Linux app are what the configuration has blocks for), nothing published; `--dir` stops at the unpacked app.
 */
export function packagerArgs({ cli, dirOnly, target = BUILT.target, arch = BUILT.arch, configFile = target === 'linux' ? LINUX_CONFIG_FILE : CONFIG_FILE }) {
  return [process.execPath, cli, '--config', configFile, target === 'linux' ? '--linux' : '--win', `--${arch}`, '--publish', 'never', ...(dirOnly ? ['--dir'] : [])];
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
  rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

/** A size as megabytes for the summary. */
const megabytes = (bytes) => `${(bytes / 1_048_576).toFixed(1)} MB`;

/** The server folder of a build: made from this tree with AIM's own Node. */
function makeServerFolder({ root, out, options }) {
  return buildApp({ root, out, withNode: true, toolsFromFetchedDir: true, platform: PLATFORM_OF[options.target], arch: options.arch });
}

/** What the server folder needs, as the problems that stop the build: Node and the tools fetched for this target. */
function inputProblems({ root, options }) {
  return serverInputProblems({ root, platform: PLATFORM_OF[options.target], arch: options.arch });
}

/** The line that says the unpacked app is right: Windows' is the one the app smoke matches, and stays as it was. */
function layoutLine(target) {
  if (target === 'linux') return `build-desktop: the layout is right (${REQUIRED_FILES_LINUX.length} files, the shell's archive, the tools, links only inside a tool's folder)`;
  return `build-desktop: the layout is right (${REQUIRED_FILES.length} files, the shell's archive, the tools, no link)`;
}

/**
 * The reader of the native modules of the folder that ships, for the real build: `nativeModuleProblems` over `appDir` (`resources/aim` of the unpacked app) with the
 * manifest, the key of `arch` and `env` (the process's own unless given), each module named with its `resources/aim/` path. The tests inject their own reader. Windows only: it reads
 * PE images, and the Windows build is the only one that calls it (`unpackedProblems`).
 */
export const modulesCheck = ({ root, arch, env = process.env }) => (appDir) =>
  nativeModuleProblems({ appDir, root, manifest: loadManifest(), key: platformKey('win32', arch), env, label: 'resources/aim/' });

/**
 * The problems of the unpacked app, as sentences, and for the Windows build how many native modules were read (undefined for the Linux build, which reads none): the layout, then,
 * for Windows, the native modules of the folder that ships, read again where the installer and the zip take them from (a module that does not load on a PC with nothing but Windows
 * is a build that is not made), and, for a full build, the outputs. `checkModules` is the reader (`modulesCheck` unless given); `modes` is `checkLayout`'s switch for a Linux app's execute bits.
 */
async function unpackedProblems({ unpacked, version, outDir, options, root, modes, checkModules = modulesCheck({ root, arch: options.arch }) }) {
  const { target, arch } = options;
  const modules = target === 'win' ? await checkModules(path.join(unpacked, 'resources', 'aim')) : { problems: [], modules: undefined };
  const problems = [...checkLayout(unpacked, { version, target, arch, modes }), ...modules.problems, ...(options.dirOnly ? [] : checkOutputs(outDir, version, { target, arch }))];
  return { problems, modules: modules.modules };
}

/**
 * The whole build. `run(argv, { cwd, env })` resolves with an exit code, `makeIcons()` writes the icons, `makeServer({ out })` makes the server folder (with Node, from this tree).
 * The packager is the one command that downloads programs, it runs only here, and without `options.fetch` only when `checkDownloads({ full })` finds nothing missing.
 * `checkInputs()` answers what the server folder lacks; `modes` (undefined: the target's own rule) is `checkLayout`'s switch for
 * the execute bits of a Linux app, which a test on a machine with no such bits turns off. Returns `{ version, unpacked, installer, zip }` for Windows (the installer and the zip undefined with `--dir`)
 * or `{ version, unpacked }` for Linux.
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
  checkDownloads = async ({ full }) => missingDownloads({ ...(await packagerCaches({ app, target: options.target, arch: options.arch })), full }),
  checkInputs = () => inputProblems({ root, options }),
  modes,
  checkModules,
  log = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  const version = versionOf(root);
  const { target, arch } = options;
  const names = artifactNames(version, arch, target);
  log(`build-desktop: AIM ${version}, ${target} ${arch}${options.dirOnly ? ' (unpacked app only)' : ''}`);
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
  const missing = toolsProblems(serverDir, platformKey(PLATFORM_OF[target], arch), serverDir);
  if (missing.length > 0) throw new Error(`the server folder is wrong, so the packager is not run: ${missing.join('; ')}`);
  clearOutput(outDir, root);
  await step(`electron-builder (${options.fetch ? 'may download programs: --fetch' : 'downloads no program unless a cache file is removed before it reads it: its caches were checked'})`, packagerArgs({ cli, dirOnly: options.dirOnly, target, arch }), app, packagerEnv(options));
  const unpacked = path.join(outDir, names.unpacked);
  const { problems, modules } = await unpackedProblems({ unpacked, version, outDir, options, root, modes, checkModules });
  if (problems.length > 0) throw new Error(`the build is wrong (${problems.length} problem(s)):\n  ${problems.join('\n  ')}`);
  if (modules !== undefined) log(`build-desktop: the native modules of resources/aim meet their imports (${modulesWord(modules)} read)`);
  log(layoutLine(target));
  log(`build-desktop: ${unpacked}`);
  return { version, unpacked, ...madeFiles({ options, names, outDir, log }) };
}

/** The packages of a full Windows build, `{ installer, zip }` as absolute paths, each logged with its size; none for `--dir` and none for Linux (an unpacked app only). */
function madeFiles({ options, names, outDir, log }) {
  if (options.dirOnly || options.target === 'linux') return {};
  const files = { installer: names.installer, zip: names.zip };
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
