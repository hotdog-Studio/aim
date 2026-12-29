// third-party.mjs — THIRD-PARTY-NOTICES.md, generated from the lockfile: what the image ships, the programs `tools:fetch` downloads and,
// from the manifest and apps/desktop/package.json, what the Windows desktop app carries besides them: Electron, Node and the shipped programs.
//
//   node scripts/third-party.mjs            # rewrite THIRD-PARTY-NOTICES.md from pnpm-lock.yaml and scripts/third-party-licenses.json
//   node scripts/third-party.mjs --check    # exit 1 when the file on disk is not what they give
//   node scripts/third-party.mjs --refresh  # add the licence of every shipped package the map lacks (installed package.json, else the npm
//                                           # registry), drop the ones no longer shipped, rebuild the list of the packages the desktop shell's
//                                           # bundle holds (a real build of the shell in a temporary folder, read from the bundler's metafile, with
//                                           # each package's licence text from the installed package), then rewrite the file
//
// The set is every package reachable from the workspaces' `dependencies` and `optionalDependencies` in `pnpm-lock.yaml` (not the dev
// dependencies), minus the builds a target of the image cannot load. The image is `node:24-bookworm-slim` for linux/amd64 and
// linux/arm64 (glibc), so the Linux x64 and arm64 builds of sharp, libvips, argon2 and Next's compiler ARE listed, with their licences,
// and the win32, darwin, musl and 32-bit builds are not. The Immich CLI is a dependency of the worker and the `Dockerfile` also installs it with `npm install -g` at `ARG IMMICH_CLI_VERSION`, the same release: that pin is added too, and a package named twice is listed once. The lockfile is the same on every machine, so the file is too, with no installed
// tree needed. A licence cannot be read from the lockfile, nor from a package that this machine did not install, so
// `scripts/third-party-licenses.json` caches each shipped package's declared licence and home page; `scripts/third-party.test.mjs` fails
// when a shipped package is missing from it, so a dependency change that does not run `--refresh` fails `corepack pnpm test:scripts`.
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { licenceTextPaths } from './tools-manifest.mjs';

const { fetch } = globalThis;

export const NOTICES = 'THIRD-PARTY-NOTICES.md';
export const LICENSE_MAP = 'scripts/third-party-licenses.json';
export const LOCKFILE = 'pnpm-lock.yaml';
export const DOCKERFILE = 'Dockerfile';
/** The packages the desktop shell's bundle holds, with each one's licence, home page and licence text: written by `--refresh` from the installed packages, read by `generate`. */
export const BUNDLED_MAP = 'scripts/third-party-bundled.json';

/** The platforms the image runs on: Debian bookworm (glibc) on amd64 and arm64 (`Dockerfile`). */
export const IMAGE_TARGETS = [
  { os: 'linux', cpu: 'x64', libc: 'glibc' },
  { os: 'linux', cpu: 'arm64', libc: 'glibc' },
];

/** A licence that asks more of a distributor than the permissive ones: any (A/L)GPL spelling, the long names included. */
const COPYLEFT = /\b[AL]?GPL\b|General Public License/i;

const byText = (a, b) => (a < b ? -1 : Number(a > b));

// ── The lockfile ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The lockfile as nested objects: the subset of YAML pnpm writes (two-space indents, `key: value`, inline `{}` / `[a, b]` kept as text).
 * A key with no value holds the lines indented under it.
 */
export function parseLockfile(text) {
  const root = {};
  const stack = [{ indent: -1, node: root }];
  for (const raw of text.replaceAll('\r\n', '\n').split('\n')) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const body = raw.trim();
    const split = body.endsWith(':') ? body.length - 1 : body.indexOf(': ');
    const key = unquote(body.slice(0, split));
    const value = body.endsWith(':') ? undefined : body.slice(split + 2).trim();
    while (stack.at(-1).indent >= indent) stack.pop();
    const parent = stack.at(-1).node;
    if (value === undefined) {
      const child = {};
      parent[key] = child;
      stack.push({ indent, node: child });
    } else {
      parent[key] = unquote(value);
    }
  }
  return root;
}

const unquote = (s) => (s.length >= 2 && s.startsWith("'") && s.endsWith("'") ? s.slice(1, -1) : s);

/** `name@version` of a lockfile key or reference, the peer-dependency suffix `(…)` cut off. */
export function baseId(id) {
  const cut = id.indexOf('(');
  return cut < 0 ? id : id.slice(0, cut);
}

/** `[name, version]` from `name@version`; the name may start with `@`. */
function splitId(id) {
  const at = id.lastIndexOf('@');
  return [id.slice(0, at), id.slice(at + 1)];
}

/** A flow list `[a, b]` as an array; undefined for no such field. */
function listOf(text) {
  if (typeof text !== 'string') return undefined;
  return text.replace(/^\[|\]$/g, '').split(',').map((s) => unquote(s.trim())).filter(Boolean);
}

/** Whether a `[linux]` / `[!win32]` list lets `value` through (a list of only `!x` entries lets every other value in; an absent list lets all). */
function allows(list, value) {
  if (list === undefined) return true;
  if (list.includes(`!${value}`)) return false;
  const positive = list.filter((entry) => !entry.startsWith('!'));
  return positive.length === 0 || positive.includes(value);
}

/** Whether a package whose lockfile entry has these `os`, `cpu` and `libc` lists loads on at least one target of the image. */
export function shipsOn(entry, targets = IMAGE_TARGETS) {
  const os = listOf(entry?.os);
  const cpu = listOf(entry?.cpu);
  const libc = listOf(entry?.libc);
  return targets.some((t) => allows(os, t.os) && allows(cpu, t.cpu) && allows(libc, t.libc));
}

/**
 * The production packages the image ships, as sorted `name@version` ids: reachable from the importers' `dependencies` and
 * `optionalDependencies` through the snapshots' `dependencies` and `optionalDependencies`, never through a package that no target loads.
 */
