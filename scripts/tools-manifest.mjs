// The tools manifest: scripts/tools-manifest.json says, per platform-arch key and per tool, what `corepack pnpm
// tools:fetch` downloads, how it is checked and unpacked and where the files land. This module loads it, refuses a manifest that breaks a
// rule (the command runs `manifestProblems` before it touches the network; scripts/tools-manifest.test.mjs pins every rule), says where
// the fetched tools live and reads the small state files the command leaves there.
//
//   vendor/tools/<platform>-<arch>/<tool>/...        one folder per tool; the worker's resolver reads it as a bundled place (apps/worker/src/tools.ts)
//   vendor/tools/<platform>-<arch>/<tool>/.aim-tool.json     what was fetched (written last: its presence means the tool is complete)
//   vendor/tools/<platform>-<arch>/node/...          AIM's own Node: fetched the same way, but NOT a tool (see `nodeOf`)
//   vendor/tools/<platform>-<arch>/.fetch-state.json         what the last run could not do (Hugin's MSI did not unpack)
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { ascmhlVersion, dockerfilePin } from './pin-readers.mjs';

export const MANIFEST_FILE = path.join(import.meta.dirname, 'tools-manifest.json');
/** The folder under the repo root (git ignores it) that holds the fetched tools. */
export const VENDOR_TOOLS = path.join('vendor', 'tools');
/** The file inside a tool's folder that says what was fetched; written last. */
export const MARKER = '.aim-tool.json';
/** The file inside the platform's folder that says what the last run could not do. */
export const STATE_FILE = '.fetch-state.json';
/**
 * What a tool's entry can be: a zip, Hugin's MSI, a pip environment, and for Linux a tar (gz or xz) or a .deb of which the manifest's `files` take
 * named members, one bz2 file (restic's program), and a SET of Debian packages (`deb-set`: Hugin, enblend and enfuse, from many parts and with run settings).
 */
export const KINDS = ['zip', 'msi-admin', 'pip-venv', 'tar.gz', 'tar.xz', 'bz2', 'deb', 'deb-set'];
/** The kinds whose archive holds many files, of which the entry's `files` take some by their exact member names (the zip also by `find`). */
const MEMBER_KINDS = new Set(['tar.gz', 'tar.xz', 'deb']);
/**
 * The only hosts a package of a set comes from: Debian's snapshot and Ubuntu's, whose URLs answer with a redirect to a file on the same host. A set takes
 * all its packages from one of them (a set that names both is refused: its packages would not be one archive's).
 */
export const SNAPSHOT_HOSTS = ['snapshot.debian.org', 'snapshot.ubuntu.com'];

