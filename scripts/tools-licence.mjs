// The licence texts of a fetched tool, as the fetch and the builds read them.
//
// Every program AIM ships carries its licence text: the manifest names each one (`licenceFiles`: a text the fetch downloads, or a file the tool's own download holds; a set of Debian packages
// carries its packages' copyright files and the common texts they point to). This file holds what is asked of a tool's folder:
//   - `licenceGap`        what a fetched folder lacks of them (a kept file that is gone, a downloaded text that is gone or is not the one the manifest pins), for the fetch's "is it in place";
//   - `missingTexts`      the texts a folder lacks, for the builds that refuse a program without its text (the installer's archives, the AppImage's layout check);
//   - `pointerProblems`   after a set is merged: every text in /usr/share/common-licenses that a kept copyright file names must be carried by the set.
// Nothing here downloads or writes a file.
import { readdirSync, lstatSync, readFileSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { hashFile } from './tools-download.mjs';
import { licenceTextPaths, MARKER } from './tools-manifest.mjs';

/** The place of the common licence texts in a set's folder (what Debian's `base-files` carries and the copyright files of its packages point to). */
const COMMON_LICENCES = ['usr', 'share', 'common-licenses'];

/** The lstat of `file`, or undefined when there is nothing there. */
function statOf(file) {
  try {
    return lstatSync(file);
  } catch {
    return undefined;
  }
}

/** Whether `file` is a plain file (a link and a folder are not). */
export const isPlainFile = (file) => statOf(file)?.isFile() === true;

/** Whether `dir` is a folder that holds at least one plain file (a link is none: a text is the file itself). */
function holdsPlainFile(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isFile());
  } catch {
    return false;
  }
}

/**
 * The names of the packages of a set whose own copyright file stayed, as the marker in `folder` lists them (`parts[].copyright`), or undefined when the folder has no marker that can be read or its marker has no
 * `parts` list. A name that is a path (not one folder name) is left out: it names no package.
 */
export function copyrightPackages(folder) {
  let parts;
  try {
    parts = JSON.parse(readFileSync(path.join(folder, MARKER), 'utf8'))?.parts;
  } catch {
    return undefined;
  }
  if (!Array.isArray(parts)) return undefined;
  return parts.filter((part) => part?.copyright === true && typeof part.name === 'string' && part.name !== '' && path.basename(part.name) === part.name && part.name !== '..').map((part) => part.name);
}

/** Where the text `text` (a path of the manifest, `/`-separated) is in `folder`. */
export const placeOf = (folder, text) => path.join(folder, ...text.split('/'));

/**
 * What a set's folder lacks of its texts: its folder of common texts holds no plain file, and then, for each package whose own copyright file stayed (the marker in the folder says which),
 * that file is not a plain file at `usr/share/doc/<package>/copyright` (`part` names the package). A folder with no marker that lists packages gives one gap for the marker: the copyright files it
 * must hold are then not known.
 */
function setTextGaps(folder) {
  const common = holdsPlainFile(placeOf(folder, COMMON_LICENCES.join('/'))) ? [] : [{ path: COMMON_LICENCES.join('/'), problem: 'holds no plain file' }];
  const packages = copyrightPackages(folder);
  if (packages === undefined) return [...common, { path: MARKER, problem: 'is missing or lists no packages' }];
  const copyrights = packages.flatMap((part) => {
    const text = `usr/share/doc/${part}/copyright`;
    const stats = statOf(placeOf(folder, text));
    if (stats === undefined) return [{ path: text, problem: 'is missing', part }];
    return stats.isFile() ? [] : [{ path: text, problem: 'is not a plain file', part }];
  });
  return [...common, ...copyrights];
}

/**
 * The texts of `tool` that `folder` (the tool's folder, absolute) lacks: `[{ path, problem, part? }]`, in the manifest's order, `problem` being `is missing`, `is not a plain file` (a folder or a link
 * where a text goes) or, for a set, `holds no plain file` (its folder of common texts is not there or has no text in it); a set's copyright files come after (`part`: the package), and its marker is
 * a gap of its own when it cannot say which they are (`setTextGaps`).
 */
export function missingTexts(folder, tool) {
  if (tool.kind === 'deb-set') return setTextGaps(folder);
  return licenceTextPaths(tool).flatMap((text) => {
    const stats = statOf(placeOf(folder, text));
    if (stats === undefined) return [{ path: text, problem: 'is missing' }];
    return stats.isFile() ? [] : [{ path: text, problem: 'is not a plain file' }];
  });
}