export function shippedIds(lock, targets = IMAGE_TARGETS) {
  const snapshots = lock.snapshots ?? {};
  const packages = lock.packages ?? {};
  const seen = new Set();
  const queue = [];
  const visit = (name, version) => {
    if (version.startsWith('link:')) return;
    const id = `${name}@${version}`;
    if (seen.has(id) || !shipsOn(packages[baseId(id)], targets)) return;
    seen.add(id);
    queue.push(id);
  };
  for (const importer of Object.values(lock.importers ?? {})) {
    for (const group of ['dependencies', 'optionalDependencies']) {
      for (const [name, ref] of Object.entries(importer[group] ?? {})) visit(name, ref.version);
    }
  }
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    const snapshot = snapshots[id] ?? {};
    for (const group of ['dependencies', 'optionalDependencies']) {
      for (const [name, version] of Object.entries(snapshot[group] ?? {})) visit(name, version);
    }
  }
  return [...new Set([...seen].map((id) => baseId(id)))].toSorted(byText);
}

// ── Licences ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The licence text a `package.json` declares: its `license` string, an old `{ type }` object, or a `licenses` list; "UNKNOWN" for none. */
export function licenseOf(pkg) {
  const l = pkg.license ?? pkg.licenses;
  if (typeof l === 'string') return l;
  if (Array.isArray(l)) return l.map((x) => (typeof x === 'string' ? x : x.type)).join(' OR ');
  return typeof l?.type === 'string' ? l.type : 'UNKNOWN';
}

