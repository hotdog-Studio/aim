// The runtime files an installer carries (Task w3vcrt, Jenkins build 13). Hugin's own installer merges Microsoft's Visual C++ runtime (two merge modules) into
// its MSI; `msiexec /a` copies an MSI's files into folders under TARGETDIR, a merge module's into a system-folder directory of that image, and `unpackMsi`
// (scripts/tools-fetch.mjs) keeps only the product folder. A fresh Windows has none of those four DLLs, so Hugin's programs did not start there (0xC0000135).
// This module is what keeps them: the manifest NAMES the files (`runtime` of the tool: `into`, `files`, `name`, `licenceUrl`, `note`), and `keepRuntime` finds each by
// exact name (any case, no link followed, the product folder not searched) in the unpacked image, takes only an x64 PE file, and copies it into the product folder
// where Windows' loader looks first. It decides nothing it cannot: none found, or candidates that differ in bytes, is a refusal whose words name the file and list
// what the image holds, so the first real run says the layout even when it fails.
import { copyFile, lstat, mkdir, readdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { machineOf, PeError, withFileSource } from './pe-needs.mjs';
import { plain } from './plain-text.mjs';
import { hashFile } from './tools-download.mjs';

/** How deep under the unpacked image a file is looked for: the root search's own bound. */
const MAX_DEPTH = 6;
const LISTED_FOLDERS = 12;
const LISTED_NAMES = 8;
/** What a record says of a file that was already beside the programs. */
export const ALREADY_THERE = 'beside the programs already (left alone)';

const slash = (p) => p.split(path.sep).join('/');
/** A path or name out of the image, shown on one line without the control characters somebody else's folder may hold. */
const shown = (rel) => plain(rel);
const short = (sha256) => sha256.slice(0, 12);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Every regular file under `base` outside the folder `skip`, to MAX_DEPTH levels, no link followed: `[{ rel, name, file }]`, sorted by `rel`. */
export async function filesOutside(base, skip) {
  const found = [];
  const walk = async (dir, depth) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isFile()) found.push({ rel: slash(path.relative(base, file)), name: entry.name, file });
      else if (entry.isDirectory() && depth < MAX_DEPTH && path.resolve(file) !== path.resolve(skip)) await walk(file, depth + 1); // NOSONAR S9382: depth first
    }
  };
  await walk(base, 0);
  return found.toSorted((a, b) => a.rel.localeCompare(b.rel));
}

/** The machine of the PE image at `file` as a word, or `not a PE image`. */
async function machineWord(file) {
  try {
    return await withFileSource(file, machineOf);
  } catch (e) {
    if (e instanceof PeError) return 'not a PE image';
    throw e;
  }
}

/** Where the `.dll` files outside the product folder are, grouped by folder, for the message of a refusal. */
function dllListing(files) {
  const dlls = files.filter((f) => f.name.toLowerCase().endsWith('.dll'));
  if (dlls.length === 0) return undefined;
  const byFolder = new Map();
  for (const { rel, name } of dlls) {
    const folder = shown(rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : './');
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), shown(name)]);
  }
  const folders = [...byFolder].toSorted(([a], [b]) => a.localeCompare(b));
  const lines = folders.slice(0, LISTED_FOLDERS).map(([folder, names]) => {
    const sorted = names.toSorted((a, b) => a.localeCompare(b));
    const more = sorted.length > LISTED_NAMES ? `, and ${sorted.length - LISTED_NAMES} more` : '';
    return `${folder} (${plural(names.length, 'file', 'files')}): ${sorted.slice(0, LISTED_NAMES).join(', ')}${more}`;
  });
  const rest = folders.length > LISTED_FOLDERS ? `; and ${folders.length - LISTED_FOLDERS} more folders` : '';
  return `${lines.join('; ')}${rest}`;
}