const KEY = /^(?:win32|linux|darwin)-(?:x64|arm64)$/;
const TOOL_NAME = /^[a-z][a-z0-9-]*$/;
const PROGRAM = /^[\w-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FILE_NAME = /^\w[\w.-]*$/;
/** A runtime file the fetch keeps from an installer: a plain name ending in `.dll`, no separator, no `..`. */
const RUNTIME_FILE = /^\w[\w.-]*\.dll$/i;
/** A Debian package's name, and its file as the pool names it (a `+` or a `~` in the version, no epoch). */
export const PART_NAME = /^[a-z0-9][a-z0-9+.-]*$/;
const PART_FILE = /^[a-z0-9][a-z0-9+.~_-]*\.deb$/;
const HOST = /^[a-z0-9]+(?:\.[a-z0-9]+)+$/;
/** The name of an environment variable a set's run may set: upper-case letters, digits and underscores, starting with a letter (the worker's reader takes the same). */
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
/** The only placeholder a value of `run.env` may carry: the tool's own folder, which the worker fills in when it starts the tool (written in two pieces so it is no template string). */
const ENV_PLACEHOLDER = '$' + '{dir}';
/** How many entries a set's run may have in all (its library path, its PATH entries and its environment): the worker refuses a marker with more. */
const MAX_RUN_ENTRIES = 32;
/** A Windows device name (`NUL`, `com1.txt`, and since Windows 11 `COM¹` to `COM³` and `LPT¹` to `LPT³` too): a file by that name cannot be made or removed the ordinary way. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[\d\u00b9\u00b2\u00b3]|lpt[\d\u00b9\u00b2\u00b3])(?:\..*)?$/i;
/** The longest a file or folder name may be on Windows (a name is cut off there; a longer one is a mistake or an attack). */
const MAX_NAME = 255;

/** The most bytes one licence text a tool downloads may be (1 MiB: a licence text is a few tens of kilobytes). */
export const LICENCE_MAX_BYTES = 1048576;

/** `<platform>-<arch>`, the key of a manifest and the name of a folder under `vendor/tools`. */
export const platformKey = (platform, arch) => `${platform}-${arch}`;

/** The manifest on disk (or `text`), parsed. Throws when it is not JSON. */
export function loadManifest(file = MANIFEST_FILE, read = (f) => readFileSync(f, 'utf8')) {
  return JSON.parse(read(file));
}

/** The tools of one platform key, `{}` when the manifest has none for it. */
export const toolsOf = (manifest, key) => manifest.platforms?.[key]?.tools ?? {};

/**
 * The Node of one platform key (`platforms[key].node`), or undefined. It is the program the desktop app starts AIM's server with,
 * fetched like a tool but NOT one: it is not in `tools`, so `toolsOf`, the worker's resolver, the tools report and the `tools/` folder of a
 * build never see it. `tools:fetch` and `build:app --with-node` ask for it by this function.
 */
export const nodeOf = (manifest, key) => manifest.platforms?.[key]?.node;

/** The only host Node is fetched from. */
export const NODE_HOST = 'nodejs.org';
/** The folder name of the fetched Node under `vendor/tools/<platform>-<arch>/` (and the name `--only` takes for it). */
export const NODE_NAME = 'node';

/** The folder of the fetched tools for `key` under the repo at `root`. */
export const vendorToolsDir = (root, key) => path.join(root, VENDOR_TOOLS, key);

/**
 * The folder where a run finds what `tools:fetch` fetched, by the worker's own rule for the bundled tools folder (`bundledDirOf`, apps/worker/src/tools.ts):
 * `AIM_BUNDLED_TOOLS_DIR` when `env` sets it (it names the platform's folder itself, `.../vendor/tools/win32-x64`; set to nothing it names none: undefined),
 * else the repo's own `vendor/tools/<platform>-<arch>`.
 */
export function fetchedToolsDir(root, key, env) {
  const named = env.AIM_BUNDLED_TOOLS_DIR;
  if (named === undefined) return vendorToolsDir(root, key);
  return named === '' ? undefined : named;
}

/**
 * Whether `p` is a relative path made of plain forward-slash segments: no empty, `.` or `..` segment, no drive or stream colon, no
 * backslash, no control character, no segment that ends in a dot or a space (Windows strips those) or is a Windows device name.
 */
export function safeRelative(p) {
  if (typeof p !== 'string' || p === '' || p.startsWith('/')) return false;
  // eslint-disable-next-line no-control-regex -- a control character in a path is exactly what is refused
  if (/[\\:\u0000-\u001f]/.test(p)) return false;
  return p.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..' && segment.length <= MAX_NAME && !/[. ]$/.test(segment) && !DEVICE_NAME.test(segment));
}

/** Whether `hostname` is `suffix` or a subdomain of it. */
export const hostMatches = (hostname, suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`);

/**
 * Whether `value` is an https URL with no credentials, on `allowedHosts` when that is a list. An `allowedHosts` that is no list is not used:
 * `manifestProblems` gives its own sentence for it.
 */
function urlProblems(label, value, allowedHosts) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return [`${label}: ${String(value)} is not a URL`];
  }
  if (url.protocol !== 'https:') return [`${label}: ${value} is not https`];
  if (url.username !== '' || url.password !== '') return [`${label}: ${value} carries credentials`];
  if (Array.isArray(allowedHosts) && !allowedHosts.some((suffix) => hostMatches(url.hostname, suffix))) {
    return [`${label}: host ${url.hostname} is not on the allow-list (${allowedHosts.join(', ')})`];
  }
  return [];
}

function fileEntryProblems(label, file) {
  if (!isObject(file)) return [`${label} is not an object (a files entry has from or find, and to)`];
  const problems = [];
  const sources = ['from', 'find'].filter((k) => file[k] !== undefined);
  if (sources.length !== 1) problems.push(`${label}: a files entry needs exactly one of from and find`);
  if (file.from !== undefined && !safeRelative(file.from)) problems.push(`${label}: from ${JSON.stringify(file.from)} is not a safe relative path`);
  if (file.find !== undefined && !FILE_NAME.test(file.find)) problems.push(`${label}: find ${JSON.stringify(file.find)} is not a plain file name`);
  if (!safeRelative(file.to)) problems.push(`${label}: to ${JSON.stringify(file.to)} is not a safe relative path`);
  if (file.beside !== undefined && (file.beside !== true || file.find === undefined)) problems.push(`${label}: beside is true and only with find`);
  return problems;
}

/** The size, cap and limits of one download. */
function limitProblems(label, tool) {
  const problems = [];
  if (tool.size !== null && !(Number.isInteger(tool.size) && tool.size > 0)) problems.push(`${label}.size is a positive integer, or null when the publisher gives none`);
  if (!Number.isInteger(tool.maxBytes) || tool.maxBytes <= 0) problems.push(`${label}.maxBytes is a positive integer`);
  else if (Number.isInteger(tool.size) && tool.size > tool.maxBytes) problems.push(`${label}.size ${tool.size} is above its maxBytes ${tool.maxBytes}`);
  if (!Number.isInteger(tool.limits?.maxEntries) || !Number.isInteger(tool.limits?.maxUnpackedBytes)) problems.push(`${label}.limits needs integer maxEntries and maxUnpackedBytes`);
  return problems;
}

/** A member entry of a tar or a .deb: the exact name of one member (`from`, no `find`, no `beside`) and where it lands. */
function memberEntryProblems(label, kind, file) {
  if (!isObject(file)) return [`${label} is not an object (a files entry has from, and to)`];
  if (file.from === undefined || file.find !== undefined || file.beside !== undefined) return [`${label}: a ${kind} takes files by from (the exact member name) and nothing else`];
  return fileEntryProblems(label, file);
}

/** Which files an archive takes, and where they land: a zip by `from` or `find`, a tar or a .deb by `from` alone. */
function filesProblems(label, tool) {
  if (!Array.isArray(tool.files) || tool.files.length === 0) return [`${label}.files is a non-empty list`];
  const each = MEMBER_KINDS.has(tool.kind) ? (at, file) => memberEntryProblems(at, tool.kind, file) : fileEntryProblems;
  const problems = tool.files.flatMap((file, i) => each(`${label}.files[${i}]`, file));
  const targets = tool.files.filter((f) => isObject(f)).map((f) => f.to);
  if (new Set(targets).size !== targets.length) problems.push(`${label}.files lands two files at one path`);
  return problems;
}

/** A bz2 entry is one compressed file: `output` is the name the program lands under, and it must be one of the entry's programs (a `provides` that is no list has its own sentence). */
function bz2Problems(label, tool) {
  const problems = [];
  if (typeof tool.file === 'string' && !tool.file.endsWith('.bz2')) problems.push(`${label}.file ${tool.file} ends in .bz2 (bzip2 names the unpacked file by it)`);
  if (!safeRelative(tool.output)) problems.push(`${label}.output ${JSON.stringify(tool.output)} is not a safe relative path`);
  else if (Array.isArray(tool.provides) && !tool.provides.includes(tool.output)) problems.push(`${label}: output ${tool.output} is not among what it provides`);
  return problems;
}

/** What each kind says about where its files come from and land. */
function layoutProblems(label, tool) {
  if (tool.kind === 'zip' || MEMBER_KINDS.has(tool.kind)) return filesProblems(label, tool);
  if (tool.kind === 'bz2') return bz2Problems(label, tool);
  return safeRelative(tool.root?.containing) ? [] : [`${label}.root.containing ${JSON.stringify(tool.root?.containing)} is not a safe relative path`];
}

function downloadProblems(label, tool, hosts) {
  const problems = urlProblems(`${label}.url`, tool.url, hosts);
  if (typeof tool.file !== 'string' || !FILE_NAME.test(tool.file)) problems.push(`${label}.file ${JSON.stringify(tool.file)} is not a plain file name`);
  if (typeof tool.sha256 !== 'string' || !SHA256.test(tool.sha256)) problems.push(`${label}.sha256 is not 64 lower-case hex digits`);
  problems.push(...limitProblems(label, tool), ...layoutProblems(label, tool));
  return problems;
}

/** The last path segment of `value`, percent-decoded (a snapshot URL spells `+` as `%2B`), or undefined when it is no URL. */
function urlFileName(value) {
  try {
    return decodeURIComponent(new URL(value).pathname.split('/').at(-1));
  } catch {
    return undefined;
  }
}

/** The snapshot host a part's URL is on (one of SNAPSHOT_HOSTS), undefined when its URL is no URL or is on another host. */
function snapshotHostOf(url) {
  try {
    const { hostname } = new URL(url);
    return SNAPSHOT_HOSTS.find((host) => hostMatches(hostname, host));
  } catch {
    return undefined;
  }
}

/** One package of a set: where it comes from (a snapshot host), what it is called, its hash and its size within the per-part cap. */
function partProblems(label, part, tool, hosts) {
  const problems = urlProblems(`${label}.url`, part.url, hosts);
  if (urlFileName(part.url) !== undefined && snapshotHostOf(part.url) === undefined) problems.push(`${label}.url: a package comes from ${SNAPSHOT_HOSTS.join(' or ')} only`);
  if (typeof part.name !== 'string' || !PART_NAME.test(part.name)) problems.push(`${label}.name ${JSON.stringify(part.name)} is not a Debian package name`);
  if (typeof part.version !== 'string' || part.version === '') problems.push(`${label}.version is the package's version`);
  if (typeof part.file !== 'string' || !PART_FILE.test(part.file)) problems.push(`${label}.file ${JSON.stringify(part.file)} is not a Debian package file name`);
  else if (urlFileName(part.url) !== undefined && urlFileName(part.url) !== part.file) problems.push(`${label}.url ends in ${urlFileName(part.url)}, not in ${part.file}`);
  if (typeof part.sha256 !== 'string' || !SHA256.test(part.sha256)) problems.push(`${label}.sha256 is not 64 lower-case hex digits`);
  if (!Number.isInteger(part.size) || part.size <= 0) problems.push(`${label}.size is a positive integer`);
  else if (Number.isInteger(tool.maxBytes) && part.size > tool.maxBytes) problems.push(`${label}.size ${part.size} is above its maxBytes ${tool.maxBytes}`);
  return problems;
}

/** One entry of a set's `parts`: no property of it is read before it is known to be an object. */
function partEntryProblems(label, part, tool, hosts) {
  if (!isObject(part)) return [`${label} is not an object (a part has name, version, file, url, sha256 and size)`];
  return [...partProblems(label, part, tool, hosts), ...keepProblems(label, part.keep, tool)];
}

/** One folder of a part's `keep`: a safe relative folder, named once, and not inside a folder the set drops (that would contradict `drop`). */
function keepFolderProblems(label, folder, index, keep, dropped) {
  const named = JSON.stringify(folder);
  if (!safeRelative(folder)) return [`${label}.keep: ${named} is not a safe relative folder (no .. segment, no leading or trailing /)`];
  if (keep.indexOf(folder) !== index) return [`${label}.keep names ${named} twice`];
  const inside = dropped.find((drop) => folder === drop || folder.startsWith(`${drop}/`));
  return inside === undefined ? [] : [`${label}.keep: ${named} is inside the dropped folder ${inside}, which the set's drop removes`];
}

/** A part's optional `keep`: the folders of the package that stay (the rest of the package is left out), a non-empty list of safe relative folders. */
function keepProblems(label, keep, tool) {
  if (keep === undefined) return [];
  if (!Array.isArray(keep) || keep.length === 0) return [`${label}.keep is a non-empty list of safe relative folders`];
  const dropped = Array.isArray(tool.drop) ? tool.drop : [];
  return keep.flatMap((folder, index) => keepFolderProblems(label, folder, index, keep, dropped));
}

/** The names and files of the parts of a set are each used once. */
function partsUniqueProblems(label, parts) {
  const problems = [];
  for (const field of ['name', 'file']) {
    const seen = new Set();
    for (const part of parts.filter((part) => isObject(part))) {
      if (seen.has(part[field])) problems.push(`${label}: two parts ${field === 'name' ? 'are named' : 'have the file name'} ${String(part[field])}`);
      seen.add(part[field]);
    }
  }
  return problems;
}

/** A set takes all its packages from one snapshot host: the problem when its parts are on two, naming both (a part on no snapshot host is its own problem). */
function partsHostProblems(label, parts) {
  const used = SNAPSHOT_HOSTS.filter((host) => parts.some((part) => isObject(part) && snapshotHostOf(part.url) === host));
  return used.length < 2 ? [] : [`${label}: the parts come from both ${used.join(' and ')}: a set takes all its packages from one snapshot`];
}

/** A list of safe relative paths inside the tool's folder, not empty unless `empty` allows it. */
function pathListProblems(label, list, empty = false) {
  if (!Array.isArray(list) || (!empty && list.length === 0)) return [`${label} is a non-empty list of safe relative paths`];
  return list.filter((p) => !safeRelative(p)).map((p) => `${label}: ${JSON.stringify(p)} is not a safe relative path`);
}

/** One entry of `run.env`: a name the worker takes and a string value that carries no placeholder but the tool's folder. */
function envEntryProblems(label, name, value) {
  const at = `${label}.env`;
  if (!ENV_NAME.test(name)) return [`${at}: ${JSON.stringify(name)} is not a variable name (upper-case letters, digits and underscores, starting with a letter)`];
  if (name === 'PATH' || name.startsWith('LD_')) return [`${at}: ${name} is set by the set's lists or never allowed (PATH and every LD_ name)`];
  if (typeof value !== 'string') return [`${at}.${name} is a string`];
  if (value.replaceAll(ENV_PLACEHOLDER, '').includes('$' + '{')) return [`${at}.${name}: ${JSON.stringify(value)} may carry ${ENV_PLACEHOLDER} and no other $` + '{...}'];
  return value.includes('\u0000') ? [`${at}.${name}: the value holds a NUL`] : [];
}

/** `run.env`: names to strings, the environment the worker adds to the tool's spawn; the two lists and the environment hold 32 entries together. */
function envProblems(label, run) {
  if (run.env === undefined) return [];
  if (run.env === null || typeof run.env !== 'object' || Array.isArray(run.env)) return [`${label}.env is an object of names to strings`];
  const problems = Object.entries(run.env).flatMap(([name, value]) => envEntryProblems(label, name, value));
  const total = [run.libraryPath, run.path].filter((list) => Array.isArray(list)).reduce((sum, list) => sum + list.length, Object.keys(run.env).length);
  return total > MAX_RUN_ENTRIES ? [...problems, `${label}: the library path, the PATH entries and the environment hold ${total} entries, more than ${MAX_RUN_ENTRIES}`] : problems;
}

/** The two lists of a set's run (`run` may be absent: both are then missing). */
function runListProblems(label, run) {
  return [...pathListProblems(`${label}.run.libraryPath`, run?.libraryPath), ...pathListProblems(`${label}.run.path`, run?.path)];
}

/** What a set says about the tool it makes: the run settings the worker applies to its spawn, what is dropped from the unpacked packages and whether each licence file stays. */
function runProblems(label, tool) {
  const problems = [];
  if (tool.run === undefined || tool.run === null) problems.push(...runListProblems(label, undefined), `${label}.run says the library path and the PATH entries of the set`);
  else if (typeof tool.run !== 'object' || Array.isArray(tool.run)) problems.push(`${label}.run is an object with libraryPath, path and env, not ${JSON.stringify(tool.run)}`);
  else problems.push(...runListProblems(label, tool.run), ...envProblems(`${label}.run`, tool.run));
  problems.push(...pathListProblems(`${label}.drop`, tool.drop, true));
  if (typeof tool.keepCopyright !== 'boolean') problems.push(`${label}.keepCopyright is true or false (each package keeps its own usr/share/doc/<package>/copyright)`);
  return problems;
}

/** A tool made of many Debian packages: the parts, the per-part cap, the caps of the whole set, the run settings; no archive of its own. */
function setProblems(label, tool, manifest) {
  const problems = [];
  for (const field of ['url', 'file', 'sha256', 'size']) if (tool[field] !== undefined) problems.push(`${label}: a set has parts, not a ${field}`);
  if (!Number.isInteger(tool.maxBytes) || tool.maxBytes <= 0) problems.push(`${label}.maxBytes is a positive integer (the cap of one part)`);
  if (!Number.isInteger(tool.limits?.maxEntries) || !Number.isInteger(tool.limits?.maxUnpackedBytes)) problems.push(`${label}.limits needs integer maxEntries and maxUnpackedBytes (of the whole set)`);
  if (!Array.isArray(tool.parts) || tool.parts.length === 0) return [...problems, `${label}.parts is a non-empty list`];
  problems.push(
    ...tool.parts.flatMap((part, i) => partEntryProblems(`${label}.parts[${i}]`, part, tool, manifest.allowedHosts)),
    ...partsUniqueProblems(label, tool.parts),
    ...partsHostProblems(label, tool.parts),
    ...runProblems(label, tool),
  );
  return problems;
}

/** The identity of a tool's files: a single archive is its own SHA-256, a set is a SHA-256 over its sorted part hashes (one per line), whatever the order of the parts. */
export function archiveIdentity(tool) {
  if (tool.kind !== 'deb-set') return tool.sha256;
  const lines = tool.parts.map((part) => `${part.sha256}\n`).toSorted((a, b) => a.localeCompare(b, 'en'));
  return createHash('sha256').update(lines.join('')).digest('hex');
}

/** Where the programs of a tool are looked for under its folder: the folder itself, `bin`, and a set's PATH entries (Debian's `usr/bin`). */
export const programPlaces = (tool) => ['.', 'bin', ...(tool.run?.path ?? [])];

/** `alsoChecks`: programs the command verifies after an unpack although the gate has no probe for them (nona, which hugin_executor starts). A `provides` that is no list has its own sentence. */
function alsoChecksProblems(label, tool) {
  if (!Array.isArray(tool.alsoChecks) || !tool.alsoChecks.every((p) => PROGRAM.test(p))) return [`${label}.alsoChecks is a list of program names`];
  const provided = Array.isArray(tool.provides) ? tool.provides : [];
  const repeated = tool.alsoChecks.filter((p) => provided.includes(p));
  return repeated.length === 0 ? [] : [`${label}.alsoChecks repeats ${repeated.join(', ')} from provides`];
}

/** The fields every tool has: what it is, who builds it, where its source is, when and from where the values were read. */
function descriptionProblems(label, tool) {
  const problems = [];
  for (const field of ['version', 'licence', 'builtByNote']) {
    if (typeof tool[field] !== 'string' || tool[field] === '') problems.push(`${label} has no ${field}`);
  }
  if (!KINDS.includes(tool.kind)) problems.push(`${label}: kind ${JSON.stringify(tool.kind)} is none of ${KINDS.join(', ')}`);
  if (!Array.isArray(tool.provides) || tool.provides.length === 0 || !tool.provides.every((p) => PROGRAM.test(p))) problems.push(`${label}.provides is a non-empty list of program names`);
  if (typeof tool.builtBy?.name !== 'string' || typeof tool.builtBy.thirdParty !== 'boolean') problems.push(`${label}.builtBy needs a name and thirdParty (true or false)`);
  else problems.push(...urlProblems(`${label}.builtBy.url`, tool.builtBy.url));
  if (!DATE.test(tool.readOn ?? '')) problems.push(`${label}.readOn is a date (YYYY-MM-DD)`);
  if (tool.alsoChecks !== undefined) problems.push(...alsoChecksProblems(label, tool));
  return problems;
}

/** What every fetched entry says about itself: its description, its source and the pages its values were read from. */
function entryProblems(label, entry) {
  const problems = descriptionProblems(label, entry);
  problems.push(...urlProblems(`${label}.sourceUrl`, entry.sourceUrl));
  if (!Array.isArray(entry.sources) || entry.sources.length === 0) problems.push(`${label}.sources lists the pages the values were read from`);
  else problems.push(...entry.sources.flatMap((source) => urlProblems(`${label}.sources`, source)));
  return problems;
}

/** Whether `name` is a plain `.dll` file name that is safe to look for and to write: no separator, no `..`, no Windows device name. */
export const runtimeFileName = (name) => typeof name === 'string' && name.length <= MAX_NAME && RUNTIME_FILE.test(name) && !name.includes('..') && !DEVICE_NAME.test(name);

/** The files a `runtime` entry names: a non-empty list of plain `.dll` names, none twice. */
function runtimeFilesProblems(label, runtime) {
  if (!Array.isArray(runtime.files) || runtime.files.length === 0) return [`${label}.runtime.files is a non-empty list of file names`];
  const problems = runtime.files.filter((f) => !runtimeFileName(f)).map((file) => `${label}.runtime.files: ${JSON.stringify(file)} is not a plain .dll file name (no folder, no ..)`);
  const lower = runtime.files.map((f) => String(f).toLowerCase());
  for (const file of new Set(lower.filter((f, i) => lower.indexOf(f) !== i))) problems.push(`${label}.runtime.files names ${file} twice`);
  return problems;
}

/** What every `runtime` entry says about itself: where its files land, whose they are, why they are kept, and where the licence is. */
function runtimeCommonProblems(label, runtime) {
  const problems = [];
  if (runtime.into !== '.' && !safeRelative(runtime.into)) problems.push(`${label}.runtime.into ${JSON.stringify(runtime.into)} is not a safe relative path inside the tool`);
  problems.push(...runtimeFilesProblems(label, runtime));
  for (const field of ['name', 'note']) {
    if (typeof runtime[field] !== 'string' || runtime[field] === '') problems.push(`${label}.runtime.${field} is missing (whose files these are, and why the fetch keeps them)`);
  }
  problems.push(...urlProblems(`${label}.runtime.licenceUrl`, runtime.licenceUrl));
  return problems;
}

/**
 * The borrowing form of `runtime` (a zip tool): `fromTool` names ANOTHER tool of the same platform whose own `runtime` is the installer form (no chain) and lists
 * every borrowed file. The last pass of `tools:fetch` copies each file from that tool's folder, after both are in place.
 */
function borrowProblems(label, runtime, tools) {
  const lender = typeof runtime.fromTool === 'string' ? tools[runtime.fromTool] : undefined;
  const at = `${label}.runtime.fromTool`;
  if (lender === undefined || !Object.hasOwn(tools, runtime.fromTool)) return [`${at} ${JSON.stringify(runtime.fromTool)} is no tool of ${label.split('/')[0]}`];
  if (label.endsWith(`/${runtime.fromTool}`)) return [`${at} is another tool, not ${runtime.fromTool} itself`];
  if (!isObject(lender)) return [`${at} names ${JSON.stringify(runtime.fromTool)}, which is not an object`];
  if (!isObject(lender.runtime)) return [`${at} ${JSON.stringify(runtime.fromTool)} carries no runtime of its own`];
  if (lender.runtime.fromTool !== undefined) return [`${at} ${JSON.stringify(runtime.fromTool)} borrows itself: a chain`];
  if (lender.kind !== 'msi-admin' || !Array.isArray(lender.runtime.files)) return [`${at} ${JSON.stringify(runtime.fromTool)} carries no runtime of its own (its installer form lists the files)`];
  const carried = new Set(lender.runtime.files.map((f) => String(f).toLowerCase()));
  return (Array.isArray(runtime.files) ? runtime.files : []).filter((f) => !carried.has(String(f).toLowerCase())).map((file) => `${label}.runtime.files: ${runtime.fromTool}'s runtime does not list ${file}`);
}

/**
 * `runtime` of a tool: the files of Microsoft's Visual C++ runtime that a PC with nothing but Windows lacks. Two forms. The INSTALLER form (kind `msi-admin`, Hugin): the
 * installer carries the files outside the product folder and the fetch keeps them (`into`, a folder inside the tool, `files`, whose they are in `name` and `note`, and
 * where the licence is in `licenceUrl`). The BORROWING form (a `zip` tool, dnglab): the same fields plus `fromTool`, a tool that carries the file in its own entry.
 * Nothing else may have one: no pip tool, no Node, no installer that borrows, no zip that carries.
 */
function runtimeProblems(label, entry, tools = {}) {
  if (entry.runtime === undefined) return [];
  if (!label.startsWith('win32-')) return [`${label}.runtime is only for a win32 key (the files it keeps are Windows DLLs)`];
  const { runtime } = entry;
  if (!isObject(runtime)) return [`${label}.runtime is an object (into, files, name, licenceUrl, note), not ${JSON.stringify(runtime)}`];
  if (entry.kind === 'msi-admin') {
    return runtime.fromTool === undefined ? runtimeCommonProblems(label, runtime) : [`${label}.runtime: an installer carries its files, it borrows none (no fromTool)`];
  }
  if (entry.kind !== 'zip') return [`${label}.runtime is only for kind msi-admin or a zip that borrows (fromTool)`];
  if (runtime.fromTool === undefined) return [`${label}.runtime: the installer form is only for kind msi-admin; a zip borrows its files (fromTool)`];
  return [...runtimeCommonProblems(label, runtime), ...borrowProblems(label, runtime, tools)];
}

/** The folder of the common licence texts (`/usr/share/common-licenses`) that the copyright files of Debian and Ubuntu packages point to, which `base-files` carries. */
const COMMON_LICENCES = 'usr/share/common-licenses';
/** The sentence for a licence text that would take the marker's name (the fetch writes the marker last, in the tool folder's top, to say the tool is complete). */
const markerNamed = (where) => `${where} names the marker (${MARKER}), which the fetch writes last to say the tool is complete: give the text another name`;
/** Whether `p` is the marker's name at the top of the tool folder, in any letter case (on NTFS `.AIM-TOOL.JSON` is the same file). */
const isMarkerName = (p) => p.toLowerCase() === MARKER;

/** The five fields of a licence entry that the fetch downloads (a kept one has `kept` alone). */
const LICENCE_FIELDS = new Set(['url', 'sha256', 'size', 'to', 'readOn']);

/** The size of one downloaded licence text: a positive whole number of bytes, at most LICENCE_MAX_BYTES. */
function licenceSizeProblems(at, size) {
  if (!Number.isInteger(size) || size <= 0) return [`${at}.size is a positive whole number of bytes`];
  return size > LICENCE_MAX_BYTES ? [`${at}.size ${size} is above the most a licence text may be (${LICENCE_MAX_BYTES} bytes)`] : [];
}

/** Paths compare as Windows compares them: the tool folder can be on NTFS, where `LICENSE` and `license` are the same file. */
const folded = (p) => p.toLowerCase();

/** The `to` of each entry of a tool's `files` that has one as a string (a malformed entry has its own sentence from `fileEntryProblems`; the licence checks only skip it). */
const keptFilePaths = (tool) => (Array.isArray(tool.files) ? tool.files : []).filter((file) => isObject(file) && typeof file.to === 'string').map((file) => file.to);

/** The paths a tool's own download puts in its folder, each with what it is: the kept files, a bz2 tool's program and the files `runtime` places (`runtime.into` joined with each of `runtime.files`, `.` being the folder's top). */
function placedPaths(tool) {
  const places = keptFilePaths(tool).map((path) => ({ path, is: 'the path of a file the tool keeps (files[].to)', what: 'the kept file' }));
  if (typeof tool.output === 'string') places.push({ path: tool.output, is: 'the program the tool unpacks (output)', what: "the program's file" });
  const { runtime } = tool;
  if (isObject(runtime) && typeof runtime.into === 'string' && Array.isArray(runtime.files)) {
    places.push(...runtime.files.filter((file) => typeof file === 'string').map((file) => ({ path: runtime.into === '.' ? file : `${runtime.into}/${file}`, is: "a file the tool's runtime places (runtime.into with runtime.files)", what: 'the runtime file' })));
  }
  return places;
}

/**
 * The problem when `path` (the licence entry's `field`, `to` or `kept`) is the path of an earlier entry, its twin in another letter case, or a folder above or inside one: a file cannot also be a folder.
 * `others` are the paths it meets, each `{ path, what }` (`what` names it in the sentence: another licence text, the kept file, the program's file, the runtime file).
 * `same` finishes the sentence for the exact same path as another licence text.
 */
function licenceClash(at, field, path, others, same) {
  const head = `${at}.${field} ${JSON.stringify(path)}`;
  for (const other of others) {
    const met = `${other.what} ${JSON.stringify(other.path)}`;
    if (other.path === path) return `${head} ${same}`;
    if (folded(other.path) === folded(path)) return `${head} is the same file as ${met}, letter case aside: on Windows LICENSE and license are one file`;
    if (folded(path).startsWith(`${folded(other.path)}/`) || folded(other.path).startsWith(`${folded(path)}/`)) return `${head} is a folder above or inside ${met}: a file cannot also be a folder`;
  }
  return undefined;
}

/** The licence paths the earlier entries took, as `licenceClash` meets them. */
const takenPaths = (taken) => [...taken].map((path) => ({ path, what: 'another licence text' }));

/** Where a downloaded text lands: a safe relative path that no kept file, no unpacked program, no file `runtime` places and no other entry of the list takes (letter case aside). `taken` holds the paths the earlier entries took. */
function licenceToProblems(at, to, tool, taken) {
  if (!safeRelative(to)) return [`${at}.to ${JSON.stringify(to)} is not a safe relative path`];
  if (isMarkerName(to)) return [markerNamed(`${at}.to`)];
  const placed = placedPaths(tool);
  const owner = placed.find((place) => folded(place.path) === folded(to));
  const aside = owner?.path === to ? '' : ', letter case aside (on Windows LICENSE and license are one file)';
  const problem = owner === undefined ? licenceClash(at, 'to', to, [...takenPaths(taken), ...placed], 'is the path of another entry') : `${at}.to ${JSON.stringify(to)} is ${owner.is}${aside}`;
  taken.add(to);
  return problem === undefined ? [] : [problem];
}

/** A text the fetch downloads: https from a host on the list, its SHA-256 and size, where it lands and the day it was read. */
function licenceDownloadProblems(at, entry, tool, manifest, taken) {
  const problems = Object.keys(entry).filter((key) => !LICENCE_FIELDS.has(key)).map((key) => `${at}: ${key} is no field of a licence entry (a download has url, sha256, size, to and readOn; a kept file has kept alone)`);
  problems.push(...urlProblems(`${at}.url`, entry.url, manifest.allowedHosts));
  if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) problems.push(`${at}.sha256 is not 64 lower-case hex digits`);
  problems.push(...licenceSizeProblems(at, entry.size), ...licenceToProblems(at, entry.to, tool, taken));
  if (!DATE.test(entry.readOn ?? '')) problems.push(`${at}.readOn is a date (YYYY-MM-DD)`);
  return problems;
}