/** The home page a package.json names: `homepage`, else its repository's address as a plain https link; empty for neither. */
export function homepageOf(pkg) {
  if (typeof pkg.homepage === 'string') return pkg.homepage;
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (typeof repo !== 'string') return '';
  return repo.replace(/^git\+/, '').replace(/^git:\/\//, 'https://').replace(/\.git$/, '');
}

/** `{ license, homepage }` of a package.json. */
export const infoOf = (pkg) => ({ license: licenseOf(pkg), homepage: homepageOf(pkg) });

/** The folder of `name@version` as pnpm installed it under `root`, or undefined when this machine did not install it. */
export function installedPackageDir(root, name, version) {
  const store = path.join(root, 'node_modules', '.pnpm');
  if (!existsSync(store)) return undefined;
  const prefix = `${name.replace('/', '+')}@${version}`;
  const dir = readdirSync(store).find((entry) => entry === prefix || entry.startsWith(`${prefix}_`));
  return dir === undefined ? undefined : path.join(store, dir, 'node_modules', name);
}

/** The `package.json` of `name@version` as pnpm installed it under `root`, or undefined when this machine did not install it. */
export function installedPackage(root, name, version) {
  const dir = installedPackageDir(root, name, version);
  if (dir === undefined) return undefined;
  try {
    return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return undefined;
  }
}

/** The registry's record of one version. */
async function registryPackage(name, version) {
  const res = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}/${version}`);
  if (!res.ok) throw new Error(`${name}@${version}: the npm registry answered ${res.status}`);
  return res.json();
}

export const readMap = (root) => JSON.parse(readFileSync(path.join(root, LICENSE_MAP), 'utf8'));

/** The map as the file holds it: sorted keys, two-space indent, one trailing newline. */
const mapText = (map) => `${JSON.stringify(Object.fromEntries(Object.entries(map).toSorted(([a], [b]) => byText(a, b))), null, 2)}\n`;

/** Adds the packages of `ids` that `map` lacks (from the installed tree, else the registry), and drops the rest. Returns the new map. */
export async function refreshMap(root, ids, map, fetchInfo = registryPackage) {
  const next = {};
  for (const id of ids) {
    if (map[id] !== undefined) {
      next[id] = map[id];
      continue;
    }
    const [name, version] = splitId(id);
    next[id] = infoOf(installedPackage(root, name, version) ?? (await fetchInfo(name, version))); // NOSONAR S9382: one request at a time, politely
  }
  return next;
}

// ── The file ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The rows of the notices for `ids`, from the licence map; a package the map lacks has no row (the test names it). */
export function rowsOf(ids, map) {
  const rows = ids.flatMap((id) => {
    const info = map[id];
    if (info === undefined) return [];
    const [name, version] = splitId(id);
    return [{ name, version, license: info.license, homepage: info.homepage }];
  });
  return rows.toSorted((a, b) => byText(a.name, b.name) || byText(a.version, b.version));
}

/** The shipped ids with no entry in the map. */
export const missingFrom = (ids, map) => ids.filter((id) => map[id] === undefined);

const cell = (text) => text.replaceAll('|', String.raw`\|`).replaceAll('\n', ' ');

const row = (r) => `| ${cell(r.name)} | ${cell(r.version)} | ${cell(r.license)} | ${cell(r.homepage)} |`;

const TABLE_HEAD = ['| Package | Version | Licence | Home page |', '| --- | --- | --- | --- |'];

/** The platform key whose fetched programs the notices list: the one the Windows build is made for. */
export const FETCHED_KEY = 'win32-x64';
export const TOOLS_MANIFEST = 'scripts/tools-manifest.json';

/** `hugin` as `Hugin`: how the notices name a tool in a sentence. */
const labelOf = (name) => name.charAt(0).toUpperCase() + name.slice(1);

/** The tools of `platform` whose installer carries runtime files (`runtime` in the manifest, the installer form): `[name, tool]` pairs. */
const withRuntime = (tools) => tools.filter(([, tool]) => tool.runtime !== undefined && tool.runtime.fromTool === undefined);

/** The tools that borrow a runtime file from `lender` (`runtime.fromTool`): `[name, tool]` pairs. */
const borrowing = (tools, lender) => tools.filter(([, tool]) => tool.runtime?.fromTool === lender);

/** "One of them, vcruntime140.dll" or "Some of them, a.dll, b.dll": how a borrowed file list opens its sentence. */
const alsoOf = (files) => `${files.length === 1 ? 'One' : 'Some'} of them, ${files.join(', ')}`;

/** Where the runtime files are in the app: the carrying tool's folder, then each borrowing tool's. */
const placesOf = (name, tool, shipped) =>
  [
    tool.runtime.files.join(', ') + ' in ' + labelOf(name) + "'s " + tool.runtime.into,
    ...borrowing(shipped, name).map(([other, b]) => b.runtime.files.join(', ') + ' in ' + labelOf(other) + "'s folder"),
    "any of them beside a native module of the worker or the web that imports it, today the web's password module",
  ].join('; ');

/** Who built a program's binary, a third party being said so. */
const builtOf = ({ builtBy }) => (builtBy.thirdParty ? `${builtBy.name} (a third party)` : builtBy.name);

/** The columns of the fetched-programs table. */
const FETCHED_COLUMNS = ['Program', 'Version', 'Licence', 'Binary built by', 'Source code', 'In a build folder'];

/** The cells of a tool's row in the fetched-programs table, in the order of FETCHED_COLUMNS. */
const fetchedCells = (name, tool) => [`${name} (${tool.provides.join(', ')})`, tool.version, tool.licence, builtOf(tool), tool.sourceUrl, tool.ships ? 'yes' : 'no (tests only)'];

const fetchedRow = (name, tool) => `| ${fetchedCells(name, tool).join(' | ')} |`;

/**
 * The notices section for the programs `corepack pnpm tools:fetch` downloads for `key`, as lines, from the manifest: name, version, licence, who
 * built the binary (a third party is said so), where the source is, and whether a build folder carries it. Facts only, no legal conclusion.
 */
export function fetchedToolsSection(manifest, key = FETCHED_KEY) {
  const tools = Object.entries(manifest.platforms?.[key]?.tools ?? {});
  const rows = tools.map(([name, tool]) => fetchedRow(name, tool));
  return [
    '## Programs that `corepack pnpm tools:fetch` downloads (Windows x64)',
    '',
    'These are not part of the production image and not of the lockfile. `corepack pnpm tools:fetch` downloads them from the sources in `scripts/tools-manifest.json`,',
    'checks each against the SHA-256 recorded there and puts it in `vendor/tools/` (git ignores that folder); `corepack pnpm build:app` copies the ones marked "yes"',
    'into a build folder. AIM runs each as a separate program (it starts it with arguments and reads what it prints; it is not linked into AIM or part of its code). Each keeps',
    'its own licence; the version and the licence are what the publisher states, read on the date in the manifest, which also holds the pages they were read from.',
    '',
    '| Program | Version | Licence | Binary built by | Source code | In a build folder |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    'The ffmpeg build is gyan.dev\'s, not the FFmpeg project\'s (which publishes source only); it and Hugin\'s are GPL builds. Hugin\'s only Windows file is an installer (MSI), run by Windows\' own',
    'installer (`msiexec /a`, its copy-the-files mode, into a folder inside the checkout): an installer can run steps of its own with the user\'s rights, the same trust as installing Hugin, and',
    'what the mode writes outside that folder is not known. What releasing a build folder that carries these programs obliges',
    'is for the packaging release to settle with the licences of each; this file states the facts and nothing about that.',
    '',
    ...withRuntime(tools).flatMap(([name, tool]) => [
      `The files ${tool.runtime.files.join(', ')} in ${labelOf(name)}'s \`${tool.runtime.into}\` folder are Microsoft's, not ${tool.builtBy.name}'s: ${tool.runtime.name}.`,
      `${labelOf(name)}'s own installer carries them (${tool.builtBy.name} merges Microsoft's merge modules into its MSI; it was unpacked on 2026-11-26, on the Jenkins agent only, and the fetch found all four in a folder System64 of the unpacked image);`,
      `\`corepack pnpm tools:fetch\` keeps them from that installer and puts them beside ${labelOf(name)}'s programs, so that the programs start on a PC that has no Microsoft Visual C++ runtime of its own, and refuses the`,
      'installer when they are not in it.',
      ...borrowing(tools, name).map(([other, borrower]) => `${alsoOf(borrower.runtime.files)}, is also placed beside ${labelOf(other)}'s program (the same file, copied from ${labelOf(name)}'s folder at the end of \`corepack pnpm tools:fetch\`, because ${borrower.provides[0]}.exe imports it).`),
      `\`corepack pnpm build:app\` also copies any of them that a native module (a .node file) of the worker or the web imports beside that module (the same files, copied from ${labelOf(name)}'s folder; read on 2026-11-26, the web's password module, the binding of @node-rs/argon2, imports two of them).`,
      `Nothing else is downloaded for them. Their licence is Microsoft's: ${tool.runtime.licenceUrl}`,
      '',
    ]),
  ];
}

/**
 * The version of the `exiftool-vendored.exe` package (the Windows build of ExifTool the worker uses) in a lockfile's text, or undefined when the lockfile has none. The installer's components
 * page names the same version (it reads the package in the server folder), so the desktop table and the page agree.
 */
export const exiftoolVersionOf = (lockfileText) => /^ {2}exiftool-vendored\.exe@(\S+):$/m.exec(lockfileText)?.[1];

/**
 * The desktop table's row for ExifTool: Phil Harvey's ExifTool is under the same terms as Perl, Oliver Betz packages it for Windows (CC0) and the npm package is MIT: all three as the package's own
 * `LICENSE` and README say. Its licence text is that file, `resources/aim/worker/node_modules/exiftool-vendored.exe/LICENSE` in the app; the package's README adds that the Windows installation depends on Oliver Betz's portable Perl launcher and Strawberry Perl.
 */
