// The tools manifest (Task W3-fetch, D75): scripts/tools-manifest.json says, per platform-arch key and per tool, what `corepack pnpm
// tools:fetch` downloads, how it is checked and unpacked and where the files land. This module loads it, refuses a manifest that breaks a
// rule (the command runs `manifestProblems` before it touches the network; scripts/tools-manifest.test.mjs pins every rule), says where
// the fetched tools live and reads the small state files the command leaves there.
//
//   vendor/tools/<platform>-<arch>/<tool>/...        one folder per tool; the worker's resolver reads it as a bundled place (apps/worker/src/tools.ts)
//   vendor/tools/<platform>-<arch>/<tool>/.aim-tool.json     what was fetched (written last: its presence means the tool is complete)
//   vendor/tools/<platform>-<arch>/node/...          AIM's own Node (design 6.1, D106): fetched the same way, but NOT a tool (see `nodeOf`)
//   vendor/tools/<platform>-<arch>/.fetch-state.json         what the last run could not do (Hugin's MSI did not unpack)
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { ascmhlVersion, dockerfilePin } from './lane-tools.mjs';

export const MANIFEST_FILE = path.join(import.meta.dirname, 'tools-manifest.json');
/** The folder under the repo root (git ignores it) that holds the fetched tools. */
export const VENDOR_TOOLS = path.join('vendor', 'tools');
/** The file inside a tool's folder that says what was fetched; written last. */
export const MARKER = '.aim-tool.json';
/** The file inside the platform's folder that says what the last run could not do. */
export const STATE_FILE = '.fetch-state.json';
export const KINDS = ['zip', 'msi-admin', 'pip-venv'];