/** The entries of a tool's `licenceFiles` that the fetch downloads (the others, `kept`, are files of the tool's own download). */
export const downloadedTexts = (tool) => (Array.isArray(tool.licenceFiles) ? tool.licenceFiles.filter((entry) => entry?.url !== undefined) : []);

/** The paths of a tool's `licenceFiles` that its own download holds. */
export const keptTexts = (tool) => (Array.isArray(tool.licenceFiles) ? tool.licenceFiles.filter((entry) => typeof entry?.kept === 'string').map((entry) => entry.kept) : []);

/** Whether the downloaded text `entry` is not in `folder` as the manifest pins it: not there, not a plain file, or another SHA-256. */
async function differs(folder, entry) {
  const file = placeOf(folder, entry.to);
  const stats = statOf(file);
  return stats === undefined || !stats.isFile() || (await hashFile(file)) !== entry.sha256;
}

/**
 * What the folder of a tool that is already there lacks of its licence texts: `{ kept, texts }`. `kept`: the paths of files its own download holds that are gone or not plain files (or, for a
 * set, its folder of common texts when it holds none), which the fetch cannot add without fetching the program again. `texts`: the entries the fetch downloads that are missing from the folder or
 * differ from the manifest's SHA-256, which it can add on their own.
 */
export async function licenceGap(folder, tool) {
  const kept = tool.kind === 'deb-set' ? missingTexts(folder, tool) : keptTexts(tool).filter((text) => statOf(placeOf(folder, text))?.isFile() !== true).map((text) => ({ path: text }));
  const checked = await Promise.all(downloadedTexts(tool).map(async (entry) => ((await differs(folder, entry)) ? [entry] : [])));
  return { kept: kept.map((entry) => entry.path), texts: checked.flat() };
}

/** `{ path, sha256 }` of each text of `tool` that its folder holds, in the manifest's order: what the marker lists. A text that is not there is not listed (the fetch has checked them before). */
export async function licenceRecords(folder, tool) {
  const entries = Array.isArray(tool.licenceFiles) ? tool.licenceFiles : [];
  return await Promise.all(entries.map(async (entry) => {
    const text = entry.kept ?? entry.to;
    return { path: text, sha256: entry.sha256 ?? (await hashFile(placeOf(folder, text))) };
  }));
}

// ── a set's pointers to the common texts ─────────────────────────────────────────────────────────────────────────────

/** A mention of a common licence text in a copyright file: the path, then the name (a letter or digit, then letters, digits, `.`, `+` or `-`). */
const POINTER = /\/usr\/share\/common-licenses\/([A-Za-z0-9][A-Za-z0-9.+-]*)/g;

/** The names of the common texts that `copyright` points to, each once, in the order they first appear; a dot that ends a sentence is not part of the name. */
function namesIn(copyright) {
  const found = new Set();
  for (const match of copyright.matchAll(POINTER)) {
    let end = match[1].length;
    while (match[1][end - 1] === '.') end -= 1;
    found.add(match[1].slice(0, end));
  }
  return [...found];
}

/** Whether `real` (a real path) is inside `root` (a real path). */
function isInside(root, real) {
  const relative = path.relative(root, real);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Whether the set carries the common text `name`: a plain file of `usr/share/common-licenses`, or a link there that resolves to a plain file inside the folder. */
async function carries(stage, root, name) {
  try {
    const real = await realpath(placeOf(stage, `${COMMON_LICENCES.join('/')}/${name}`));
    return isInside(root, real) && (await stat(real)).isFile();
  } catch {
    return false;
  }
}

/** The copyright file `stage` holds for package `name`, as text, or undefined when it holds none that can be read. */
async function copyrightOf(stage, name) {
  try {
    return await readFile(placeOf(stage, `usr/share/doc/${name}/copyright`), 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * The problems of a merged set (`stage`, its folder; `set`, its name): for each package of `packages` (those whose copyright file stayed) and each common text that file points to
 * (`/usr/share/common-licenses/<name>`), the sentence that says the set does not carry it, in the order of the packages and of the first mention. An empty list when every pointer leads to a text.
 */
export async function pointerProblems({ set, stage, packages }) {
  const root = await realpath(stage);
  const perPackage = await Promise.all(packages.map(async (name) => {
    const copyright = await copyrightOf(stage, name);
    if (copyright === undefined) return [];
    const absent = await Promise.all(namesIn(copyright).map(async (text) => ((await carries(stage, root, text)) ? [] : [text])));
    return absent.flat().map((text) => `${set}: ${name}'s copyright file points to /${COMMON_LICENCES.join('/')}/${text}, which the set does not carry`);
  }));
  return perPackage.flat();
}