export const exiftoolRow = (version) =>
  `| ExifTool (the \`exiftool-vendored.exe\` package: Phil Harvey's ExifTool as its Windows distribution) | ${version} | the same terms as Perl itself (Perl's Artistic License or the GPL); the package's \`LICENSE\` also holds the npm packaging (MIT) and the Windows packaging of ExifTool (CC0, Oliver Betz) | the package's own \`LICENSE\`: \`resources/aim/worker/node_modules/exiftool-vendored.exe/LICENSE\` | Phil Harvey (ExifTool); the Windows installation depends on Oliver Betz's portable Perl launcher and Strawberry Perl (as the package's README says); Strawberry Perl's licence is the "Strawberry Perl" section of the same \`LICENSE\`, and the package carries \`bin/exiftool_files/LICENSE\` and \`bin/exiftool_files/Licenses_Strawberry_Perl.zip\` (read in the built app folder of the sprint worktree) | https://exiftool.org/ (the package: https://github.com/photostructure/exiftool-vendored.exe) |`;

/** Electron's own licence, as its package.json declares it (scripts/third-party.test.mjs compares it with the installed package's). Chromium and its dependencies carry more, in the file the app keeps. */
export const ELECTRON_LICENCE = 'MIT';

/** The version of Electron the desktop app is built with: the exact pin of apps/desktop/package.json. */
export const electronVersionOf = (desktopPackage) => desktopPackage.devDependencies.electron;

/**
 * Where the licence text of a shipped program lies in the app, from the tools manifest (`licenceTextPaths`, the one list the fetch and the builds check too): each text's place under
 * `resources/aim/tools/<key>/<name>/`, joined with `, `. A set of packages names its packages' copyright files and the common licence texts they point to. A shipped program the manifest gives
 * no text throws: the manifest's checks refuse it, so the table never says a text is missing.
 */
function licenceTextCell(name, tool, key) {
  const folder = `resources/aim/tools/${key}/${name}`;
  const paths = licenceTextPaths(tool);
  if (tool.kind !== 'deb-set') {
    if (paths.length === 0) throw new Error(`${TOOLS_MANIFEST}: ${name} ships with no licence text (licenceFiles)`);
    return paths.map((place) => `\`${folder}/${place}\``).join(', ');
  }
  if (tool.keepCopyright !== true) throw new Error(`${TOOLS_MANIFEST}: ${name} is a set that keeps no copyright files`);
  const common = paths.map((place) => `\`${place}/\``).join(', ');
  return `each package's \`usr/share/doc/<package>/copyright\`, with the common licence texts they point to in ${common}, in \`${folder}/\` (a package whose doc folder is a link has none of its own: the set's note in the manifest names them)`;
}

/**
 * The notices section for the desktop app, as lines: what the Windows app carries besides the packages above. Electron (with Chromium), Node (AIM's own,
 * beside the server) and every program a build folder ships (the manifest's `ships: true`), each with its version, licence, who built the binary, where its licence text lies in
 * the app (the paths the manifest lists, from `licenceTextCell`) and where the source is. Facts only, no legal conclusion; what releasing the app obliges is the releases sprint's.
 */
export function desktopAppSection(manifest, electronVersion, key = FETCHED_KEY, exiftoolVersion = undefined) {
  const platform = manifest.platforms?.[key] ?? {};
  const built = ({ builtBy }) => (builtBy.thirdParty ? `${builtBy.name} (a third party)` : builtBy.name);
  const node = platform.node;
  const shipped = Object.entries(platform.tools ?? {}).filter(([, tool]) => tool.ships);
  const rows = [
    `| Electron, with Chromium | ${electronVersion} | ${ELECTRON_LICENCE}; Chromium and its dependencies carry others | \`LICENSE.electron.txt\` and \`LICENSES.chromium.html\`, beside \`AIM.exe\` | the Electron project | https://github.com/electron/electron/tree/v${electronVersion} |`,
    `| Node.js (AIM's own, the program that runs the server) | ${node.version} | ${node.licence}; its file also holds the licences of the dependencies Node bundles | \`resources/aim/node/LICENSE\` | ${built(node)} | ${node.sourceUrl} |`,
    ...(exiftoolVersion === undefined ? [] : [exiftoolRow(exiftoolVersion)]),
    ...shipped.map(([name, tool]) => `| ${name} (${tool.provides.join(', ')}) | ${tool.version} | ${tool.licence} | ${licenceTextCell(name, tool, key)} | ${built(tool)} | ${tool.sourceUrl} |`),
    ...withRuntime(shipped).map(([name, tool]) => `| ${tool.runtime.name} (${placesOf(name, tool, shipped)}) | the ones in ${labelOf(name)} ${tool.version}'s installer | Microsoft's, at its licence page | not carried in the app (licence page: ${tool.runtime.licenceUrl}) | Microsoft (carried by ${labelOf(name)}'s installer) | not published by this project: see the licence page |`),
  ];
  return [
    '## The desktop app (Windows x64)',
    '',
    "The desktop app (`corepack pnpm build:desktop`) is Electron's program, a small shell of AIM's own (`resources/app.asar`) and AIM's server folder (`resources/aim/`: the packages listed above with their",
    "Windows builds, AIM's own Node, the Windows helper and the programs below). This file is inside the app, as `resources/THIRD-PARTY-NOTICES.md`. The helper (`aim-helper.exe`) is AIM's own code, under AIM's licence.",
    "The installer is made with NSIS (zlib/libpng licence), a build tool whose small installer program is part of the setup file; the packager (electron-builder, MIT) is a build tool and is not in the app.",
    'Each program keeps its own licence; the table says where the text of each lies in the app and where its source is.',
    "The installer's components page (\"Choose what AIM installs\") shows the same facts for each line, in short (the version, what AIM uses the program for, the licence and who built it): the installer generates the page from `scripts/tools-manifest.json`, Electron's pinned version and the ExifTool package when it is built, so the page and this table read the same tools manifest, the same Electron pin and the same ExifTool version.",
    '',
    '| Program | Version | Licence | Licence text in the app | Binary built by | Source code |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
  ];
}

/** The two Linux keys of the manifest: the first one's rows are the tables, and the second one must agree with it in every cell. */
export const LINUX_KEYS = ['linux-x64', 'linux-arm64'];