/** What the image holds, for the refusal: the `.dll` files outside the product folder, or (none) the top of the image. */
async function holdings(files, target, topNames) {
  const listing = dllListing(files);
  return listing === undefined ? `no file named *.dll outside the product folder; the installer holds: ${await topNames(target)}` : `files named *.dll outside the product folder: ${listing}`;
}

/**
 * The one file to keep for `name`: `{ file }` (the first of the x64 candidates, which all have the same bytes) or `{ reason }`. A candidate that is not x64 is said
 * in the reason of a refusal and never taken; candidates of different bytes are refused.
 */
async function chooseFile(name, candidates, context) {
  const probed = [];
  for (const candidate of candidates) probed.push({ ...candidate, machine: await machineWord(candidate.file) }); // NOSONAR S9382: a handful of files, one after the other
  const x64 = [];
  for (const candidate of probed.filter((c) => c.machine === 'x64')) x64.push({ ...candidate, sha256: await hashFile(candidate.file) }); // NOSONAR S9382: see above
  const distinct = new Set(x64.map((c) => c.sha256));
  if (x64.length > 0 && distinct.size === 1) return { file: x64[0], from: x64[0].rel };
  const where = context.where;
  if (distinct.size > 1) {
    const list = x64.map((c) => `${shown(c.rel)} sha256 ${short(c.sha256)}`).join(', ');
    return { reason: `${context.name}: ${name} is in the installer ${x64.length} times with different bytes (${list}): which one the tool needs is not known` };
  }
  const seen = probed.map((c) => shown(c.rel) + (c.machine === 'not a PE image' ? ' is not a PE image' : ' is ' + c.machine));
  const said = seen.length === 0 ? '' : `; of that name it holds: ${seen.join('; ')}`;
  return { reason: `${context.name}: no x64 ${name} outside the product folder (${where}) of the unpacked installer${said}; ${await holdings(context.files, context.target, context.topNames)}` };
}

/**
 * The first link (a symbolic link or a junction, which `lstat` reports as one) on the way from `target` down to `into`: every folder between them, the product folder
 * and each component of `into` that exists. So the module copies nothing through a link whatever its caller checked before (the caller measures the tree first, which
 * refuses one, but a module that copies must not rely on it). Undefined when the way is plain; a component that does not exist yet is made by the caller, inside `root`.
 */
export async function firstLink(target, root, into) {
  const steps = [...path.relative(target, root).split(path.sep), ...path.relative(root, into).split(path.sep)].filter((part) => part !== '');
  let at = target;
  for (const part of steps) {
    at = path.join(at, part);
    try {
      if ((await lstat(at)).isSymbolicLink()) return at; // NOSONAR S9382: a short walk down one path, in order
    } catch (e) {
      if (e?.code === 'ENOENT') return undefined;
      throw e;
    }
  }
  return undefined;
}

/**
 * The files already in `dir` by lower-case name. A file that is already there is checked for existence and recorded with its hash, not compared with anything (as the
 * programs are not): it is what the product folder shipped. A hard link in the image is taken as the regular file it is, read only; the installer's copy mode cannot make one.
 */
async function entriesOf(dir) {
  const here = new Map();
  for (const entry of await readdir(dir, { withFileTypes: true })) if (entry.isFile()) here.set(entry.name.toLowerCase(), entry.name);
  return here;
}

/** The sentence the fetch prints, once, for what it kept. */
function keptLine({ toolName, runtime, kept, left }) {
  const files = kept.map((k) => `${k.name} (${shown(k.from)}, ${k.size} bytes, sha256 ${short(k.sha256)})`).join(', ');
  const alone = left.length === 0 ? '' : `; left alone because the product folder already holds it: ${left.join(', ')}`;
  const head = kept.length === 0
    ? `${toolName}: the product folder already holds every file of ${runtime.name}`
    : `${toolName}: kept ${plural(kept.length, 'file', 'files')} of ${runtime.name} from the installer into ${runtime.into}: ${files}`;
  return `${head}${alone}; they are Microsoft's, not the project's: licence ${runtime.licenceUrl}`;
}

