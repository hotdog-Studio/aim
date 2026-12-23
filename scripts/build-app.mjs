#!/usr/bin/env node
// scripts/build-app.mjs — assembles the runnable build folder, `dist/aim/`: what the Dockerfile puts in /app, on any
// platform, in one folder that starts with `node start.mjs`:
//
//   dist/aim/
//     worker/               the worker's production deploy: dist/main.mjs and node_modules (the Immich CLI among them)
//     web/                  Next's standalone output (the server is web/apps/web/server.js) with .next/static and public beside it
//     start.mjs             the supervisor (scripts/start.mjs)
//     web-entry.mjs         what the supervisor starts for the web: it loads web/apps/web/server.js, and ends with the supervisor (scripts/web-entry.mjs)
//     lan-door.mjs          the door the supervisor starts when the desktop app lets other devices in: it imports nothing but Node's own modules (scripts/lan-door.mjs)
//     helper/aim-helper.exe the Windows helper (Windows only; scripts/build-win-helper.mjs compiles it)
//     tools/<platform>-<arch>/<tool>/   the programs `corepack pnpm tools:fetch` fetched that a build ships (big files hard-linked, the rest copied)
//     tools/<platform>-<arch>/shipped-programs.txt   the programs of those tools, one a line: the worker never looks one of them up on PATH
//     node/                 AIM's own Node: only with --with-node; the program (node.exe on Windows, bin/node on Linux) and Node's LICENSE, copied from what `tools:fetch --only=node` fetched
//     VERSION               the version of the root package.json
//
//   corepack pnpm build:app [--out=<folder>] [--with-node]       default dist/aim; --with-node adds node/ (the desktop app starts `node/node.exe start.mjs`, on Linux `node/bin/node start.mjs`)
//   node dist/aim/start.mjs                        start it; `node dist/aim/start.mjs stop` stops it
//
// It copies and never links, bar two things: the big executables of the fetched tools are hard links, real files to everything but a count, and the Linux build folder carries a tool's
// symbolic links that lead inside that tool's own folder (Hugin's Debian libraries) as the same relative links (see `copyTools` and scripts/tool-links.mjs).
// The folder can be moved or packaged. The worker is deployed with pnpm's hoisted linker (a flat
// node_modules of real folders), because the default linker joins the virtual store with absolute Windows junctions that break the
// moment the folder moves. The deploy is not pnpm's `--legacy` one: that one ignores the lockfile under the hoisted linker (it resolved
// newer versions than the ones tested), where the shared-lockfile deploy (`inject-workspace-packages`) installs the locked set, the same
// one the Dockerfile's deploy installs. Next's standalone output holds absolute junctions too; they are copied as the folders they point
// to. Whatever other link is left anywhere under the folder fails the build. The Dockerfile does not use this script.
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL, URL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { build as buildWinHelper } from './build-win-helper.mjs';
import { modulesWord, nativeModules } from './native-modules.mjs';
import { checkToolsFolder, describeNeeds, fixOf, programNeeds as realProgramNeeds, toolNeeds } from './pe-needs.mjs';
import { resolveCommand, runner } from './run.mjs';
import { toolLinkProblem } from './tool-links.mjs';
import { fetchedToolsDir, loadManifest, MARKER, NODE_NAME, nodeOf, nodeProgramOf, platformKey, toolsOf, vendorToolsDir } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
export const DEFAULT_OUT = path.join(ROOT, 'dist', 'aim');

/** The version in `<root>/package.json`. */
export function versionOf(root, read = (file) => readFileSync(file, 'utf8')) {
  const { version } = JSON.parse(read(path.join(root, 'package.json')));
  if (typeof version !== 'string' || version === '') throw new Error(`${path.join(root, 'package.json')} has no version`);
  return version;
}

/**
 * The commands of a build, in order, each `{ argv, env }` (env laid over the caller's): the web build, the worker build and the worker's
 * deploy into `deployTarget`. `deployTarget` is given relative to the repo root, where the commands run, so on Windows (where `corepack`
 * is a `.cmd` shim started through cmd.exe, see scripts/run.mjs `resolveCommand`) no argument holds a space.
 */
export function buildCommands({ version, deployTarget }) {
  return [
    { argv: ['corepack', 'pnpm', '--filter', '@aim/web', 'build'], env: { NEXT_PUBLIC_APP_VERSION: version, NEXT_TELEMETRY_DISABLED: '1' } },
    { argv: ['corepack', 'pnpm', '--filter', '@aim/worker', 'build'], env: {} },
    {
      argv: ['corepack', 'pnpm', '--config.inject-workspace-packages=true', '--config.node-linker=hoisted', '--filter', '@aim/worker', 'deploy', '--prod', deployTarget],
      env: {},
    },
  ];
}

/** Every symlink and junction under `dir` (lstat tells them from folders; Node reports a junction as a symbolic link), as paths. */
export function findLinks(dir, { lstat = lstatSync, readdir = (d) => readdirSync(d) } = {}) {
  const found = [];
  const walk = (current) => {
    for (const name of readdir(current)) {
      const entry = path.join(current, name);
      const stats = lstat(entry);
      if (stats.isSymbolicLink()) found.push(entry);
      else if (stats.isDirectory()) walk(entry);
    }
  };
  walk(dir);
  return found;
}

/**
 * The entries of `dir` (the folder itself too) that the group or others may write, `[{ path, mode }]` in a fixed order (a folder before what is in it, names sorted). A link is never judged and never followed (it has no mode
 * of its own, and what it points to may be outside the folder). Meaningful where the file system keeps POSIX modes: a Linux build.
 */
export function findGroupOtherWritable(dir, { lstat = lstatSync, readdir = (d) => readdirSync(d) } = {}) {
  const found = [];
  const walk = (current) => {
    const stats = lstat(current);
    if (stats.isSymbolicLink()) return;
    if ((stats.mode & 0o022) !== 0) found.push({ path: current, mode: stats.mode & 0o7777 });
    if (stats.isDirectory()) for (const name of readdir(current).toSorted((a, b) => a.localeCompare(b, 'en'))) walk(path.join(current, name));
  };
  walk(dir);
  return found;
}

/**
 * Takes the write bits of the group and of others off everything under `dir` (the folder too; every other bit stays, the execute bits included), and answers how many entries it changed. Links are skipped, so nothing
 * outside the folder is ever touched. A Linux build folder holds nothing its group or others may write whatever wrote it: Next's bundler (Turbopack) writes its output with the fixed mode 0664, whatever the umask.
 *
 * A tool's file that `copyTools` hard-linked from the fetched folder (where the volume allows) is the same inode as the fetched copy, so clearing its two bits here clears them in the fetched copy too. That is
 * acceptable, and checked: the fetch's own unpackers give every member 0644 or 0755 (scripts/tools-unpack.mjs `modeOf`, applied with a chmod after the move) and a zip's members 0755 or the process's default mode
 * (scripts/tools-zip.mjs), so under the usual umask 022 the fetched file has no such bit and the change touches nothing, and under umask 002 it only makes the fetched file what the fetch meant it to be. Only these two
 * bits ever change, and a file the build may not change (not its own) stops the build with a sentence that names it.
 */