/** What the tool's own download holds: a file it keeps (`files[].to`), any safe path inside a folder kept whole (Hugin's installer), never a bz2 tool's (its one program). */
function licenceKeptProblems(at, kept, tool, taken) {
  const named = `${at}.kept ${JSON.stringify(kept)}`;
  if (!safeRelative(kept)) return [`${named} is not a safe relative path`];
  if (isMarkerName(kept)) return [markerNamed(`${at}.kept`)];
  const clash = licenceClash(at, 'kept', kept, takenPaths(taken), 'is named twice');
  taken.add(kept);
  if (clash !== undefined) return [clash];
  if (tool.kind === 'bz2') return [`${named}: a bz2 tool unpacks one program and keeps no other file`];
  if (tool.kind === 'msi-admin') return [];
  const keptFiles = keptFilePaths(tool);
  if (keptFiles.length === 0) return [`${named}: the tool keeps no files`];
  return keptFiles.includes(kept) ? [] : [`${named} is none of the files the tool keeps (${keptFiles.join(', ')})`];
}

/** One entry of `licenceFiles`: exactly one of a download and a kept file. */
function licenceEntryProblems(at, entry, tool, manifest, taken) {
  if (!isObject(entry)) return [`${at} is an object (a download or a kept file)`];
  if (entry.kept === undefined) return licenceDownloadProblems(at, entry, tool, manifest, taken);
  if (Object.keys(entry).length > 1) return [`${at}: an entry is a download (url, sha256, size, to and readOn) or a kept file (kept alone), not both`];
  return licenceKeptProblems(at, entry.kept, tool, taken);
}