/**
 * Finds each file `runtime.files` names in the unpacked image `target` outside the product folder `root` and copies it into `root/<into>`. Resolves with
 * `{ ok: true, records, line }` (`records`, in the manifest's order: `{ name, from, size, sha256 }`, for the marker; `line`: what to print) or `{ ok: false, reason }`.
 * Nothing is copied unless every file was decided. `topNames(dir)` lists the top of the image for a refusal.
 */
export async function keepRuntime({ target, root, runtime, toolName, topNames }) {
  const into = runtime.into === '.' ? root : path.join(root, ...runtime.into.split('/'));
  if (path.relative(root, into).startsWith('..') || path.isAbsolute(path.relative(root, into))) return { ok: false, reason: `${runtime.name}: ${runtime.into} is outside the product folder` };
  if (path.resolve(root) === path.resolve(target)) return { ok: false, reason: `${runtime.name}: the product folder is the whole unpacked installer, so there is nothing outside it to keep these files from` };
  const linked = await firstLink(target, root, into);
  if (linked !== undefined) return { ok: false, reason: `${runtime.name}: ${shown(slash(path.relative(target, linked)))} is a link (a junction or a symbolic link): refused, nothing is copied through it` };
  await mkdir(into, { recursive: true });
  const files = await filesOutside(target, root);
  const here = await entriesOf(into);
  const where = slash(path.relative(target, root)) || '.';
  const records = [];
  const copies = [];
  const left = [];
  for (const name of runtime.files) {
    const existing = here.get(name.toLowerCase());
    if (existing !== undefined) {
      const present = path.join(into, existing);
      records.push({ name, from: ALREADY_THERE, size: (await stat(present)).size, sha256: await hashFile(present) }); // NOSONAR S9382: a handful of files, one after the other
      left.push(name);
      continue;
    }
    const candidates = files.filter((f) => f.name.toLowerCase() === name.toLowerCase());
    const chosen = await chooseFile(name, candidates, { name: runtime.name, where, files, target, topNames }); // NOSONAR S9382: see above
    if (chosen.reason !== undefined) return { ok: false, reason: chosen.reason };
    records.push({ name, from: chosen.from, size: (await stat(chosen.file.file)).size, sha256: chosen.file.sha256 }); // NOSONAR S9382: see above
    copies.push({ from: chosen.file.file, to: path.join(into, name) });
  }
  for (const { from, to } of copies) await copyFile(from, to, constants.COPYFILE_EXCL); // NOSONAR S9382: a handful of files, one after the other
  const kept = records.filter((r) => r.from !== ALREADY_THERE);
  return { ok: true, records, line: keptLine({ toolName, runtime, kept, left }) };
}

/**
 * Why a folder that already holds an installer tool is not current for its manifest `runtime` entry, or undefined: its marker must name every file (a folder fetched
 * before the manifest named any has no `runtime` in its marker), and every file must still be beside the programs.
 */
export function runtimeGap(folder, marker, runtime, exists) {
  if (runtime === undefined) return undefined;
  const named = new Set((Array.isArray(marker.runtime) ? marker.runtime : []).map((r) => String(r?.name).toLowerCase()));
  const unnamed = runtime.files.filter((f) => !named.has(f.toLowerCase()));
  if (unnamed.length === runtime.files.length) return `was fetched before AIM kept the ${runtime.name} files: its marker names none of ${runtime.files.join(', ')}`;
  if (unnamed.length > 0) return `was fetched before AIM kept all of the ${runtime.name} files: its marker does not name ${unnamed.join(', ')}`;
  const lost = runtime.files.filter((f) => !exists(path.join(folder, ...(runtime.into === '.' ? [] : runtime.into.split('/')), f)));
  if (lost.length === 0) return undefined;
  const pronoun = lost.length === 1 ? 'it' : 'them';
  return `lacks ${lost.join(', ')} beside its programs although its marker says it kept ${pronoun}`;
}