export function clearGroupOtherWrite(dir, { lstat = lstatSync, readdir = (d) => readdirSync(d), chmod = chmodSync } = {}) {
  const found = findGroupOtherWritable(dir, { lstat, readdir });
  for (const { path: entry, mode } of found) {
    try {
      chmod(entry, mode & ~0o022);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`a Linux build folder may not hold an entry its group or others can write, and the build may not change ${entry} (mode ${mode.toString(8)}): ${why}`, { cause: error });
    }
  }
  return found.length;
}

/** The version in `<dir>/package.json`, or '' when there is none. */
function packageVersion(dir) {
  try {
    return String(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version ?? '');
  } catch {
    return '';
  }
}

/** The real path of `file` (a link followed, as a junction on Windows or a symlink elsewhere), or '' when it leads nowhere. */
function realPathOrEmpty(file) {
  try {
    return realpathSync.native(file);
  } catch {
    return '';
  }
}

/** The `{ name, from }` of every package folder or link directly in `modules` (scoped names as `@scope/name`). */
function entriesOf(modules) {
  const entries = [];
  for (const name of readdirSync(modules)) {
    if (!name.startsWith('@')) entries.push({ name, from: path.join(modules, name) });
    else for (const sub of readdirSync(path.join(modules, name))) entries.push({ name: `${name}/${sub}`, from: path.join(modules, name, sub) });
  }
  return entries;
}

/** Every `<id>/node_modules/<name>` of the virtual store, as `{ name, from }`; pnpm's hoisting folder (`.pnpm/node_modules`) is not an id. */
function storeEntries(store) {
  return readdirSync(store)
    .filter((id) => id !== 'node_modules')
    .flatMap((id) => entriesOf(path.join(store, id, 'node_modules')));
}

/**
 * The versions of each name in the store, in the order they were met: `name -> Map(version -> { from, dependedOn })`. A version is a
 * fallback (`dependedOn: false`) when pnpm's hoisting folder leads to it and nothing else does. It is depended on when some link leads to
 * it: a link among the store's own entries (a package's dependency, which pnpm puts in that package's node_modules) or one of
 * `externalLinks` (the app's own node_modules and the like). The hoisting folder is no dependency: it is pnpm's fallback for packages that
 * require what they do not declare, and holds one version per name whichever the packages asked for. An entry nothing leads to at all is
 * counted as depended on, the cautious reading.
 */
function versionsOfStore(store, externalLinks) {
  const entries = storeEntries(store);
  const hoistedDir = path.join(store, 'node_modules');
  const hoisted = new Set(existsSync(hoistedDir) ? entriesOf(hoistedDir).map((e) => realPathOrEmpty(e.from)) : []);
  const linked = new Set([...entries.filter((e) => lstatSync(e.from).isSymbolicLink()).map((e) => e.from), ...externalLinks].map((file) => realPathOrEmpty(file)));
  const names = new Map();
  for (const { name, from } of entries) {
    const versions = names.get(name) ?? new Map();
    names.set(name, versions);
    const version = packageVersion(from);
    const real = realPathOrEmpty(from);
    const dependedOn = linked.has(real) || lstatSync(from).isSymbolicLink() || !hoisted.has(real);
    const known = versions.get(version);
    if (known === undefined) versions.set(version, { from, dependedOn });
    else known.dependedOn ||= dependedOn;
  }
  return names;
}

/**
 * Which version of `name` the flat node_modules holds, and the line to say for each one left out. One version: that one. Several: the one
 * version something depends on, the others being pnpm's hoisted fallbacks (in a flat layout whatever would have reached one finds the kept
 * version, and no package may rely on the version of something it does not declare); more or fewer than one depended-on version cannot be
 * decided and fails the build.
 */
function chooseVersion(name, versions) {
  const all = [...versions.entries()];
  if (all.length === 1) return { kept: all[0], leftOut: [] };
  const depended = all.filter(([, info]) => info.dependedOn);
  if (depended.length !== 1) {
    const named = depended.length > 1 ? depended : all; // the versions packages depend on, not a fallback met before them
    throw new Error(`the web output holds two versions of ${name} (${named[0][0]} and ${named[1][0]}); a flat node_modules cannot hold both`);
  }
  return { kept: depended[0], leftOut: all.filter((entry) => entry !== depended[0]) };
}

/**
 * Flattens a pnpm virtual store (`.pnpm/<id>/node_modules/<name>`, the packages as folders and their dependencies as links) into one
 * node_modules of real folders at `destModules`, the layout Node resolves without any link: every package once, by name. Two versions of
 * one name cannot share a folder: when packages of the output depend on both, the build fails; when only one is depended on and the other is
 * a fallback only pnpm's hoisting folder leads to, the dependency is kept and `log` says which version was left out. `externalLinks` are the
 * links outside the store (the app's own node_modules) whose targets count as depended on. Links are followed.
 */
export function flattenStore(store, destModules, { externalLinks = [], log = () => undefined } = {}) {
  for (const [name, versions] of versionsOfStore(store, externalLinks)) {
    const { kept, leftOut } = chooseVersion(name, versions);
    cpSync(kept[1].from, path.join(destModules, ...name.split('/')), { recursive: true, dereference: true });
    for (const [version] of leftOut) {
      log(`build-app: ${name}: kept ${kept[0]}, which the web output depends on; left out ${version}, which only pnpm's hoisting folder leads to (a fallback no package declares)`);
    }
  }
}

/** A file of a developer's checkout that a build folder must never carry: an environment file (`.env`, `.env.local`, ...) or a log. */
export function isDeveloperFile(name) {
  return name === '.env' || name.startsWith('.env.') || name.endsWith('.log');
}

/**
 * Next's standalone output into `webOut`, without a link and runnable from there. Its node_modules is a pnpm virtual store joined by
 * absolute junctions; copied as folders, each package would lose the dependencies that sat beside it in the store. So the store is
 * flattened into `webOut/node_modules` (Node finds a package's dependencies there from anywhere below), the links of the app folder's own
 * node_modules (`apps/web/node_modules/next`) are dropped for the flat copy, and the output's `.next/node_modules` (the hashed names of
 * the packages the server bundle leaves external) are copied as the folders they point to.
 */