const KEY = /^(?:win32|linux|darwin)-(?:x64|arm64)$/;
const TOOL_NAME = /^[a-z][a-z0-9-]*$/;
const PROGRAM = /^[\w-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FILE_NAME = /^\w[\w.-]*$/;
/** A runtime file the fetch keeps from an installer: a plain name ending in `.dll`, no separator, no `..`. */
const RUNTIME_FILE = /^\w[\w.-]*\.dll$/i;
const HOST = /^[a-z0-9]+(?:\.[a-z0-9]+)+$/;
/** A Windows device name (`NUL`, `com1.txt`, and since Windows 11 `COM¹` to `COM³` and `LPT¹` to `LPT³` too): a file by that name cannot be made or removed the ordinary way. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[\d\u00b9\u00b2\u00b3]|lpt[\d\u00b9\u00b2\u00b3])(?:\..*)?$/i;
/** The longest a file or folder name may be on Windows (a name is cut off there; a longer one is a mistake or an attack). */
const MAX_NAME = 255;

/** `<platform>-<arch>`, the key of a manifest and the name of a folder under `vendor/tools`. */
export const platformKey = (platform, arch) => `${platform}-${arch}`;

/** The manifest on disk (or `text`), parsed. Throws when it is not JSON. */
export function loadManifest(file = MANIFEST_FILE, read = (f) => readFileSync(f, 'utf8')) {
  return JSON.parse(read(file));
}

/** The tools of one platform key, `{}` when the manifest has none for it. */
export const toolsOf = (manifest, key) => manifest.platforms?.[key]?.tools ?? {};

/**
 * The Node of one platform key (`platforms[key].node`), or undefined. It is the program the desktop app starts AIM's server with (design 6.1,
 * D106), fetched like a tool but NOT one: it is not in `tools`, so `toolsOf`, the worker's resolver, the tools report and the `tools/` folder of a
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

function urlProblems(label, value, allowedHosts) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return [`${label}: ${String(value)} is not a URL`];
  }
  if (url.protocol !== 'https:') return [`${label}: ${value} is not https`];
  if (url.username !== '' || url.password !== '') return [`${label}: ${value} carries credentials`];
  if (allowedHosts !== undefined && !allowedHosts.some((suffix) => hostMatches(url.hostname, suffix))) {
    return [`${label}: host ${url.hostname} is not on the allow-list (${allowedHosts.join(', ')})`];
  }
  return [];
}

function fileEntryProblems(label, file) {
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

/** Which files a zip takes, and where they land. */
function zipFilesProblems(label, tool) {
  if (!Array.isArray(tool.files) || tool.files.length === 0) return [`${label}.files is a non-empty list`];
  const problems = tool.files.flatMap((file, i) => fileEntryProblems(`${label}.files[${i}]`, file));
  const targets = tool.files.map((f) => f.to);
  if (new Set(targets).size !== targets.length) problems.push(`${label}.files lands two files at one path`);
  return problems;
}

function downloadProblems(label, tool, hosts) {
  const problems = urlProblems(`${label}.url`, tool.url, hosts);
  if (typeof tool.file !== 'string' || !FILE_NAME.test(tool.file)) problems.push(`${label}.file ${JSON.stringify(tool.file)} is not a plain file name`);
  if (typeof tool.sha256 !== 'string' || !SHA256.test(tool.sha256)) problems.push(`${label}.sha256 is not 64 lower-case hex digits`);
  problems.push(...limitProblems(label, tool));
  if (tool.kind === 'zip') problems.push(...zipFilesProblems(label, tool));
  else if (!safeRelative(tool.root?.containing)) problems.push(`${label}.root.containing ${JSON.stringify(tool.root?.containing)} is not a safe relative path`);
  return problems;
}

/** `alsoChecks`: programs the command verifies after an unpack although the gate has no probe for them (nona, which hugin_executor starts). */
function alsoChecksProblems(label, tool) {
  if (!Array.isArray(tool.alsoChecks) || !tool.alsoChecks.every((p) => PROGRAM.test(p))) return [`${label}.alsoChecks is a list of program names`];
  const repeated = tool.alsoChecks.filter((p) => (tool.provides ?? []).includes(p));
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
  const { runtime } = entry;
  if (!isObject(runtime)) return [`${label}.runtime is an object (into, files, name, licenceUrl, note), not ${JSON.stringify(runtime)}`];
  if (entry.kind === 'msi-admin') {
    return runtime.fromTool === undefined ? runtimeCommonProblems(label, runtime) : [`${label}.runtime: an installer carries its files, it borrows none (no fromTool)`];
  }
  if (entry.kind !== 'zip') return [`${label}.runtime is only for kind msi-admin or a zip that borrows (fromTool)`];
  if (runtime.fromTool === undefined) return [`${label}.runtime: the installer form is only for kind msi-admin; a zip borrows its files (fromTool)`];
  return [...runtimeCommonProblems(label, runtime), ...borrowProblems(label, runtime, tools)];
}

function toolProblems(label, tool, manifest, tools) {
  const problems = entryProblems(label, tool);
  if (typeof tool.ships !== 'boolean') problems.push(`${label}.ships is true or false`);
  if (tool.kind === 'zip' || tool.kind === 'msi-admin') problems.push(...downloadProblems(label, tool, manifest.allowedHosts));
  problems.push(...runtimeProblems(label, tool, tools));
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

/** The fields a tool has and Node, which is not one, must not: `ships`, `alsoChecks` and `runtime`. */
function nodeRefusals(label, node) {
  const problems = [];
  if (node.ships !== undefined) problems.push(`${label} is not a tool: it has no ships field`);
  if (node.alsoChecks !== undefined) problems.push(`${label}.alsoChecks is refused: the fetch checks the programs Node provides and nothing else`);
  if (node.runtime !== undefined) problems.push(`${label}.runtime is refused: Node is not a tool and carries or borrows nothing`);
  return problems;
}

/**
 * The Node entry of a platform: a zip from nodejs.org alone (not any host of the tools' list), providing the program `node` and nothing else, keeping
 * the program and Node's LICENSE. It is not a tool: it carries no `ships` field, and a tool of the same name, or one that provides `node`, is refused
 * (see `platformProblems`), so the entry cannot be taken for a tool nor a tool for the entry.
 */
function nodeProblems(key, node, manifest) {
  const label = `${key}/${NODE_NAME}`;
  const problems = entryProblems(label, node);
  if (node.kind !== 'zip') problems.push(`${label}.kind is zip (the only archive kind of Node's Windows build)`);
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
      if (!node.files.some((file) => file.to === wanted)) problems.push(`${label}.files keeps no ${wanted} (the program and Node's licence travel together)`);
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

/** The tools of one platform key, which program is provided by two, and its Node. */
function platformProblems(key, platform, manifest) {
  const problems = KEY.test(key) ? [] : [`platform key ${JSON.stringify(key)} is not <win32|linux|darwin>-<x64|arm64>`];
  const providedBy = new Map();
  if (platform.node !== undefined) problems.push(...(isObject(platform.node) ? nodeProblems(key, platform.node, manifest) : [`${key}/${NODE_NAME} is an object (the Node entry), not ${JSON.stringify(platform.node)}`]));
  for (const [name, tool] of Object.entries(platform.tools ?? {})) {
    problems.push(...toolNameProblems(key, name, tool), ...toolProblems(`${key}/${name}`, tool, manifest, platform.tools));
    for (const program of Array.isArray(tool.provides) ? tool.provides : []) {
      if (providedBy.has(program)) problems.push(`${key}: ${program} is provided by both ${providedBy.get(program)} and ${name}`);
      providedBy.set(program, name);
    }
  }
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

/**
 * Where the manifest's versions disagree with their one source of truth: rclone, restic and dnglab with the Dockerfile's ARG lines, ascmhl
 * with the `ascmhl==` pin of its requirements file. Only the platform keys that list the tool are checked.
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
