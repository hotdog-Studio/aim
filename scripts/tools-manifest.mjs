// The tools manifest (Task W3-fetch, D75): scripts/tools-manifest.json says, per platform-arch key and per tool, what `corepack pnpm
// tools:fetch` downloads, how it is checked and unpacked and where the files land. This module loads it, refuses a manifest that breaks a
// rule (the command runs `manifestProblems` before it touches the network; scripts/tools-manifest.test.mjs pins every rule), says where
// the fetched tools live and reads the small state files the command leaves there.
//
//   vendor/tools/<platform>-<arch>/<tool>/...        one folder per tool; the worker's resolver reads it as a bundled place (apps/worker/src/tools.ts)
//   vendor/tools/<platform>-<arch>/<tool>/.aim-tool.json     what was fetched (written last: its presence means the tool is complete)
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
const HOST = /^[a-z0-9]+(?:\.[a-z0-9]+)+$/;
/** A Windows device name (`NUL`, `com1.txt`): a file by that name cannot be made or removed the ordinary way on older Windows. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;

/** `<platform>-<arch>`, the key of a manifest and the name of a folder under `vendor/tools`. */
export const platformKey = (platform, arch) => `${platform}-${arch}`;

/** The manifest on disk (or `text`), parsed. Throws when it is not JSON. */
export function loadManifest(file = MANIFEST_FILE, read = (f) => readFileSync(f, 'utf8')) {
  return JSON.parse(read(file));
}

/** The tools of one platform key, `{}` when the manifest has none for it. */
export const toolsOf = (manifest, key) => manifest.platforms?.[key]?.tools ?? {};

/** The folder of the fetched tools for `key` under the repo at `root`. */
export const vendorToolsDir = (root, key) => path.join(root, VENDOR_TOOLS, key);

/**
 * Whether `p` is a relative path made of plain forward-slash segments: no empty, `.` or `..` segment, no drive or stream colon, no
 * backslash, no control character, no segment that ends in a dot or a space (Windows strips those) or is a Windows device name.
 */
export function safeRelative(p) {
  if (typeof p !== 'string' || p === '' || p.startsWith('/')) return false;
  // eslint-disable-next-line no-control-regex -- a control character in a path is exactly what is refused
  if (/[\\:\u0000-\u001f]/.test(p)) return false;
  return p.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..' && !/[. ]$/.test(segment) && !DEVICE_NAME.test(segment));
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
  if (typeof tool.ships !== 'boolean') problems.push(`${label}.ships is true or false`);
  if (!Array.isArray(tool.provides) || tool.provides.length === 0 || !tool.provides.every((p) => PROGRAM.test(p))) problems.push(`${label}.provides is a non-empty list of program names`);
  if (typeof tool.builtBy?.name !== 'string' || typeof tool.builtBy.thirdParty !== 'boolean') problems.push(`${label}.builtBy needs a name and thirdParty (true or false)`);
  else problems.push(...urlProblems(`${label}.builtBy.url`, tool.builtBy.url));
  if (!DATE.test(tool.readOn ?? '')) problems.push(`${label}.readOn is a date (YYYY-MM-DD)`);
  if (tool.alsoChecks !== undefined) problems.push(...alsoChecksProblems(label, tool));
  return problems;
}

function toolProblems(label, tool, manifest) {
  const problems = descriptionProblems(label, tool);
  problems.push(...urlProblems(`${label}.sourceUrl`, tool.sourceUrl));
  if (!Array.isArray(tool.sources) || tool.sources.length === 0) problems.push(`${label}.sources lists the pages the values were read from`);
  else problems.push(...tool.sources.flatMap((source) => urlProblems(`${label}.sources`, source)));
  if (tool.kind === 'zip' || tool.kind === 'msi-admin') problems.push(...downloadProblems(label, tool, manifest.allowedHosts));
  if (tool.kind === 'pip-venv') {
    if (!safeRelative(tool.requirements)) problems.push(`${label}.requirements ${JSON.stringify(tool.requirements)} is not a safe relative path`);
    if (!/^\d+\.\d+$/.test(tool.pythonMinimum ?? '')) problems.push(`${label}.pythonMinimum is major.minor`);
  }
  return problems;
}

/** The tools of one platform key, and which program is provided by two. */
function platformProblems(key, platform, manifest) {
  const problems = KEY.test(key) ? [] : [`platform key ${JSON.stringify(key)} is not <win32|linux|darwin>-<x64|arm64>`];
  const providedBy = new Map();
  for (const [name, tool] of Object.entries(platform.tools ?? {})) {
    if (!TOOL_NAME.test(name)) problems.push(`tool name ${JSON.stringify(name)} is not a plain folder name`);
    problems.push(...toolProblems(`${key}/${name}`, tool, manifest));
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