export function copyWebServer(standalone, webOut, log = () => undefined) {
  const store = path.join(standalone, 'node_modules', '.pnpm');
  const appsDir = path.join(standalone, 'apps');
  const dropped = [];
  cpSync(standalone, webOut, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      if (src === store || src.startsWith(store + path.sep)) return false;
      if (isDeveloperFile(path.basename(src))) return false;
      const parent = path.dirname(src);
      const inAppModules = path.basename(parent) === 'node_modules' && path.dirname(path.dirname(parent)) === appsDir;
      if (inAppModules && lstatSync(src).isSymbolicLink()) {
        dropped.push(path.basename(src));
        return false;
      }
      return true;
    },
  });
  if (existsSync(store)) {
    // Every link of the output outside the store (the apps' own node_modules, the hashed externals of .next) is a dependency of the web.
    const externalLinks = findLinks(standalone, { readdir: (d) => readdirSync(d).filter((name) => path.join(d, name) !== store) });
    flattenStore(store, path.join(webOut, 'node_modules'), { externalLinks, log });
  }
  for (const name of dropped) {
    if (!existsSync(path.join(webOut, 'node_modules', name))) throw new Error(`the web output's ${name} is not in its virtual store`);
  }
}

/**
 * Removes every `.bin` folder under `dir`: the launchers a package manager puts beside the packages (symlinks on Linux, .cmd and .ps1
 * shims on Windows). Nothing in the build folder starts a package's command by name, and a symlink there would break "copies only".
 */
export function removeBinFolders(dir, { readdir = (d) => readdirSync(d, { withFileTypes: true }), remove = (d) => rmSync(d, { recursive: true, force: true }) } = {}) {
  for (const entry of readdir(dir)) {
    if (!entry.isDirectory()) continue;
    const child = path.join(dir, entry.name);
    if (entry.name === '.bin') remove(child);
    else removeBinFolders(child, { readdir, remove });
  }
}

/**
 * Keeps of better-sqlite3's build folder only the compiled module, as a prebuilt download would have left it: when node-gyp had to compile,
 * the objects, makefiles and the static sqlite3.a (about 18 MB) must not ship (the Dockerfile does the same).
 */
export function pruneSqliteBuild(workerDir) {
  const build = path.join(workerDir, 'node_modules', 'better-sqlite3', 'build');
  if (!existsSync(build)) return;
  const release = path.join(build, 'Release');
  for (const name of readdirSync(build)) {
    if (name !== 'Release') rmSync(path.join(build, name), { recursive: true, force: true });
  }
  if (!existsSync(release)) return;
  for (const name of readdirSync(release)) {
    if (name !== 'better_sqlite3.node') rmSync(path.join(release, name), { recursive: true, force: true });
  }
}

/** Starts `argv` in `cwd` with `env` laid over this process's environment; resolves with its exit code. No shell string: see `resolveCommand`. */
export function realRun(argv, { cwd, env }, platform = process.platform) {
  const { file, args } = resolveCommand(argv, platform);
  return runner(cwd, { ...process.env, ...env }).exitCode(file, args);
}

/**
 * Refuses an output folder that `rmSync` must not clear: a drive or filesystem root, the repository or a folder that holds it, a file, a
 * folder that has files and does not carry the marker of an earlier build of this script (a `VERSION` file and a `start.mjs`). A missing
 * folder and an empty one are fine.
 */