/**
 * Where a tool's licence texts are in its folder, relative to it, in the manifest's order: each entry of `licenceFiles` gives its `to` (a text the fetch downloads) or its `kept` (a file its own
 * download holds); a deb set gives its folder of common texts. One list for the fetch, the installer's archives, the AppImage's layout check and the notices. A tool with no
 * `licenceFiles` (Node, a tool only the tests use) gives none, and a malformed entry is passed over (`manifestProblems` is what says so).
 */
export function licenceTextPaths(tool) {
  if (!isObject(tool)) return [];
  if (tool.kind === 'deb-set') return [COMMON_LICENCES];
  if (!Array.isArray(tool.licenceFiles)) return [];
  return tool.licenceFiles.flatMap((entry) => {
    const path = isObject(entry) ? (entry.kept ?? entry.to) : undefined;
    return typeof path === 'string' ? [path] : [];
  });
}

/** The licence texts of a deb set: its packages' copyright files (`keepCopyright`) and the common texts one part keeps. A set has no `licenceFiles`. */
function setLicenceProblems(label, tool) {
  const problems = [];
  if (tool.licenceFiles !== undefined) problems.push(`${label}: a deb set takes no licenceFiles (its texts are its packages' copyright files and the common licence texts one part keeps)`);
  const parts = Array.isArray(tool.parts) ? tool.parts : [];
  const keepsCommon = tool.keepCopyright === true && parts.some((part) => isObject(part) && Array.isArray(part.keep) && part.keep.includes(COMMON_LICENCES));
  if (tool.ships === true && !keepsCommon) problems.push(`${label} ships with no common licence texts: it keeps its copyright files and one part keeps ${COMMON_LICENCES}`);
  return problems;
}