/** The Linux tools of `key`, as `[name, tool]` pairs; throws when the key has none (an empty table would pass for a fact). */
const linuxTools = (manifest, key) => {
  const tools = Object.entries(manifest.platforms?.[key]?.tools ?? {});
  if (tools.length === 0) throw new Error(`${TOOLS_MANIFEST}: ${key} has no tools`);
  return tools;
};

/** Throws, naming the program and the cell, when `other`'s cells differ from `first`'s in any of `columns`; `label` names the thing compared. */
function sameCells(label, columns, first, other) {
  columns.forEach((column, i) => {
    if (first[i] !== other[i]) throw new Error(`${TOOLS_MANIFEST}: ${label}: the "${column}" cell differs between ${LINUX_KEYS[0]} (${first[i]}) and ${LINUX_KEYS[1]} (${other[i]})`);
  });
}

/**
 * The tools of the first Linux key as `[name, tool]` pairs, after checking that the second Linux key holds the same programs with the same cells
 * (the notices give one table for both architectures, so a difference would make it wrong for one of them).
 */
function agreedLinuxTools(manifest) {
  const [x64, arm64] = LINUX_KEYS;
  const tools = linuxTools(manifest, x64);
  const others = new Map(linuxTools(manifest, arm64));
  for (const [name, tool] of tools) {
    const other = others.get(name);
    if (other === undefined) throw new Error(`${TOOLS_MANIFEST}: ${name} is in ${x64} and not in ${arm64}`);
    sameCells(name, FETCHED_COLUMNS, fetchedCells(name, tool), fetchedCells(name, other));
  }
  const names = new Set(tools.map(([name]) => name));
  for (const name of others.keys()) {
    if (!names.has(name)) throw new Error(`${TOOLS_MANIFEST}: ${name} is in ${arm64} and not in ${x64}`);
  }
  return tools;
}

/** Names as a sentence lists them: `a`, `a and b`, `a, b and c`. */
const sentenceList = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Whether a licence cell names the GPL itself and not only the LGPL (`LGPL-2.1` does not; `LGPL-2.0-or-later; some drivers GPL-2.0-only` does). */
const namesGpl = (licence) => licence.replaceAll('LGPL', '').includes('GPL');

/**
 * The notices section for the programs `corepack pnpm tools:fetch` downloads for Linux, as lines: the Windows table's columns, one row per program of the x64 key
 * (the arm64 key must agree in every cell, or this throws). Facts only, no legal conclusion; the prose states what the Linux kinds do (an archive, a set of packages).
 */
export function linuxFetchedToolsSection(manifest) {
  const tools = agreedLinuxTools(manifest);
  const rows = tools.map(([name, tool]) => fetchedRow(name, tool));
  const sets = tools.filter(([, tool]) => tool.kind === 'deb-set').map(([name]) => name);
  const gpl = tools.filter(([, tool]) => namesGpl(tool.licence)).map(([name]) => name);
  return [
    '## Programs that `corepack pnpm tools:fetch` downloads (Linux x64 and arm64)',
    '',
    'These are not part of the production image and not of the lockfile. `corepack pnpm tools:fetch` downloads them from the sources in `scripts/tools-manifest.json`, for the architecture of the machine,',
    'checks each against the SHA-256 recorded there and puts it in `vendor/tools/linux-<arch>/` (git ignores that folder); the Linux build copies the ones marked "yes" into the app. The table is the same for x64 and',
    'arm64: the manifest holds the files and the hashes of each, and the same version, licence and source for both. AIM runs each as a separate program (it starts it with arguments and reads what it prints; it is not linked into AIM or part of its code).',
    'Each keeps its own licence; the version and the licence are what the publisher states, read on the date in the manifest, which also holds the pages they were read from.',
    '',
    '| Program | Version | Licence | Binary built by | Source code | In a build folder |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `The programs that are sets of packages (${sentenceList(sets)}) are Ubuntu's or Debian's packages, each pinned by its snapshot URL and SHA-256 in the manifest, unpacked with \`dpkg-deb -x\` (no package script runs) into one folder.`,
    "Each package keeps its own `usr/share/doc/<package>/copyright` there. A package whose doc folder is a link to another package's has no copyright file of its own, and its licence is that package's; the set's note in the manifest names them.",
    `The ffmpeg build is BtbN's, not the FFmpeg project's (which publishes source only). The licence cells of ${sentenceList(gpl)} name the GPL, for the whole program or for some of what is built or as one of two licences (each cell says which). What releasing an app that carries these programs obliges`,
    'is for the packaging release to settle with the licences of each; this file states the facts and nothing about that.',
    '',
  ];
}

/** The version of the `exiftool-vendored.pl` package (ExifTool as the Linux app runs it) in a lockfile's text, or undefined when the lockfile has none. */
export const exiftoolPerlVersionOf = (lockfileText) => /^ {2}exiftool-vendored\.pl@(\S+):$/m.exec(lockfileText)?.[1];

/**
 * The Linux desktop table's row for ExifTool: Phil Harvey's ExifTool is under the same terms as Perl itself, and the `exiftool-vendored.pl` package, which carries it, is
 * Matthew McEachen's npm packaging (MIT, as the lockfile's licence map says). The package is in the worker's `node_modules` in the app.
 */
const exiftoolPerlRow = (version) =>
  `| ExifTool (the \`exiftool-vendored.pl\` package: Phil Harvey's ExifTool, a Perl program, as the Linux app runs it) | ${version} | the same terms as Perl itself (Perl's Artistic License or the GPL); the npm packaging is MIT | the package's own \`LICENSE\`: \`resources/aim/worker/node_modules/exiftool-vendored.pl/LICENSE\` | Phil Harvey (ExifTool), packaged for npm by Matthew McEachen | https://exiftool.org/ (the package: https://github.com/photostructure/exiftool-vendored.pl) |`;