export function assertSafeOut(root, out, { stat = lstatSync, readdir = (d) => readdirSync(d) } = {}) {
  const target = path.resolve(out);
  if (target === path.parse(target).root) throw new Error(`${target} is the root of a drive; the build folder must be a folder of its own`);
  const toRepo = path.relative(target, path.resolve(root));
  if (toRepo === '' || !(toRepo.startsWith('..') || path.isAbsolute(toRepo))) {
    throw new Error(`${target} is the repository or holds it; the build folder must be a folder of its own`);
  }
  let stats;
  try {
    stats = stat(target);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  if (!stats.isDirectory()) throw new Error(`${target} exists and is not a folder`);
  const names = readdir(target);
  if (names.length > 0 && !(names.includes('VERSION') && names.includes('start.mjs'))) {
    throw new Error(`${target} is not empty and is not an earlier build folder (no VERSION and start.mjs): it is not cleared`);
  }
}

/** The `name@version` keys of the `packages:` section of a pnpm-lock.yaml, as a Set. */
export function lockedPackages(lockText) {
  return new Set(Object.keys(parseYaml(lockText)?.packages ?? {}));
}

/**
 * The deploy must install the lockfile's set (the build folder runs what the tests ran): every package under `workerDir/node_modules`, at
 * any depth, must be at a version the root lockfile lists for it. The workspace package `@aim/core` is the one exception. Fails naming the
 * first few that are not.
 */
export function checkLockedVersions(workerDir, lockText) {
  const locked = lockedPackages(lockText);
  const unlocked = [];
  const unreadable = [];
  const visit = (dir) => {
    let info;
    try {
      info = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    } catch {
      info = undefined;
    }
    if (typeof info?.name !== 'string' || typeof info.version !== 'string') {
      unreadable.push(dir); // fail closed: a folder in node_modules whose package cannot be named is not one the lockfile vouches for
    } else if (info.name !== '@aim/core' && !locked.has(`${info.name}@${info.version}`)) {
      unlocked.push(`${info.name}@${info.version}`);
    }
    walk(path.join(dir, 'node_modules'));
  };
  const walk = (modules) => {
    if (!existsSync(modules)) return;
    for (const name of readdirSync(modules)) {
      if (name.startsWith('.')) continue;
      if (name.startsWith('@')) for (const sub of readdirSync(path.join(modules, name))) visit(path.join(modules, name, sub));
      else visit(path.join(modules, name));
    }
  };
  walk(path.join(workerDir, 'node_modules'));
  if (unreadable.length > 0) {
    throw new Error(`the deployed worker has ${unreadable.length} folder(s) under node_modules without a readable package.json (name and version), for example ${unreadable.slice(0, 5).join(', ')}`);
  }
  if (unlocked.length > 0) {
    throw new Error(`the deployed worker holds ${unlocked.length} package version(s) the root pnpm-lock.yaml does not list, for example ${unlocked.slice(0, 5).join(', ')}`);
  }
}

/**
 * The Immich CLI ships inside AIM: the deployed worker must hold it where the worker finds it, `<worker>/node_modules/@immich/cli`
 * from the folder the bundle sits in (`<worker>/dist`, the worker's own `bundledImmichEntry`). Returns the entry file; fails the build
 * when there is none inside `workerDir` (a copy further up the tree is not the deployed one).
 */
export async function assertBundledCli(workerDir) {
  const { bundledImmichEntry } = await import(new URL('../apps/worker/src/tools.ts', import.meta.url).href);
  const entry = bundledImmichEntry(path.join(workerDir, 'dist'));
  const inside = entry === undefined ? '..' : path.relative(workerDir, entry);
  if (inside.startsWith('..') || path.isAbsolute(inside)) {
    throw new Error(`the deployed worker (${workerDir}) holds no Immich CLI at node_modules/@immich/cli: @immich/cli must be a dependency of @aim/worker`);
  }
  return entry;
}

/** The files of libheif-js the built-in HEIC decoder loads (apps/worker/src/transforms/heif-wasm.ts): its factory and the .wasm it reads. */
const HEIF_PACKAGE_FILES = ['libheif-js/libheif-wasm/libheif.js', 'libheif-js/libheif-wasm/libheif.wasm'];

/**
 * The built-in HEIC decoder ships inside AIM as a child process of its own, `<worker>/dist/heif-wasm-child.mjs` (a second tsup entry, found beside main.mjs), which
 * loads `libheif-js` and its .wasm from the deployed node_modules. On Windows it is the only HEIC path there is, and every unit and lane test runs its TypeScript source,
 * so a tsup or deploy change that lost the file or the package would leave every gate green and every HEIC import failing. Fails the build when the child is not
 * in `<workerDir>/dist` or when libheif-js's factory or .wasm does not resolve from there to a file inside `workerDir` (a copy further up the tree is not the deployed one).
 * Returns the child's file. The native smoke then RUNS it on a committed picture (scripts/preflight-native.mjs `proveHeifChild`).
 */
export function assertBundledHeif(workerDir) {
  const dist = path.join(workerDir, 'dist');
  const child = path.join(dist, 'heif-wasm-child.mjs');
  if (!existsSync(child)) {
    throw new Error(`the worker build (${dist}) holds no heif-wasm-child.mjs: the built-in HEIC decoder's child process (a second entry of apps/worker/tsup.config.ts, started beside main.mjs) is missing`);
  }
  const from = createRequire(path.join(dist, 'main.mjs'));
  for (const file of HEIF_PACKAGE_FILES) {
    let found;
    try {
      found = from.resolve(file);
    } catch {
      found = undefined;
    }
    const inside = found === undefined ? '..' : path.relative(workerDir, found);
    if (inside.startsWith('..') || path.isAbsolute(inside)) {
      throw new Error(`the deployed worker (${workerDir}) holds no ${file}: libheif-js must be a dependency of @aim/worker, and the built-in HEIC decoder loads it from node_modules`);
    }
  }
  return child;
}

/** The errors that mean "this volume or file system cannot hard-link": the file is copied instead. */
const LINK_FALLBACK = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EMLINK', 'ENOSYS', 'EISDIR']); // EISDIR: libuv's name for what CreateHardLink answers on FAT and exFAT (from its mapping, not seen on such a volume)

/** Hard-links `source` to `target`; false when this volume or file system cannot (the caller copies), an error otherwise. */
function tryLink(io, source, target) {
  try {
    io.link(source, target);
    return true;
  } catch (e) {
    if (LINK_FALLBACK.has(e?.code)) return false;
    throw e;
  }
}

/**
 * Files from this size up are hard-linked; smaller ones are copied. Measured on the development PC (stand-in files, Windows 11, NTFS, Defender on):
 * linking the 200 MB file took 1 ms against 108 ms to copy it, but linking 3000 files of 40 KB took 4.7 s against 3.1 s to copy them, so a link only
 * pays for the big executables, and the many small files of an install are copied.
 */
export const LINK_MIN_BYTES = 4 * 1024 * 1024;

/**
 * The list a build writes in `tools/<platform>-<arch>/`: every program of every tool it placed, one a line (the worker's `SHIPPED_FILE`, which `apps/worker/src/tools.ts` reads and a script
 * test pins to this name). The worker never looks a program of the list up on PATH, so a missing one is missing and no copy of the system's runs in its place.
 */
export const SHIPPED_FILE = 'shipped-programs.txt';

/** The text of `SHIPPED_FILE` for the tools of `entries` (manifest entries): their `provides` and the programs they `alsoChecks` (Hugin's nona, which its executor starts), once each, by code point, LF. */
const shippedText = (entries) => `${[...new Set(entries.flatMap((tool) => [...tool.provides, ...(tool.alsoChecks ?? [])]))].toSorted(byCodePoint).join('\n')}\n`;

/** The platforms whose build folder may carry a tool's links: the Linux one, for Debian's libraries. Every other build folder holds copies only. */
const PLATFORMS_WITH_TOOL_LINKS = new Set(['linux']);

/** `a` before `b` by plain code points: the same order on every machine. */
const byCodePoint = (a, b) => (a < b ? -1 : Number(a > b));

/**
 * Makes the links a tool's folder holds, once every folder and file is in place. Each link of `found` (`{ source, to, target, at }`: where it is in the fetched folder, where it goes,
 * its text, its name below the tool's folder) is first checked against the fetched folder by the rule of scripts/tool-links.mjs (relative, and leading inside `src`), and the first
 * that breaks it fails the build; then every link is made with the SAME text (never resolved to a copy, never made absolute: the folder moves when it is packaged and installed). Made
 * last and in the order of their names, so that no file or folder is ever placed below one; each is made by `symlink`, which never follows its last name and refuses a place that exists.
 */
function placeLinks(src, found, io) {
  for (const entry of found) {
    const problem = toolLinkProblem(src, entry.source);
    if (problem !== undefined) throw new Error(problem);
  }
  for (const entry of found.toSorted((a, b) => byCodePoint(a.at, b.at))) io.symlink(entry.target, entry.to);
}

/**
 * Every file of the tool folder `src` into `dest`: a big one by hard link where that works, any other (or one the volume cannot link) by copy. A link inside `src` is refused, unless
 * `links` says this build folder may carry the tool's links: then it is left for `placeLinks`, which makes it after the last file. Nothing is written through a link: the walk
 * reads `src` with lstat and never goes into a link; every folder of `dest` is made new (a place that exists, a link too, fails with EEXIST) and every file is made by a copy or a link that
 * refuse a name that exists, so nothing written is ever below a link, and the links come last. Returns `{ counts, links }`: the counts of the files and the links that were made.
 */
function placeTree(src, dest, io, { links = false } = {}) {
  const counts = { files: 0, linked: 0, copied: 0, bytes: 0 };
  const found = [];
  const walk = (from, to, below) => {
    mkdirSync(to);
    for (const name of readdirSync(from)) {
      const source = path.join(from, name);
      const target = path.join(to, name);
      const at = below === '' ? name : `${below}/${name}`;
      const stats = lstatSync(source);
      if (stats.isSymbolicLink()) {
        if (!links) throw new Error(`${source} is a link: a build folder holds copies only`);
        found.push({ source, to: target, target: readlinkSync(source), at });
      } else if (stats.isDirectory()) {
        walk(source, target, at);
      } else {
        counts.files += 1;
        counts.bytes += stats.size;
        if (stats.size >= LINK_MIN_BYTES && tryLink(io, source, target)) counts.linked += 1;
        else {
          io.copy(source, target);
          counts.copied += 1;
        }
      }
    }
  };
  mkdirSync(path.dirname(dest), { recursive: true });
  walk(src, dest, '');
  placeLinks(src, found, io);
  return { counts, links: found };
}

/** `name (3 files, 3 linked, 0 copied)`, and `, 7 links` when the tool carries links. */
function describePlaced({ name, files, linked, copied }, links = 0) {
  const noun = files === 1 ? 'file' : 'files';
  const linkWord = links === 1 ? 'link' : 'links';
  const more = links === 0 ? '' : `, ${links} ${linkWord}`;
  return `${name} (${files} ${noun}, ${linked} linked, ${copied} copied${more})`;
}

/**
 * Puts the fetched tools a build ships (the manifest's `ships: true`, complete: they carry the marker) under `<out>/tools/<platform>-<arch>/<tool>`,
 * where the worker looks from its own module folder (`bundledToolsDir`). Hundreds of MB, so each big file (LINK_MIN_BYTES and up: the executables) is
 * a hard link into `vendor/tools` where the volume allows (nothing is copied, the build stays fast) and a copy where it does not; the small ones are
 * copied (as is every file where the volume or file system cannot link). A hard link is a real file to a packager and to a move within the volume; it
 * is a second name for the same bytes, and nothing here writes through it. A later step that changes a file in place (signing the executables, for
 * the Electron sprint) would change `vendor`'s copy too: copy first, or break the links, before such a step. After a build `dist/aim/tools` therefore
 * holds links or copies of what `vendor/tools` holds, and deleting `vendor/tools` does not free the linked files while the build folder exists. Returns `{ key, placed: [{ name, files, linked, copied, bytes }], links: [{ tool, at, target }] }`; a tool that was not fetched is left out. A link inside a tool's folder is refused, with one exception: the Linux build folder
 * carries a link that is relative and leads inside that same tool's folder (Debian's library links, in Hugin's set) as the same relative link, made after every file and folder of the tool (`placeTree`), counted
 * in `links` and not in `placed`; a link that leaves the folder, an absolute one, and a link in any other platform's build folder fail the build. With any tool placed it also writes
 * `SHIPPED_FILE` beside them, the programs of the tools it placed.
 */
export function copyTools({ root, out, platform, arch, manifest, link = linkSync, copy = copyFileSync, symlink = symlinkSync, log = () => undefined, env = process.env, fromFetched = false }) {
  const key = platformKey(platform, arch);
  const listed = Object.entries(toolsOf(manifest, key));
  const placed = [];
  const placedEntries = [];
  const links = [];
  const withLinks = PLATFORMS_WITH_TOOL_LINKS.has(platform);
  // The tools come from the checkout's own vendor/tools, or with `fromFetched` (the desktop build) from where `fetchedToolsDir` finds what `tools:fetch` fetched, as Node is found.
  const base = fromFetched ? fetchedToolsDir(root, key, env) : vendorToolsDir(root, key);
  for (const [name, tool] of listed) {
    if (base === undefined) break;
    const src = path.join(base, name);
    if (tool.ships !== true || !existsSync(path.join(src, MARKER))) continue;
    const done = placeTree(src, path.join(out, 'tools', key, name), { link, copy: (a, b) => copy(a, b, 1), symlink }, { links: withLinks });
    placed.push({ name, ...done.counts });
    placedEntries.push(tool);
    links.push(...done.links.map((l) => ({ tool: name, at: `${name}/${l.at}`, target: l.target })));
  }
  if (placed.length > 0) writeFileSync(path.join(out, 'tools', key, SHIPPED_FILE), shippedText(placedEntries));
  if (placed.length > 0) log(`build-app: tools: ${placed.map((p) => describePlaced(p, links.filter((l) => l.tool === p.name).length)).join(', ')}`);
  else if (listed.length === 0) log(`build-app: the manifest lists no fetched tools for ${key}: the app looks for its programs on PATH and in the tools folder`);
  else {
    const variable = env.AIM_BUNDLED_TOOLS_DIR ? `; AIM_BUNDLED_TOOLS_DIR is set (${env.AIM_BUNDLED_TOOLS_DIR}), so a run from this folder finds them there and this folder carries none of its own` : '';
    log(`build-app: no fetched tools in ${path.join('vendor', 'tools', key)} (run corepack pnpm tools:fetch): the app looks for its programs on PATH and in the tools folder${variable}`);
  }
  return { key, placed, links };
}

/** The name of the placed tool whose folder holds `found` somewhere below its top, or undefined (it is in none of them, or it is a tool's folder itself). */
function toolHolding(toolsFolder, found, tools) {
  const relative = path.relative(toolsFolder, found);
  const [first, ...rest] = relative.split(path.sep);
  return first !== '..' && rest.length > 0 && !path.isAbsolute(relative) && tools.includes(first) ? first : undefined;
}

/**
 * The links under `out` that a build folder may not hold, in two lists (each in the order of the names): `stray`, the links that are anywhere but in a tool this build placed (or any link at all, where the
 * platform's build folder carries none), and `broken`, the sentences for a link in a placed tool that breaks the rule of scripts/tool-links.mjs. A link in a tool that passes it is no problem: the
 * build folder carries exactly those, and `copyTools` made them. The check reads the BUILD folder, not what `copyTools` meant to make, so a link made or changed by anything after the copy is judged too.
 */
export function findForbiddenLinks(out, { platform, key, tools }) {
  const toolsFolder = path.join(out, 'tools', key);
  const stray = [];
  const broken = [];
  for (const found of findLinks(out)) {
    const owner = PLATFORMS_WITH_TOOL_LINKS.has(platform) ? toolHolding(toolsFolder, found, tools) : undefined;
    if (owner === undefined) {
      stray.push(found);
      continue;
    }
    const problem = toolLinkProblem(path.join(toolsFolder, owner), found);
    if (problem !== undefined) broken.push(problem);
  }
  return { stray: stray.toSorted(byCodePoint), broken: broken.toSorted(byCodePoint) };
}

/** The command that fetches only Node (`tools:fetch` also fetches it with the other tools). */
export const NODE_FETCH_COMMAND = `corepack pnpm tools:fetch --only=${NODE_NAME}`;

/** The lstat of `file`, or undefined when there is nothing there. */
function lstatOrUndefined(file) {
  try {
    return lstatSync(file);
  } catch {
    return undefined;
  }
}

/**
 * What is wrong with a fetched file of Node in `folder`: it is missing, a link or not a file, or (the `program`, where the platform has execute bits) not executable; undefined when it is a plain
 * file as it should be. The program is `bin/node` on Linux and `node.exe` on Windows (`nodeProgramOf`).
 */
function nodeFileProblem(folder, file, { program, platform }) {
  const target = path.join(folder, ...file.to.split('/'));
  const stats = lstatOrUndefined(target);
  if (stats === undefined) return `${folder} lacks ${file.to}; delete that folder, then fetch`;
  if (stats.isSymbolicLink()) return `${target} is a link: a build folder holds copies only`;
  if (!stats.isFile()) return `${target} is not a file`;
  return file.to === program && platform !== 'win32' && (stats.mode & 0o111) === 0 ? `${target} is not executable: the fetched program lost its execute bit; delete that folder, then fetch` : undefined;
}

/** What is wrong with the fetched Node in `folder` as a sentence (it is not the one `node` pins, or not complete, or holds a link, or its program cannot be run), or undefined. */
function nodeFolderProblem(folder, node, { key, platform }) {
  if (lstatOrUndefined(folder) === undefined) return `Node ${node.version} is not fetched (there is no ${folder})`;
  let marker;
  try {
    marker = JSON.parse(readFileSync(path.join(folder, MARKER), 'utf8'));
  } catch {
    return `Node ${node.version} is not fetched: ${folder} is not complete (no ${MARKER}); delete that folder, then fetch`;
  }
  const holds = `${marker?.tool === NODE_NAME ? 'Node' : String(marker?.tool ?? '?')} ${String(marker?.version ?? '?')}`;
  if (marker?.tool !== NODE_NAME || marker.version !== node.version) return `${folder} holds ${holds}, not ${node.version}; delete that folder, then fetch`;
  if (marker.sha256 !== node.sha256) return `${folder} holds another archive than the manifest pins for Node ${node.version}; delete that folder, then fetch`;
  const check = { program: nodeProgramOf(key), platform };
  return node.files.map((file) => nodeFileProblem(folder, file, check)).find((problem) => problem !== undefined);
}

/**
 * `argument` as one word of a command line that PowerShell and Git Bash both read as that one argument, or undefined when no single form does. Itself when it holds
 * only letters, digits and `/ : . _ = -` (nothing either shell splits, expands or unescapes); else in SINGLE quotes, which neither shell expands inside (a space, `$`,
 * a backtick, `!`, a backslash all stay as they are); else, when it holds a single quote itself (which neither shell can escape the same way inside single
 * quotes), in double quotes if it holds none of the characters that double quotes still expand or unescape (`"`, `$`, a backtick, `!`, a backslash); else undefined.
 * On Windows (`platform`) the command runs through the `.cmd` shims of corepack and pnpm, which cmd.exe reads before any quote of PowerShell or Git Bash is undone: `%` is expanded there
 * and `& ^ | < >` split or redirect the line whatever the quotes, so an argument that holds one has no form at all (undefined), and the caller says to write it yourself.
 * The caller writes paths with forward slashes, which Node and `tools:fetch` take on Windows, so no backslash reaches Git Bash. Used for the hints that tell a user what to paste.
 */
export function pasteable(argument, platform = process.platform) {
  if (platform === 'win32' && /[&%^|<>]/.test(argument)) return undefined;
  if (/^[\w/:.=-]+$/.test(argument)) return argument;
  if (!argument.includes("'")) return `'${argument}'`;
  return /["$`!\\]/.test(argument) ? undefined : `"${argument}"`;
}

/**
 * The fetched Node a build can copy, found where the other fetched tools are found (`fetchedToolsDir`: `AIM_BUNDLED_TOOLS_DIR`, else the checkout's
 * `vendor/tools/<platform>-<arch>`) and checked against the manifest's pin: `{ ok: true, key, node, folder }`, or `{ ok: false, key, node?, reason, command? }` where
 * `command` is the command that fetches it (with `--to=` when `AIM_BUNDLED_TOOLS_DIR` names the folder to look in). Nothing is started or changed.
 */
export function findFetchedNode({ root, platform, arch, manifest, env }) {
  const key = platformKey(platform, arch);
  const node = nodeOf(manifest, key);
  if (node === undefined) return { ok: false, key, reason: `the manifest pins no Node for ${key}` };
  const base = fetchedToolsDir(root, key, env);
  if (base === undefined) return { ok: false, key, node, reason: 'AIM_BUNDLED_TOOLS_DIR is set to nothing (no fetched tools here), so no fetched Node is looked for: unset it, or name the folder that holds Node' };
  const folder = path.join(base, NODE_NAME);
  const problem = nodeFolderProblem(folder, node, { key, platform });
  if (problem === undefined) return { ok: true, key, node, folder };
  if (!env.AIM_BUNDLED_TOOLS_DIR) return { ok: false, key, node, reason: problem, command: NODE_FETCH_COMMAND };
  // Forward slashes (Node and tools:fetch take them on Windows) so that Git Bash has no backslash to eat, and a quoting that both shells read the same.
  const to = pasteable('--to=' + (platform === 'win32' ? base.replaceAll('\\', '/') : base), platform);
  if (to !== undefined) return { ok: false, key, node, reason: problem, command: `${NODE_FETCH_COMMAND} ${to}` };
  const why = base.includes("'")
    ? `the folder ${base} holds a single quote together with a character the two shells read differently, so no one form of it pastes into both PowerShell and Git Bash: write --to= with that folder for your shell`
    : `the folder ${base} holds a character (one of & % ^ | < >) that the Windows command shims split or expand whatever the quotes, so no form of it pastes into PowerShell or Git Bash: write --to= with that folder for your shell`;
  return { ok: false, key, node, reason: `${problem} (${why})`, command: `${NODE_FETCH_COMMAND} --to=<folder>` };
}

/** Where a build looked for the tools and what to do about it, as the end of the sentence of `findFetchedTools`. */
function missingWhere({ platform, key, base, env }) {
  if (env.AIM_BUNDLED_TOOLS_DIR === undefined) {
    return `this checkout's own ${path.join('vendor', 'tools', key)} (${base}); set AIM_BUNDLED_TOOLS_DIR to the folder that holds them (the ${key} folder of a checkout that fetched them), or fetch them here`;
  }
  const to = pasteable('--to=' + (platform === 'win32' ? base.replaceAll('\\', '/') : base), platform) ?? '--to=<folder>';
  return `${base}, which AIM_BUNDLED_TOOLS_DIR names (the checkout's own vendor/tools is not looked in); fetch them there with corepack pnpm tools:fetch ${to}`;
}

/**
 * Whether every tool the manifest ships for this platform is fetched and complete (it carries the marker) where `fetchedToolsDir` looks: `{ ok: true, key, base }`, or
 * `{ ok: false, key, base, missing, reason }` with the names missing and a sentence that says which folder was looked in. Nothing is started or changed. The desktop app
 * ships every tool (no tool is silently absent on a target), so it asks for all of them before it builds anything.
 */
export function findFetchedTools({ root, platform, arch, manifest, env }) {
  const key = platformKey(platform, arch);
  const shipped = Object.entries(toolsOf(manifest, key)).filter(([, tool]) => tool.ships === true);
  const base = fetchedToolsDir(root, key, env);
  if (shipped.length === 0) return { ok: true, key, base };
  if (base === undefined) return { ok: false, key, base, missing: shipped.map(([name]) => name), reason: 'AIM_BUNDLED_TOOLS_DIR is set to nothing (no fetched tools here): unset it, or name the folder that holds the tools' };
  const missing = shipped.filter(([name]) => !existsSync(path.join(base, name, MARKER))).map(([name]) => name);
  if (missing.length === 0) return { ok: true, key, base };
  const where = missingWhere({ platform, key, base, env });
  return { ok: false, key, base, missing, reason: `the tools this build ships are not all fetched: ${missing.join(', ')} not found in ${where}` };
}

/** The fetched tools the desktop build ships, or the failure of `findFetchedTools` as an error. */
function requireFetchedTools(options) {
  const found = findFetchedTools(options);
  if (!found.ok) throw new Error(found.reason);
  return found;
}

/** The fetched Node of `--with-node`, or the failure that says what is missing and the command that fetches it. */
function requireFetchedNode(options) {
  const found = findFetchedNode(options);
  if (found.ok) return found;
  const fetchWith = found.command === undefined ? '' : '; fetch it with: ' + found.command;
  throw new Error(`--with-node: ${found.reason}${fetchWith}`);
}

/**
 * Copies what running AIM needs of the fetched Node into `<out>/node/`: the files the manifest keeps (the program and Node's LICENSE), copied and not linked
 * (the program is about 90 MB: a copy takes a tenth of a second, and a running AIM then never holds the fetched file open). npm, corepack and the rest of
 * Node's archive are not in the fetched folder (the manifest does not keep them) and are not here: AIM runs `node start.mjs` and starts nothing else of Node's.
 */
export function copyNode({ out, found, copy = copyFileSync, log = () => undefined }) {
  let bytes = 0;
  for (const file of found.node.files) {
    const target = path.join(out, NODE_NAME, ...file.to.split('/'));
    mkdirSync(path.dirname(target), { recursive: true });
    copy(path.join(found.folder, ...file.to.split('/')), target);
    bytes += statSync(target).size;
  }
  log(`build-app: node: ${found.node.version} (${found.node.files.length} files, ${bytes} bytes) -> ${path.join(out, NODE_NAME)}`);
}

/** The web output assembled into `webOut`: the standalone server, its static files and its public folder. */
function assembleWeb(root, webOut, log) {
  const web = path.join(root, 'apps', 'web');
  const standalone = path.join(web, '.next', 'standalone');
  if (!existsSync(path.join(standalone, 'apps', 'web', 'server.js'))) throw new Error(`the web build left no ${path.join(standalone, 'apps', 'web', 'server.js')}`);
  log('build-app: copying the web server');
  copyWebServer(standalone, webOut, log);
  cpSync(path.join(web, '.next', 'static'), path.join(webOut, 'apps', 'web', '.next', 'static'), { recursive: true, dereference: true });
  cpSync(path.join(web, 'public'), path.join(webOut, 'apps', 'web', 'public'), { recursive: true, dereference: true });
  removeBinFolders(webOut);
}

/**
 * Builds the folder `out` from the repo at `root`. `platform` decides about the helper (win32 compiles it into `helper/`) and, with `arch`, which
 * fetched tools are placed (`manifest`, `toolsIo`: `{ link, copy }` for the tests); `run(argv,
 * { cwd, env })` resolves with an exit code, `buildHelper({ platform, out })` compiles the helper. `withNode` adds `node/` (the fetched Node, found through
 * `env`'s AIM_BUNDLED_TOOLS_DIR as the tools are) and fails BEFORE anything is built when it is not fetched; without it the folder has no `node/`.
 * `toolsFromFetchedDir` (the desktop build) takes the tools from where `fetchedToolsDir` finds what `tools:fetch` fetched, as `withNode` finds Node (`AIM_BUNDLED_TOOLS_DIR`, else the checkout's `vendor/tools`), and checks that every shipped tool is there before it builds anything; without it the tools come from the checkout's own `vendor/tools` only, as before.
 * On win32 the programs of the tools it placed are read in the build folder by the guard of scripts/pe-needs.mjs after the copy, and the build fails when one needs a DLL it does not carry (`programNeeds`: the tests' seam for the guard's reader).
 * On win32 the native modules (`.node` files) of the worker and the web are read too and completed, so that the folder loads on a PC that has nothing but Windows
 * (scripts/native-modules.mjs): the desktop build (`toolsFromFetchedDir`) refuses a folder whose modules cannot be completed, a developer's build says so and goes on.
 * Returns `{ out, version }`.
 */
export async function buildApp({
  root = ROOT,
  out = DEFAULT_OUT,
  platform = process.platform,
  arch = process.arch,
  manifest = loadManifest(),
  toolsIo = {},
  run = realRun,
  buildHelper = buildWinHelper,
  readLock = (file) => readFileSync(file, 'utf8'),
  log = (line) => process.stdout.write(`${line}\n`),
  withNode = false,
  toolsFromFetchedDir = false,
  env = process.env,
  programNeeds,
  // Whether the file system here keeps POSIX modes (the build of a Linux folder on Windows is a test's): the write bits are cleared and judged only then, and only for a Linux folder.
  modes = process.platform !== 'win32',
  clearWritable = clearGroupOtherWrite,
  findWritable = findGroupOtherWritable,
} = {}) {
  const version = versionOf(root);
  assertSafeOut(root, out);
  const fetchedNode = withNode ? requireFetchedNode({ root, platform, arch, manifest, env }) : undefined;
  // The desktop build ships every tool, taken from where Node is taken from; a build that cannot find them stops here, before the web build and the worker's deploy.
  if (toolsFromFetchedDir) requireFetchedTools({ root, platform, arch, manifest, env });
  const workerOut = path.join(out, 'worker');
  const deployTarget = path.relative(root, workerOut);
  if (platform === 'win32' && /[\s&|<>^"%!]/.test(deployTarget)) {
    throw new Error(`the build folder ${out} must have no space or shell character in its path relative to the repo (pnpm runs through cmd.exe here)`);
  }
  const commands = buildCommands({ version, deployTarget });
  const [web, worker, deploy] = commands;

  const buildStep = async (step) => {
    log(`build-app: ${step.argv.slice(1).join(' ')}`);
    await runStep(run, step, root);
  };
  // The web build first, then the worker's: one at a time, in this order.
  await buildStep(web);
  await buildStep(worker);
  rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  mkdirSync(out, { recursive: true });
  // The marker of a build folder goes in first, so a build that fails half way leaves a folder the next build may clear.
  writeFileSync(path.join(out, 'VERSION'), `${version}\n`);
  cpSync(path.join(root, 'scripts', 'start.mjs'), path.join(out, 'start.mjs'));
  cpSync(path.join(root, 'scripts', 'web-entry.mjs'), path.join(out, 'web-entry.mjs'));
  cpSync(path.join(root, 'scripts', 'lan-door.mjs'), path.join(out, 'lan-door.mjs'));
  log(`build-app: ${deploy.argv.slice(1).join(' ')}`);
  await runStep(run, deploy, root);
  pruneSqliteBuild(workerOut);
  removeBinFolders(workerOut);
  checkLockedVersions(workerOut, readLock(path.join(root, 'pnpm-lock.yaml')));
  await assertBundledCli(workerOut);
  assertBundledHeif(workerOut);

  assembleWeb(root, path.join(out, 'web'), log);
  await buildHelper({ platform, out: path.join(out, 'helper', 'aim-helper.exe') });
  const copied = copyTools({ root, out, platform, arch, manifest, log, ...(toolsFromFetchedDir ? { env, fromFetched: true } : {}), ...toolsIo });
  if (fetchedNode !== undefined) copyNode({ out, found: fetchedNode, log });
  await completeNativeModules({ out, root, platform, arch, manifest, env, programNeeds, log, strict: toolsFromFetchedDir });
  await assertPlacedProgramsStart({ out, platform, arch, manifest, placed: copied.placed.map((p) => p.name), withNode: fetchedNode !== undefined, programNeeds, log });

  // The last step: nothing in a Linux build folder is writable by its group or by others, whatever wrote it (the final check below refuses what is left).
  const judgeModes = platform === 'linux' && modes;
  if (judgeModes) log(`build-app: the group and others may no longer write ${clearWritable(out)} entries of ${out}`);
  const { stray, broken } = findForbiddenLinks(out, { platform, key: copied.key, tools: copied.placed.map((p) => p.name) });
  if (stray.length > 0) throw new Error(`the build folder holds ${stray.length} link(s), for example ${stray[0]}: it must hold copies only`);
  if (broken.length > 0) throw new Error(broken[0]);
  const writable = judgeModes ? findWritable(out) : [];
  if (writable.length > 0) {
    const entries = writable.length === 1 ? '1 entry' : `${writable.length} entries`;
    throw new Error(`the build folder holds ${entries} that its group or others may write, for example ${path.relative(out, writable[0].path) || '.'} (mode ${writable[0].mode.toString(8)}): a Linux build folder holds none`);
  }
  log(`build-app: ${out} is ready (version ${version})`);
  return { out, version };
}

/**
 * The native modules of the build folder meet their imports on a PC that has nothing but Windows (the web's password module did not load there): the
 * reading and the placing are scripts/native-modules.mjs's, the lines say what was placed and what could not be. Windows only (a PE image is what it reads). With
 * `strict` (the desktop build, whose folder is packed and installed) a module that cannot be completed ends the build; without it, a PC that has no runtime files to give
 * (no fetched tools, or a Hugin folder that keeps none: a developer's checkout) is said in one sentence per module and the build goes on. What nothing carries fails either way.
 */
async function completeNativeModules({ out, root, platform, arch, manifest, env, programNeeds, log, strict }) {
  if (platform !== 'win32') return;
  const done = await nativeModules({ appDir: out, root, manifest, key: platformKey(platform, arch), env, programNeeds });
  for (const line of [...done.lines, ...done.notes.map((note) => 'note: ' + note)]) log(`build-app: ${line}`);
  const refusing = strict ? [...done.problems, ...done.cannot] : done.problems;
  if (refusing.length > 0) {
    throw new Error([`build-app: the build folder ${out} holds native modules that would not load on a PC that has nothing but Windows:`, ...refusing.map((s) => '  - ' + s), 'Nothing is packaged from this build folder.'].join('\n'));
  }
  for (const sentence of done.cannot) log(`build-app: ${sentence}`);
  if (done.cannot.length > 0) log(`build-app: ${modulesWord(done.modules)} read; ${done.cannot.length} cannot meet their imports on a PC that has nothing but Windows (above): this folder is for a PC that has Microsoft's Visual C++ runtime`);
  else log(`build-app: the ${modulesWord(done.modules)} of the worker and the web meet their imports`);
}

/**
 * A build never places a Windows program that starts only on a PC that happens to have its DLLs (Hugin on a fresh Windows 11): the guard of
 * scripts/pe-needs.mjs, the same function `tools:fetch` and the real-tool gate use, reads the programs of the tools the build PLACED, in the build folder (what a person
 * installs is what is checked, not the folder it was copied from). A refusal fails the build with the guard's own lines and the one command that fixes each tool.
 * AIM's own Node is a program the build places too (`<out>/node`, not under tools): its program is read the same way when the build carries it.
 * Windows only (a PE image is what it reads); nothing to say when nothing was placed. A refusal leaves the build folder on disk, as every earlier failure of
 * `buildApp` does: nothing packages it (`build:desktop` reaches the packager only when the build succeeded).
 */
async function assertPlacedProgramsStart({ out, platform, arch, manifest, placed, withNode, programNeeds = realProgramNeeds, log }) {
  if (platform !== 'win32') return;
  const key = platformKey(platform, arch);
  const none = { lines: [], failedTools: [], checked: 0 };
  const { lines, failedTools, checked } = placed.length === 0 ? none : await checkToolsFolder(path.join(out, 'tools', key), manifest, key, programNeeds, { only: placed });
  const nodeEntry = withNode ? nodeOf(manifest, key) : undefined;
  const nodeFailing = nodeEntry === undefined ? [] : (await toolNeeds(path.join(out, NODE_NAME), nodeEntry, programNeeds)).failing;
  const total = checked + (nodeEntry === undefined ? 0 : 1);
  if (failedTools.length === 0 && nodeFailing.length === 0) {
    if (total > 0) log(`build-app: the programs of the tools it placed meet their imports (${total} tools checked in the build folder)`);
    return;
  }
  const head = `build-app: the build folder ${out} would carry a program that starts only on a PC that happens to have DLLs it does not carry:`;
  const nodeLines = nodeFailing.map((f) => 'NEEDS         ' + describeNeeds(f.result, `${NODE_NAME}/${f.name}`));
  const fixes = [...failedTools.map((f) => fixOf(f.name, f.tool)), ...(nodeFailing.length > 0 ? [fixOf(NODE_NAME, nodeEntry)] : [])];
  throw new Error([head, ...lines.filter((l) => l.startsWith('NEEDS')), ...nodeLines, ...fixes, 'Nothing is packaged from this build folder.'].join('\n'));
}

/** One command of the build; a non-zero exit stops the build with its command line. */
async function runStep(run, { argv, env }, cwd) {
  const code = await run(argv, { cwd, env });
  if (code !== 0) throw new Error(`${argv.join(' ')} exited with ${code}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const outArg = process.argv.slice(2).find((arg) => arg.startsWith('--out='));
  const withNode = process.argv.slice(2).includes('--with-node');
  try {
    await buildApp({ ...(outArg ? { out: path.resolve(outArg.slice('--out='.length)) } : {}), withNode });
  } catch (e) {
    process.stderr.write(`build-app: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