/** The file name of a licence path: its last part. */
const fileNameOf = (to) => to.slice(to.lastIndexOf('/') + 1);

/**
 * The problems of two downloaded texts of one tool that share a file name (the last part of `to`, compared as Windows compares names) in different folders: `--from` reads each text as
 * `<tool>-<file name>`, so both would read one file of the user's. The same path is already named by the clash check, and a path that is not a string by its own sentence.
 */
function licenceNameProblems(label, entries) {
  const seen = new Map();
  return entries.flatMap((entry, i) => {
    if (!isObject(entry) || typeof entry.to !== 'string' || entry.url === undefined || !safeRelative(entry.to)) return [];
    const name = folded(fileNameOf(entry.to));
    const first = seen.get(name);
    if (first === undefined) seen.set(name, { i, to: entry.to });
    if (first === undefined || folded(first.to) === folded(entry.to)) return [];
    return [`${label}.licenceFiles[${i}].to ${JSON.stringify(entry.to)} has the file name ${JSON.stringify(fileNameOf(entry.to))}, as licenceFiles[${first.i}].to ${JSON.stringify(first.to)} has, letter case aside: --from reads each text as <tool>-<file name>, so the two would read one file; give the texts different file names`];
  });
}

/** The licence texts of a tool: every tool that ships has some, a download or a file its own download holds; a set has its packages' and the common ones instead. */
function licenceTextProblems(label, tool, manifest) {
  if (tool.kind === 'deb-set') return setLicenceProblems(label, tool);
  if (tool.licenceFiles === undefined) return tool.ships === true ? [`${label} ships with no licence text: give it licenceFiles (a text it downloads, or one its folder keeps)`] : [];
  if (!Array.isArray(tool.licenceFiles) || tool.licenceFiles.length === 0) return [`${label}.licenceFiles is a non-empty list`];
  const taken = new Set();
  return [...tool.licenceFiles.flatMap((entry, i) => licenceEntryProblems(`${label}.licenceFiles[${i}]`, entry, tool, manifest, taken)), ...licenceNameProblems(label, tool.licenceFiles)];
}