/** The row of the AppImage's own runtime (the start of every AppImage file), from what `--appimage-version` and `--appimage-help` print: one table row, in the notices' own style. */
const APPIMAGE_RUNTIME_ROW = [
  'AppImage runtime (type2, static; the start of each AppImage file)',
  'dd6cebe (the same commit for x64 and arm64)',
  'MIT; it contains musl libc, libfuse (LGPL 2.1), squashfuse, libzstd and zlib, each under its own licence',
  "none among the app's files (the runtime is outside them): `--appimage-help` on the AppImage lists each part's licence with its link",
  "the AppImage project, in electron-builder's toolset appimage 1.0.3",
  'https://github.com/AppImage/type2-runtime/tree/dd6cebe',
].reduce((row, cell) => `${row} ${cell} |`, '|');

/**
 * The notices section for the Linux desktop app, as lines: what the AppImage carries besides the packages above. Electron (with Chromium), the AppImage's own runtime, Node (AIM's own, from the x64 key,
 * which the arm64 key must agree with), ExifTool as the Linux app runs it, and every program the Linux build ships (the manifest's `ships: true`), each with its version,
 * licence, who built the binary, where its licence text lies in the app and where the source is. The runtime's row is what the runtime itself prints: `--appimage-version` gives the commit
 * and `--appimage-help` lists the parts it contains with the licence of each; it is the same commit at the start of the x64 and of the arm64 AppImage, and it comes from the packager's `appimage` toolset
 * (apps/desktop/electron-builder.config.mjs pins it). The runtime is not among the app's files, so it has no licence text there. Facts only, no legal conclusion.
 */
export function linuxDesktopAppSection(manifest, electronVersion, exiftoolVersion = undefined) {
  const [x64, arm64] = LINUX_KEYS;
  const nodeOf = (key) => {
    const node = manifest.platforms?.[key]?.node;
    if (node === undefined) throw new Error(`${TOOLS_MANIFEST}: ${key} has no node entry`);
    return node;
  };
  const node = nodeOf(x64);
  const nodeCells = (one) => [one.version, one.licence, builtOf(one), one.sourceUrl];
  sameCells('Node.js', ['Version', 'Licence', 'Binary built by', 'Source code'], nodeCells(node), nodeCells(nodeOf(arm64)));
  const shipped = agreedLinuxTools(manifest).filter(([, tool]) => tool.ships);
  const rows = [
    `| Electron, with Chromium | ${electronVersion} | ${ELECTRON_LICENCE}; Chromium and its dependencies carry others | \`LICENSE.electron.txt\` and \`LICENSES.chromium.html\`, beside \`aim\` | the Electron project | https://github.com/electron/electron/tree/v${electronVersion} |`,
    APPIMAGE_RUNTIME_ROW,
    `| Node.js (AIM's own, the program that runs the server) | ${node.version} | ${node.licence}; its file also holds the licences of the dependencies Node bundles | \`resources/aim/node/LICENSE\` | ${builtOf(node)} | ${node.sourceUrl} |`,
    ...(exiftoolVersion === undefined ? [] : [exiftoolPerlRow(exiftoolVersion)]),
    ...shipped.map(([name, tool]) => `| ${name} (${tool.provides.join(', ')}) | ${tool.version} | ${tool.licence} | ${licenceTextCell(name, tool, 'linux-<arch>')} | ${builtOf(tool)} | ${tool.sourceUrl} |`),
  ];
  return [
    '## The desktop app (Linux x64 and arm64)',
    '',
    "The Linux desktop app is Electron's program (`aim`), a small shell of AIM's own (`resources/app.asar`) and AIM's server folder (`resources/aim/`: the packages listed above with their",
    "Linux builds, AIM's own Node and the programs below). This file is inside the app, as `resources/THIRD-PARTY-NOTICES.md`. The table is the same for the x64 and the arm64 app:",
    'the manifest holds the same version, licence and source for both.',
    'Each program keeps its own licence; the table says where the text of each lies in the app and where its source is.',
    '',
    '| Program | Version | Licence | Licence text in the app | Binary built by | Source code |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
  ];
}

// ── The packages bundled into the desktop shell ──────────────────────────────────────────────────────────────────────────────────────

export const BUNDLED_TITLE = "## Packages bundled into the desktop app's shell (Windows and Linux)";

/**
 * The packages a build of the shell bundles, as sorted `name@version` ids, from the bundler's own metafile (`tsup --metafile`): every input of every output that lies in pnpm's store
 * (`node_modules/.pnpm/<name>@<version>[_peers]/node_modules/<name>/…`, in either kind of path separator). The shell's own files and the workspace's packages are not in the store.
 */
