#!/usr/bin/env node
// scripts/build-desktop.mjs — the desktop app, built (design 6.10, Task 221):
//
//   corepack pnpm build:desktop [--dir] [--fetch]
//
//   dist/desktop/win-unpacked/                     the unpacked Windows app: AIM.exe, resources/app.asar (the shell), resources/aim/ (the server folder)
//   dist/desktop/AIM-<version>-win-x64-setup.exe   the per-user installer
//   dist/desktop/AIM-<version>-win-x64.zip         the same folder as a zip
//
// `--dir` stops after the unpacked app. The desktop app is built for Windows x64 only; `--target=linux` is refused (the Linux app returns as an AppImage), and there is no Windows on Arm.
// The steps, in order: the app's icons (scripts/app-icons.mjs), the shell's two bundles (`@aim/desktop build`), the server folder with AIM's own Node (`build:app --with-node` into
// dist/desktop-aim: the packager copies it to resources/aim), the list of what the installer installs (scripts/installer-components.mjs writes apps/desktop/build/installer-components.nsh from the tools manifest, the Electron pin and the server folder's ExifTool: the installer's components page), then electron-builder with the configuration (apps/desktop/electron-builder.config.mjs). Then the
// unpacked app is checked (`checkLayout`) and the build fails when something is wrong.
//
// The packager downloads programs (Electron's own, and for a full Windows build 7-Zip and NSIS: Task 221's report lists each, with its hash) into its
// caches. A build never does that by surprise: without `--fetch` the script first checks that every file the packager would look for is in its cache and stops, before any slow step,
// naming what is missing and the command that fetches it; with `--fetch` the packager may download, once. The server
// folder needs AIM's own Node (`corepack pnpm tools:fetch --only=node`) and every program the build ships (`corepack pnpm tools:fetch`, fetched already on the development PC);
// both are looked for where `AIM_BUNDLED_TOOLS_DIR` names, else in the checkout's `vendor/tools/<platform>-<arch>`, and a build that cannot find them stops before it builds anything.
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { loadSharp, renderIcons } from './app-icons.mjs';
import { ELECTRON_CHECKSUMS, ELECTRON_VERSION, electronZipName } from '../apps/desktop/packager-pins.mjs';
import { buildApp, findFetchedNode, findFetchedTools, findLinks, realRun, versionOf } from './build-app.mjs';
import { writeComponentsInclude } from './installer-components.mjs';
import { ARCHIVES_FOLDER, makeToolArchives, restoreTools, shippedToolIds } from './installer-tools.mjs';
import { modulesWord, nativeModuleProblems } from './native-modules.mjs';
import { MARKER, loadManifest, platformKey } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const APP = path.join(ROOT, 'apps', 'desktop');

/** The packager's configuration and the folder it writes to (apps/desktop/electron-builder.config.mjs holds the same path, and the server folder it copies in: `dist/desktop-aim`, which `build` below makes). */
export const CONFIG_FILE = path.join(APP, 'electron-builder.config.mjs');
export const OUTPUT_DIR = path.join(ROOT, 'dist', 'desktop');
export const ICON_DIR = path.join(APP, 'build', 'icons');

/** What is built when nothing says otherwise: the Windows app for x64. */
export const BUILT = { target: 'win', arch: 'x64' };

/** The platform name of the target, as Node and the manifest's keys spell it (`<platform>-<arch>`). */
const PLATFORM = 'win32';

const USAGE = 'usage: corepack pnpm build:desktop [--dir] [--fetch] [--target=win] [--arch=x64]';

/** What a refused `--target=linux` says: the Linux desktop app is not built until the AppImage. */
export const LINUX_REFUSED = 'the desktop app is built for Windows only; the Linux app returns as an AppImage';

/** A command line the script refuses: the message says what and why, and is all that is printed. */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * The options of a command line, `{ dirOnly, target, arch, fetch }`: the target is `win` and the arch `x64` unless named; `fetch` (default false) lets the packager download. Refuses, with a message,
 * an unknown argument (`--from` is one), target or arch, `--target=linux` (`LINUX_REFUSED`) and `--arch=arm64` (no Windows on Arm).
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
  if (target === 'linux') throw new UsageError(LINUX_REFUSED);
  if (target !== 'win') {
    throw new UsageError(`unknown target '${target}': the target is win (there is no Mac app, D101); ${USAGE}`);
  }
  if (!['x64', 'arm64'].includes(arch)) {
    throw new UsageError(`unknown arch '${arch}': the architecture is x64; ${USAGE}`);
  }
  if (arch === 'arm64') {
    throw new UsageError('--arch=arm64 is not built for Windows: there is no Windows on Arm app (design 6.10)');
  }
}

/**
 * Why this machine cannot build `options`, as a sentence; undefined when it can. The Windows app: Windows x64 (the helper is compiled with Windows' own C# compiler and the tools fetched are x64
 * ones).
 */