function toolProblems(label, tool, manifest, tools) {
  const problems = entryProblems(label, tool);
  if (typeof tool.ships !== 'boolean') problems.push(`${label}.ships is true or false`);
  if (tool.kind === 'deb-set') problems.push(...setProblems(label, tool, manifest));
  else if (KINDS.includes(tool.kind) && tool.kind !== 'pip-venv') problems.push(...downloadProblems(label, tool, manifest.allowedHosts));
  problems.push(...licenceTextProblems(label, tool, manifest), ...runtimeProblems(label, tool, tools));
  if (tool.kind === 'pip-venv') {
    if (!safeRelative(tool.requirements)) problems.push(`${label}.requirements ${JSON.stringify(tool.requirements)} is not a safe relative path`);
    if (!/^\d+\.\d+$/.test(tool.pythonMinimum ?? '')) problems.push(`${label}.pythonMinimum is major.minor`);
  }
  return problems;
}

/** Whether `value` is a plain object (not null, not a list). */
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The program of the Node entry of `key`, as the `to` of one of its files: the one `build:app --with-node` leaves in `<out>/node/` and the app starts. */
export const nodeProgramOf = (key) => (key.startsWith('win32-') ? 'node.exe' : 'bin/node');

/** The fields a tool has and Node, which is not one, must not: `ships`, `alsoChecks`, `runtime` and `licenceFiles`. */
function nodeRefusals(label, node) {
  const problems = [];
  if (node.licenceFiles !== undefined) problems.push(`${label}.licenceFiles is refused: Node keeps its own LICENSE with its program`);
  if (node.ships !== undefined) problems.push(`${label} is not a tool: it has no ships field`);
  if (node.alsoChecks !== undefined) problems.push(`${label}.alsoChecks is refused: the fetch checks the programs Node provides and nothing else`);
  if (node.runtime !== undefined) problems.push(`${label}.runtime is refused: Node is not a tool and carries or borrows nothing`);
  return problems;
}
/** The archive kind of the Node build nodejs.org publishes for `key`: a zip for Windows, a tar.gz (which the system's tar and gzip unpack) for Linux. */
export const nodeKindOf = (key) => (key.startsWith('win32-') ? 'zip' : 'tar.gz');