export function bundledIdsOfMetafile(metafile) {
  const ids = new Set();
  for (const output of Object.values(metafile.outputs ?? {})) {
    for (const input of Object.keys(output.inputs ?? {})) {
      const found = /node_modules\/\.pnpm\/([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input.replaceAll('\\', '/'));
      if (found === null) continue;
      const [, dir, name] = found;
      ids.add(`${name}@${dir.slice(name.replace('/', '+').length + 1).split('_')[0]}`);
    }
  }
  return [...ids].toSorted(byText);
}

/**
 * Builds the shell as `corepack pnpm build` does (apps/desktop's own tsup config), into `outDir`, with the bundler's metafile. Returns the metafile and the text of `main.cjs`.
 * It runs the bundler's own program with this Node and writes nothing outside `outDir`.
 */
export function buildShellBundle(root, outDir) {
  const desktop = path.join(root, 'apps', 'desktop');
  const tsup = createRequire(path.join(desktop, 'package.json')).resolve('tsup/package.json');
  const bin = path.join(path.dirname(tsup), JSON.parse(readFileSync(tsup, 'utf8')).bin.tsup);
  const run = spawnSync(process.execPath, [bin, '--metafile', '--out-dir', outDir], { cwd: desktop, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`tsup failed (${run.status}): ${run.stderr || run.stdout || run.error?.message}`);
  return { metafile: JSON.parse(readFileSync(path.join(outDir, 'metafile-cjs.json'), 'utf8')), main: readFileSync(path.join(outDir, 'main.cjs'), 'utf8') };
}

/** The ids of the packages a real build of the shell bundles, built in a folder of its own that is removed after. */
export function bundledIds(root) {
  const outDir = mkdtempSync(path.join(tmpdir(), 'aim-shell-bundle-'));
  try {
    return bundledIdsOfMetafile(buildShellBundle(root, outDir).metafile);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

export const readBundledMap = (root) => JSON.parse(readFileSync(path.join(root, BUNDLED_MAP), 'utf8'));

/**
 * The licence file at the root of an installed package: the first, by name, of the files called LICENSE, LICENCE or COPYING (any case, with or without an extension or a `-MIT` style
 * ending). `{ file, text }` with LF line ends and no blank lines at either end, or undefined when the package has none.
 */
export function licenceFileOf(dir) {
  const file = readdirSync(dir)
    .filter((name) => /^(?:licen[cs]e|copying)(?:[.-][^/]*)?$/i.test(name) && !/\.(?:[cm]?js|json|ts)$/i.test(name))
    .toSorted(byText)[0];
  if (file === undefined) return undefined;
  return { file, text: readFileSync(path.join(dir, file), 'utf8').replaceAll('\r\n', '\n').trim() };
}

/** The home page of a package.json as an https link: its `homepage`, else its repository in any form npm accepts (`owner/repo`, `github:owner/repo`, `git@host:owner/repo.git`, `git+ssh://…`, `git://…`); empty for none. */
export function normalHomepage(pkg) {
  if (typeof pkg.homepage === 'string') return pkg.homepage;
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (typeof repo !== 'string') return '';
  const plain = repo.replace(/^git\+/, '').replace(/\.git$/, '');
  const forms = [
    [/^(?:github:)?([\w.-]+\/[\w.-]+)$/, 'https://github.com/$1'],
    [/^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/, 'https://$1/$2'],
    [/^(?:git|https?):\/\/(.+)$/, 'https://$1'],
  ];
  for (const [form, link] of forms) {
    if (form.test(plain)) return plain.replace(form, link);
  }
  return '';
}

/** `{ license, homepage, text }` of an installed package: its declared licence, its home page and its licence file's text (null when it carries none). Throws when this machine did not install `id`. */
export function bundledInfoOf(root, id) {
  const [name, version] = splitId(id);
  const dir = installedPackageDir(root, name, version);
  if (dir === undefined) throw new Error(`${id} is not installed here: run \`corepack pnpm install\` to read its licence`);
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return { license: licenseOf(pkg), homepage: normalHomepage(pkg), text: licenceFileOf(dir)?.text ?? null };
}

/** The bundled-packages map for `ids`, each read from its installed package. */
export const refreshBundled = (root, ids) => Object.fromEntries(ids.map((id) => [id, bundledInfoOf(root, id)]));

/** The longest run of backquotes in `text`: a fence longer than it cannot be closed from inside. */
const longestFence = (text) => Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));

/**
 * The notices section for the packages the desktop shell's bundle holds, as lines: a table in the style of the production dependencies' one, then each package's licence text in
 * full as its package carries it (or the lack of a licence file, with the licence it declares). The section is in both apps because the shell is one file shared by the Windows
 * app and the Linux AppImage.
 */
export function bundledSection(map) {
  const rows = rowsOf(Object.keys(map), map);
  return [
    BUNDLED_TITLE,
    '',
    "The desktop app's shell (`resources/app.asar`, the same one file in the Windows app and in the Linux AppImage) is built by a bundler from AIM's own code and the packages below: the updater (`electron-updater`) and what it needs.",
    'They are development dependencies of the desktop app, not of the image, so the production table above does not list them. The versions are the ones the bundler read, and `corepack pnpm test:scripts` builds the shell and fails when the bundle gains',
    'or loses a package this section does not list. This file is inside the app, as `resources/THIRD-PARTY-NOTICES.md`, in the Windows app and in the Linux AppImage alike. Each package keeps its own licence; its text follows the table, as the package carries it.',
    '',
    `${rows.length} packages.`,
    '',
    ...TABLE_HEAD,
    ...rows.map((entry) => row(entry)),
    '',
    ...rows.flatMap((entry) => {
      const { text } = map[`${entry.name}@${entry.version}`];
      const fence = '`'.repeat(Math.max(3, longestFence(text ?? '') + 1));
      return [
        `#### ${entry.name} ${entry.version} (${entry.license})`,
        '',
        ...(text === null ? [`The package carries no licence file; its package.json declares the licence ${entry.license}.`] : [`${fence}text`, text, fence]),
        '',
      ];
    }),
  ];
}

/** The text of THIRD-PARTY-NOTICES.md for `rows`, with `fetched` (the lines of `fetchedToolsSection`), `app` (those of `desktopAppSection`) and `linux` (the lines of the two Linux sections) before "Not in the list" when given, and `bundled` (the lines of `bundledSection`) after the production table. Ends with one newline. */
export function render(rows, fetched = [], app = [], linux = [], bundled = []) {
  const copyleft = rows.filter((r) => COPYLEFT.test(r.license));
  const lines = [
    '# Third-party notices',
    '',
    'AIM is released under the MIT licence ([LICENSE](LICENSE)). The packages below are what the production image ships, from the lockfile: the JavaScript',
    'packages the worker and the web app depend on (the Immich CLI, `@immich/cli`, among them: AIM ships it), and the native builds of them for Linux on x64 and arm64',
    '(the platforms of the image), and the Immich CLI that the `Dockerfile` also installs at the same pinned version. Each keeps its',
    'own licence; each package carries its licence text, and its home page is the place to find its source. This file is generated by `node scripts/third-party.mjs`',
    'from `pnpm-lock.yaml`, the `Dockerfile` and `scripts/third-party-licenses.json`, and `corepack pnpm test:scripts` fails when it is out of date or a shipped package has no licence entry.',
    '',
    '## Packages under a copyleft licence',
    '',
    ...(copyleft.length === 0 ? ['None.'] : [...TABLE_HEAD, ...copyleft.map((entry) => row(entry))]),
    '',
    'The worker imports `@immich/sdk` (AGPL-3.0) to talk to Immich servers, so the published image (`ghcr.io/hotdog-studio/aim`) carries that package and this notice. It also ships the Immich CLI (`@immich/cli`, a dependency of the worker, under the same licence), which AIM starts as a separate program with its own Node.',
    '`sharp` links the libvips library, which its `@img/sharp-libvips-*` packages carry under the LGPL. `libheif-js` (LGPL-3.0) is libheif compiled to WebAssembly: its `.wasm` file ships',
    'inside the package, and the worker runs it, in a process of its own, to decode HEIC and HEIF pictures on every platform; the image carries it',
    'too, and installs no libheif command-line tool. `eslint-plugin-sonarjs` (LGPL-3.0-only) is a development',
    'dependency of the lint step; it is not in the production tree and not in the image.',
    '',
    '## Production dependencies',
    '',
    `${rows.length} packages.`,
    '',
    ...TABLE_HEAD,
    ...rows.map((entry) => row(entry)),
    '',
    ...bundled,
    ...fetched,
    ...app,
    ...linux,
    '## Not in the list',
    '',
    '- Builds for other platforms than Linux on x64 and arm64 (Windows, macOS, musl, 32-bit), which the image cannot load; they are the same packages under the same licences. A native Windows build folder carries the same JavaScript packages with the Windows builds of the native ones.',
    '- The programs the image installs: ffmpeg, Hugin, enfuse, enblend, gphoto2, exfatprogs, tini and Perl from Debian, and rclone, restic and dnglab at the',
    "  versions its `Dockerfile` pins. Each keeps its own licence. The Debian programs' licence texts are their packages' `/usr/share/doc/<package>/copyright` files, with the common licence texts they point to in `/usr/share/common-licenses`;",
    "  rclone's, restic's and dnglab's are in `/usr/share/doc/<name>/`. AIM's own `LICENSE` and this file are in `/app`.",
    '- The packages that the global install of `@immich/cli` in the `Dockerfile` fetches when the image is built: the same release as the bundled copy, whose dependencies are in the list above.',
    '',
    '## Bundled assets',
    '',
    '- The icons in `apps/web/src/components/icons.tsx` are Material Symbols (Google), Apache License 2.0.',
    '- The site icon `apps/web/src/app/icon.svg` and `apps/web/public/icon-unread.svg` are the "camera-burst" glyph of Material Design Icons (Pictogrammers), Apache License 2.0.',
    '',
  ];
  return lines.join('\n');
}

/** The npm packages the Dockerfile installs outside the lockfile, as `name@version` ids: the Immich CLI at `ARG IMMICH_CLI_VERSION`. */
export function imageInstalls(dockerfile) {
  const version = /^ARG IMMICH_CLI_VERSION=(\S+)\s*$/m.exec(dockerfile)?.[1];
  if (version === undefined) throw new Error('Dockerfile: no "ARG IMMICH_CLI_VERSION=<version>" line');
  return [`@immich/cli@${version}`];
}

/** The ids of what the image ships, from the lockfile and the Dockerfile of the checkout at `root` (the Immich CLI is in both, at one pin: listed once). */
export const shippedFrom = (root) =>
  [...new Set([...shippedIds(parseLockfile(readFileSync(path.join(root, LOCKFILE), 'utf8'))), ...imageInstalls(readFileSync(path.join(root, DOCKERFILE), 'utf8'))])].toSorted(byText);

/** The notices for the checkout at `root`, as its lockfile and licence map stand. */
export function generate(root) {
  const manifest = JSON.parse(readFileSync(path.join(root, TOOLS_MANIFEST), 'utf8'));
  const electron = electronVersionOf(JSON.parse(readFileSync(path.join(root, 'apps', 'desktop', 'package.json'), 'utf8')));
  const lockfile = readFileSync(path.join(root, LOCKFILE), 'utf8');
  const exiftool = exiftoolVersionOf(lockfile);
  const exiftoolPerl = exiftoolPerlVersionOf(lockfile);
  const linux = [...linuxFetchedToolsSection(manifest), ...linuxDesktopAppSection(manifest, electron, exiftoolPerl)];
  return render(rowsOf(shippedFrom(root), readMap(root)), fetchedToolsSection(manifest), desktopAppSection(manifest, electron, FETCHED_KEY, exiftool), linux, bundledSection(readBundledMap(root)));
}

/** The notices file on disk at `root`, with line endings as git stores them. */
export const current = (root) => readFileSync(path.join(root, NOTICES), 'utf8').replaceAll('\r\n', '\n');

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '..');
  if (process.argv.includes('--refresh')) {
    const ids = shippedFrom(root);
    const map = await refreshMap(root, ids, existsSync(path.join(root, LICENSE_MAP)) ? readMap(root) : {});
    writeFileSync(path.join(root, LICENSE_MAP), mapText(map));
    console.log(`${LICENSE_MAP}: ${ids.length} packages`);
    const bundled = refreshBundled(root, bundledIds(root));
    writeFileSync(path.join(root, BUNDLED_MAP), mapText(bundled));
    console.log(`${BUNDLED_MAP}: ${Object.keys(bundled).length} packages`);
  }
  const text = generate(root);
  if (process.argv.includes('--check')) {
    if (current(root) === text) {
      console.log(`${NOTICES} is current`);
    } else {
      console.error(`${NOTICES} is out of date: run \`node scripts/third-party.mjs --refresh\` and commit it`);
      process.exit(1);
    }
  } else {
    writeFileSync(path.join(root, NOTICES), text);
    console.log(`${NOTICES} written`);
  }
}