export function hostProblem({ target, arch }, platform = process.platform, hostArch = process.arch) {
  if (target !== 'win') return undefined;
  if (platform !== 'win32') return `the Windows app is built on Windows (AIM's helper is compiled with Windows' own C# compiler); this is ${platform}`;
  if (hostArch !== arch) return `the Windows ${arch} app is built on an x64 machine (the fetched programs and Node are x64 ones); this is ${hostArch}`;
  return undefined;
}

/** The file names of a build of `version`: what the packager's `artifactName` patterns expand to (a test compares them): `{ unpacked, installer, zip }`. */
export function artifactNames(version, arch = BUILT.arch) {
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

/**
 * The problems of an unpacked app, as sentences (an empty list when it is right): every file of the required list is a plain file; the shell's archive holds its bundles and
 * pages; the server folder's VERSION is `version`; its tools folder holds a tool, and each of `toolIds` (the optional tools, put back after the packager) holds its marker; no folder `resources/app` stands beside the archive (the packager's fuse loads only the archive); and no
 * symbolic link or junction is anywhere in the folder (a link would not survive the installer or a zip).
 */
export function checkLayout(appDir, { version, arch = BUILT.arch, key = platformKey(PLATFORM, arch), toolIds = [] } = {}) {
  if (statOf(appDir) === undefined) return [`${appDir} does not exist: the packager made no unpacked app`];
  const problems = [];
  for (const file of REQUIRED_FILES) {
    const stats = statOf(path.join(appDir, ...file.split('/')));
    if (stats === undefined) problems.push(`${file} is missing`);
    else if (!stats.isFile()) problems.push(`${file} is not a plain file`);
  }
  if (statOf(path.join(appDir, 'resources', 'app')) !== undefined) problems.push('resources/app exists beside the archive: the app is the archive only');
  if (statOf(path.join(appDir, 'resources', 'app.asar')) !== undefined) problems.push(...archiveProblems(path.join(appDir, 'resources', 'app.asar'), 'resources/app.asar'));
  problems.push(...toolsProblems(path.join(appDir, 'resources', 'aim'), key, 'resources/aim'));
  // The optional tools are left out of the packager's copy and put back after it (D170): each must be there whole again (its marker is written last by the fetch).
  for (const id of toolIds) {
    if (statOf(path.join(appDir, 'resources', 'aim', 'tools', key, id, MARKER)) === undefined) problems.push(`resources/aim/tools/${key}/${id}/${MARKER} is missing: the tool was not put back after the packager`);
  }
  if (version !== undefined) problems.push(...versionProblems(appDir, version));
  for (const link of findLinks(appDir)) problems.push(`${path.relative(appDir, link)} is a symbolic link or junction: the app holds copies only`);
  return problems;
}

/** The problems of the packager's output folder after a full Windows build: the installer and the zip, by name, each a non-empty file. */
export function checkOutputs(outDir, version, { arch = BUILT.arch } = {}) {
  const names = artifactNames(version, arch);
  const wanted = [names.installer, names.zip];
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

/** The words of a command line that repeat a build's options (not `--fetch`): just `--dir` when asked. */
function commandWords({ dirOnly }) {
  return dirOnly ? ' --dir' : '';
}

/**
 * The text of a build that stops for want of downloads: each problem with where the packager looks. For what `--fetch` can mend (a file not in its cache) the command that fetches
 * it and that later builds need none; a variable the packager stops on (`fix`) is to be corrected first; one this check cannot judge (`unjudged`) is to be unset or the build run with `--fetch`.
 */
export function fetchAdvice(missing, { dirOnly }) {
  const lines = missing.map((m) => (m.file === undefined ? `  - ${m.label}: ${m.why}` : `  - ${m.label}: ${m.file} ${m.why}`));
  const command = `corepack pnpm build:desktop${commandWords({ dirOnly })} --fetch`;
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
 * `arch` chooses Electron's zip (win32 x64) and the archives are Windows' own.
 */
export async function packagerCaches({ app = APP, arch = BUILT.arch } = {}) {
  const fromBuilder = createRequire(createRequire(path.join(app, 'package.json')).resolve('electron-builder/package.json'));
  const libDir = path.dirname(fromBuilder.resolve('app-builder-lib/package.json'));
  const fromLib = createRequire(path.join(libDir, 'package.json'));
  const getDir = path.dirname(fromLib.resolve('@electron/get'));
  const { Cache } = fromLib(path.join(getDir, 'Cache.js'));
  const { getArtifactFileName, getArtifactRemoteURL, getArtifactVersion } = fromLib(path.join(getDir, 'artifact-utils.js'));
  const { getCacheDirectory } = fromLib(path.join(libDir, 'out', 'util', 'electronGet.js'));
  const details = { version: ELECTRON_VERSION, platform: PLATFORM, arch, artifactName: 'electron', mirrorOptions: {} };
  details.version = getArtifactVersion(details);
  const url = await getArtifactRemoteURL(details);
  return {
    electron: { label: `Electron ${ELECTRON_VERSION} for Windows ${arch}`, file: new Cache().getCachePath(url, getArtifactFileName(details)), sha256: ELECTRON_CHECKSUMS[electronZipName(details.platform, arch)] },
    builderCacheDir: getCacheDirectory({ allowEnvVarOverride: true }),
    archives: BUILDER_ARCHIVES,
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
 * The packager's command line: its program run by Node (no shell, no bare name), the configuration, the target (`--win`) and the architecture (`--x64`), nothing published; `--dir` stops at the unpacked app.
 */
export function packagerArgs({ cli, dirOnly, arch = BUILT.arch, configFile = CONFIG_FILE }) {
  return [process.execPath, cli, '--config', configFile, '--win', `--${arch}`, '--publish', 'never', ...(dirOnly ? ['--dir'] : [])];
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
  return buildApp({ root, out, withNode: true, toolsFromFetchedDir: true, platform: PLATFORM, arch: options.arch });
}

/** What the server folder needs, as the problems that stop the build: Node and the tools fetched for this target. */
function inputProblems({ root, options }) {
  return serverInputProblems({ root, platform: PLATFORM, arch: options.arch });
}

/** The line that says the unpacked app is right: the one the app smoke matches. */
const layoutLine = () => `build-desktop: the layout is right (${REQUIRED_FILES.length} files, the shell's archive, the tools, no link)`;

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
 * `checkInputs()` answers what the server folder lacks. Returns `{ version, unpacked, installer, zip }` (the installer and the zip undefined with `--dir`).
 * The five optional tools are the installer's own archives (D170): `makeArchives({ serverDir, key, ids, outDir, say })` makes them (a full build only: a `--dir` build has no installer) and
 * answers `{ <id>: { file, last } }` for the list the installer is generated from; the packager leaves the tools out of its copy of the server folder (apps/desktop/electron-builder.config.mjs),
 * and `putToolsBack({ serverDir, unpackedDir, zipFile, key, ids })` puts them into the unpacked app and the zip (no zip with `--dir`) before the layout is checked.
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
  checkDownloads = async ({ full }) => missingDownloads({ ...(await packagerCaches({ app, arch: options.arch })), full }),
  checkInputs = () => inputProblems({ root, options }),
  makeArchives = ({ serverDir, key, ids, outDir, say }) => makeToolArchives({ serverDir, key, ids, outDir, say }),
  // The installer's list of what it installs (components page, D151): written from the manifest, the Electron pin, the server folder's ExifTool, the tools' sizes and their archives before the packager reads installer.nsh.
  makeComponents = ({ serverDir, version, archives }) => writeComponentsInclude({ serverDir, aimVersion: version, archives }),
  putToolsBack = ({ serverDir, unpackedDir, zipFile, key, ids }) => restoreTools({ serverDir, unpackedDir, zipFile, key, ids }),
  checkModules,
  log = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  const version = versionOf(root);
  const { arch } = options;
  const names = artifactNames(version, arch);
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
  const missing = toolsProblems(serverDir, platformKey(PLATFORM, arch), serverDir);
  if (missing.length > 0) throw new Error(`the server folder is wrong, so the packager is not run: ${missing.join('; ')}`);
  const key = platformKey(PLATFORM, arch);
  const toolIds = shippedToolIds(loadManifest(), key);
  if (!options.dirOnly) {
    // One archive for each optional tool, which the installer unpacks when its box is ticked; the packager's copy of the server folder has none of them.
    log(`build-desktop: the archives of the optional tools -> ${path.join(root, 'dist', ARCHIVES_FOLDER)}`);
    const archives = await makeArchives({ serverDir, key, ids: toolIds, outDir: path.join(root, 'dist', ARCHIVES_FOLDER), say: log });
    log('build-desktop: the list of what the installer installs -> apps/desktop/build/installer-components.nsh');
    await makeComponents({ serverDir, version, archives });
  }
  clearOutput(outDir, root);
  await step(`electron-builder (${options.fetch ? 'may download programs: --fetch' : 'downloads no program unless a cache file is removed before it reads it: its caches were checked'})`, packagerArgs({ cli, dirOnly: options.dirOnly, arch }), app, packagerEnv(options));
  const unpacked = path.join(outDir, names.unpacked);
  // The tools the packager left out are put back into the unpacked app and the zip, which stay whole; the layout check and the native modules' check read them there.
  log(`build-desktop: the optional tools back into ${options.dirOnly ? 'the unpacked app' : 'the unpacked app and the zip'}`);
  await putToolsBack({ serverDir, unpackedDir: unpacked, zipFile: options.dirOnly ? undefined : path.join(outDir, names.zip), key, ids: toolIds });
  const { problems, modules } = await unpackedProblems({ unpacked, version, outDir, options, root, toolIds, checkModules });
  if (problems.length > 0) throw new Error(`the build is wrong (${problems.length} problem(s)):\n  ${problems.join('\n  ')}`);
  log(`build-desktop: the native modules of resources/aim meet their imports (${modulesWord(modules)} read)`);
  log(layoutLine());
  log(`build-desktop: ${unpacked}`);
  return { version, unpacked, ...madeFiles({ options, names, outDir, log }) };
}

/** The packages of a full Windows build, `{ installer, zip }` as absolute paths, each logged with its size; none for `--dir`. */
function madeFiles({ options, names, outDir, log }) {
  if (options.dirOnly) return {};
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