/**
 * The Node entry of a platform: a zip (Windows) or a tar.gz (Linux) from nodejs.org alone (not any host of the tools' list), providing the program `node` and nothing else, keeping
 * the program and Node's LICENSE. It is not a tool: it carries no `ships` field, and a tool of the same name, or one that provides `node`, is refused
 * (see `platformProblems`), so the entry cannot be taken for a tool nor a tool for the entry.
 */
function nodeProblems(key, node, manifest) {
  const label = `${key}/${NODE_NAME}`;
  const problems = entryProblems(label, node);
  if (node.kind !== nodeKindOf(key)) problems.push(`${label}.kind is ${nodeKindOf(key)} (the archive nodejs.org publishes for ${key})`);
  else problems.push(...downloadProblems(label, node, manifest.allowedHosts));
  let host;
  try {
    host = new URL(node.url).hostname;
  } catch {
    host = undefined;
  }
  if (host !== NODE_HOST) problems.push(`${label}.url: Node is fetched from ${NODE_HOST} only, not ${String(host)}`);
  if (node.provides?.length !== 1 || node.provides[0] !== NODE_NAME) problems.push(`${label}.provides is exactly ["${NODE_NAME}"]`);
  problems.push(...nodeRefusals(label, node));
  if (Array.isArray(node.files)) {
    for (const wanted of [nodeProgramOf(key), 'LICENSE']) {
      if (!node.files.some((file) => isObject(file) && file.to === wanted)) problems.push(`${label}.files keeps no ${wanted} (the program and Node's licence travel together)`);
    }
  }
  return problems;
}

/** The name rules of one tool: a plain folder name, and not Node's (Node is the platform's own entry, never a tool, and no tool may provide it). */
function toolNameProblems(key, name, tool) {
  const problems = TOOL_NAME.test(name) ? [] : [`tool name ${JSON.stringify(name)} is not a plain folder name`];
  if (name === NODE_NAME) problems.push(`${key}: a tool named ${NODE_NAME} is refused: Node is the platform's own ${NODE_NAME} entry, not a tool`);
  if (Array.isArray(tool.provides) && tool.provides.includes(NODE_NAME)) problems.push(`${key}/${name} provides ${NODE_NAME}: Node is not a tool and no tool may stand in for it`);
  return problems;
}

/** The tools of one platform key: each one's name and entry, and which program is provided by two. A tool that is not an object gives one sentence and nothing of it is read. */
function platformToolsProblems(key, platform, manifest) {
  const problems = [];
  const providedBy = new Map();
  for (const [name, tool] of Object.entries(platform.tools ?? {})) {
    if (!isObject(tool)) {
      problems.push(`${key}.tools.${name} is not an object`);
      continue;
    }
    problems.push(...toolNameProblems(key, name, tool), ...toolProblems(`${key}/${name}`, tool, manifest, platform.tools));
    for (const program of Array.isArray(tool.provides) ? tool.provides : []) {
      if (providedBy.has(program)) problems.push(`${key}: ${program} is provided by both ${providedBy.get(program)} and ${name}`);
      providedBy.set(program, name);
    }
  }
  return problems;
}

/** One platform key: its key, its Node and its tools. A platform or a tools map that is not an object gives one sentence. */
function platformProblems(key, platform, manifest) {
  const problems = KEY.test(key) ? [] : [`platform key ${JSON.stringify(key)} is not <win32|linux|darwin>-<x64|arm64>`];
  if (!isObject(platform)) return [...problems, `${key} is not an object (its node and its tools)`];
  if (platform.tools !== undefined && !isObject(platform.tools)) return [...problems, `${key}.tools is not an object (tool names to their entries)`];
  if (platform.node !== undefined) problems.push(...(isObject(platform.node) ? nodeProblems(key, platform.node, manifest) : [`${key}/${NODE_NAME} is an object (the Node entry), not ${JSON.stringify(platform.node)}`]));
  problems.push(...platformToolsProblems(key, platform, manifest));
  return problems;
}

/** Every rule the manifest breaks, as sentences; empty when it is sound. */
export function manifestProblems(manifest) {
  if (manifest?.schema !== 1) return ['the manifest is not schema 1'];
  const problems = ['allowedHosts', 'redirectHosts']
    .filter((field) => !Array.isArray(manifest[field]) || manifest[field].length === 0 || !manifest[field].every((h) => HOST.test(h)))
    .map((field) => `${field} is a non-empty list of host names (no scheme, no path)`);
  for (const [key, platform] of Object.entries(manifest.platforms ?? {})) problems.push(...platformProblems(key, platform, manifest));
  return problems;
}

/**
 * Where the pinned Node's major disagrees with `.node-version` (`text` is that file): every platform that pins a Node pins the same major, which
 * the Docker image (`node:24`) and the Jenkins agents run too.
 */
export function nodePinProblems(manifest, text) {
  const wanted = String(text ?? '').trim().replace(/^v/, '').split('.')[0];
  if (!/^\d+$/.test(wanted)) return ['.node-version holds no major version to compare Node with'];
  const problems = [];
  for (const [key, platform] of Object.entries(manifest.platforms ?? {})) {
    if (!isObject(platform.node)) continue;
    const major = String(platform.node.version ?? '').split('.')[0];
    if (major !== wanted) problems.push(`${key}'s Node is ${String(platform.node.version)} but .node-version says ${wanted}`);
  }
  return problems;
}

/** The Dockerfile ARG that holds the SHA-256 of the file a Linux entry downloads, per tool, before the architecture (`_AMD64`, `_ARM64`). */
const HASH_PINS = { dnglab: 'DNGLAB_SHA256', restic: 'RESTIC_SHA256' };
const ARCH_SUFFIX = { x64: 'AMD64', arm64: 'ARM64' };

/** Where a Linux entry's hash (the .deb of dnglab, the .bz2 of restic: the very files the image and the lane use) disagrees with the Dockerfile's ARG of its architecture. */
function hashPinProblems(key, platform, dockerfile) {
  const suffix = ARCH_SUFFIX[key.replace(/^linux-/, '')];
  if (!key.startsWith('linux-') || suffix === undefined) return [];
  const problems = [];
  for (const [name, prefix] of Object.entries(HASH_PINS)) {
    const tool = platform.tools?.[name];
    if (tool === undefined) continue;
    const arg = `${prefix}_${suffix}`;
    const pin = dockerfilePin(dockerfile, arg);
    if (pin === undefined) problems.push(`${name}: the Dockerfile has no ARG ${arg} to compare ${key}'s hash with`);
    else if (tool.sha256 !== pin) problems.push(`${name}: ${key} has SHA-256 ${String(tool.sha256).slice(0, 12)} but the Dockerfile's ${arg} is ${pin.slice(0, 12)}`);
  }
  return problems;
}

/** The Dockerfile ARG that holds the SHA-256 of the licence text the image downloads for a program: one text, the same on both architectures. */
const LICENCE_HASH_PINS = { rclone: 'RCLONE_LICENCE_SHA256', restic: 'RESTIC_LICENCE_SHA256', dnglab: 'DNGLAB_LICENCE_SHA256' };

/** The text of a Linux entry that the fetch downloads (the entry with a `url`; one that is kept in the program's own file has none), or undefined. */
const downloadedText = (tool) => (Array.isArray(tool.licenceFiles) ? tool.licenceFiles.find((entry) => isObject(entry) && entry.url !== undefined) : undefined);

/** Where a Linux entry's licence text (the very file the image downloads beside the program) has another hash than the Dockerfile's ARG. */
function licencePinProblems(key, platform, dockerfile) {
  if (!key.startsWith('linux-')) return [];
  const problems = [];
  for (const [name, arg] of Object.entries(LICENCE_HASH_PINS)) {
    const tool = platform.tools?.[name];
    if (tool === undefined) continue;
    const pin = dockerfilePin(dockerfile, arg);
    const text = downloadedText(tool);
    if (pin === undefined) problems.push(`${name}: the Dockerfile has no ARG ${arg} to compare ${key}'s licence text's hash with`);
    else if (text === undefined) problems.push(`${name}: ${key} downloads no licence text to compare with the Dockerfile's ${arg} (${pin.slice(0, 12)})`);
    else if (text.sha256 !== pin) problems.push(`${name}: ${key}'s licence text ${text.to} has SHA-256 ${String(text.sha256).slice(0, 12)} but the Dockerfile's ${arg} is ${pin.slice(0, 12)}`);
  }
  return problems;
}

/**
 * Where the manifest's versions disagree with their one source of truth: rclone, restic and dnglab with the Dockerfile's ARG lines, ascmhl
 * with the `ascmhl==` pin of its requirements file. Only the platform keys that list the tool are checked. The Linux keys' dnglab and restic
 * hashes are compared too: they are the files the image and the lane download, and so are the hashes of the licence texts the image downloads beside rclone, restic and dnglab.
 */
export function pinProblems(manifest, dockerfile, requirements) {
  const pins = {
    rclone: dockerfilePin(dockerfile, 'RCLONE_VERSION'),
    restic: dockerfilePin(dockerfile, 'RESTIC_VERSION'),
    dnglab: dockerfilePin(dockerfile, 'DNGLAB_VERSION'),
    ascmhl: ascmhlVersion(requirements),
  };
  const problems = [];
  for (const [key, platform] of Object.entries(manifest.platforms ?? {})) {
    for (const [name, pin] of Object.entries(pins)) {
      const tool = platform.tools?.[name];
      if (tool === undefined) continue;
      if (pin === undefined) problems.push(`${name}: the repo has no pin to compare ${key}'s ${tool.version} with`);
      else if (tool.version !== pin) problems.push(`${name}: ${key} says ${tool.version} but the pin is ${pin} (the Dockerfile, or scripts/ascmhl-requirements.txt for ascmhl)`);
    }
    problems.push(...hashPinProblems(key, platform, dockerfile), ...licencePinProblems(key, platform, dockerfile));
  }
  return problems;
}

/**
 * What the last run could not do, `{ tools: { <name>: { status, reason, at } } }`; `{ tools: {} }` when there is no file or it is not
 * readable (a state that cannot be read is no state: the gate then asks for the tool).
 */
export function readFetchState(platformDir, read = (f) => readFileSync(f, 'utf8')) {
  try {
    const state = JSON.parse(read(path.join(platformDir, STATE_FILE)));
    return state !== null && typeof state === 'object' && state.tools !== null && typeof state.tools === 'object' ? state : { tools: {} };
  } catch {
    return { tools: {} };
  }
}

/**
 * The programs the host check skips instead of asking for: every program of a tool the last run recorded as `not-unpacked` (Hugin's installer
 * that did not unpack), by name, with the reason. A program that is found is still checked: this only stands in for a missing one.
 */
export function unavailableOnHost(state, manifest, key) {
  const programs = new Map();
  for (const [name, entry] of Object.entries(state.tools ?? {})) {
    if (entry?.status !== 'not-unpacked') continue;
    for (const program of toolsOf(manifest, key)[name]?.provides ?? []) programs.set(program, `${name} did not unpack: ${entry.reason}`);
  }
  return programs;
}

/** The status of the tool `name` in the state, e.g. 'not-unpacked'; undefined when the last run recorded nothing for it. */
export const stateOf = (state, name) => state.tools?.[name]?.status;
