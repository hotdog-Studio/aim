#!/usr/bin/env node
// `corepack pnpm tools:fetch`: ONE command fetches the external programs AIM runs (ffmpeg and ffprobe, rclone,
// restic, dnglab, ascmhl for the tests, and Hugin) into AIM's own folder, pinned and hash-checked, and AIM finds them there: no manual checklist, no
// PATH change, no administrator rights.
//
//   corepack pnpm tools:fetch                         everything the manifest lists for this machine: the zip tools, then ascmhl, then Hugin LAST
//   corepack pnpm tools:fetch --only=ffmpeg,rclone    only those
//   corepack pnpm tools:fetch --skip=hugin            all but those (Hugin is the one tool that is not merely unpacked: see below)
//   corepack pnpm tools:fetch --only=node             only AIM's own Node (the program the desktop app starts the server with; see below)
//   corepack pnpm tools:fetch --from=<folder>         use archives already downloaded to <folder> (same hash check; for a machine behind a proxy)
//   corepack pnpm tools:fetch --to=<folder>           put the platform's tools in <folder> (what AIM_BUNDLED_TOOLS_DIR names: the `win32-x64` folder) instead of vendor/tools/<platform>-<arch>
//   corepack pnpm tools:fetch --dry-run               say what it would fetch, from where and how large; touch nothing
//   corepack pnpm tools:fetch --replace               a folder that is there and different (another version, a part that changed, a program gone) is removed and fetched again, not left alone: only a build that owns its folder passes it
//   corepack pnpm tools:fetch --python=<python.exe>   the Python for ascmhl, when PATH has none
//
// Every program carries its licence text. After a tool's program is in place and before its marker, each text the manifest names (`licenceFiles`) is fetched with the program's own checks (the same host
// lists and tries, a cap of a licence text, the size and SHA-256 of the manifest) into the tool's folder, or, when the tool's own download holds it, found there; the marker lists them. A set of Debian
// packages carries the common texts its packages' copyright files point to (the part with `keep`), and fails when a copyright file points to one the set does not carry. A folder fetched before the
// texts, whose program is in place, gets only its texts, through a temporary folder (the program is not downloaded again), and its marker is rewritten with the list; a text its own download held that is gone
// makes the folder "different", as a missing program does.
//
// Node is fetched by this command too, with the same checks, into `<platform folder>/node/` (a program, the licence, the marker). It is
// NOT a tool: the manifest keeps it beside `tools`, the worker's resolver and the tools report never learn of it, and `build:app --with-node` is what copies it
// into a build folder (`<out>/node/`).
//
// Where: `vendor/tools/<platform>-<arch>/<tool>/...` in the checkout (git ignores it; apps/worker/src/tools.ts reads it as the bundled place and
// scripts/build-app.mjs copies it into a build folder). What it will not do: edit PATH or the registry itself, ask for administrator rights, start a
// program it downloaded, overwrite or delete a tool that is already there (but for `--replace`, which removes a different folder of a tool of the manifest and nothing else), follow a redirect to http, trust a file before its SHA-256 matched, or
// unpack bytes other than the ones it hashed (the archive is read once, into memory, and checked and unpacked from that buffer).
//
// Two programs it starts that are not under its control, said plainly: the system's Python runs pip for ascmhl (`--require-hashes
// --only-binary=:all:` on the repo's hashed requirements, `--isolated --no-cache-dir`, in an environment the command builds: every PIP_ variable removed and
// PIP_CONFIG_FILE at Python's null device, which makes pip load no configuration file at all; whatever index it is pointed at, a file whose hash is not in the
// requirements is refused);
// and for Hugin, Windows' own installer (msiexec /a, its copy-the-files mode) runs the Hugin project's MSI. Hugin is the one tool that is not merely
// unpacked: an installer can run steps of its own with the user's rights (the same trust as installing Hugin), and what the mode writes outside the
// folder it is given (registry, installer logs) is not known. So it comes last, the command says what it is about to run just before it does, `--skip`
// leaves it out, the timeout ends the whole process tree it started (not the Windows Installer service, a system service), and the size caps
// are checked after msiexec has finished (they do not bound the disk during the run).
// A download (a single archive, or one package of a set) is tried again, up to three times in all (5 s, then 20 s before the next), when it failed by a network error, the
// downloader's own time-outs or an HTTP 5xx or 429; never for another 4xx, a refusal, a cap, or a size or hash that does not match. The packages of a set already merged stay.
// Exit code 0 only when every requested tool is in place; 1 when one is not (or a second run holds the lock); 2 for a bad command line.
//
// Everything that touches the system is injected (`deps`: the download, the process runners, the clock, the sleeper), so scripts/tools-fetch.test.mjs
// drives it against stand-in archives served from 127.0.0.1 and a fake msiexec and pip. `main` wires the real ones.
import { createHash, randomBytes } from 'node:crypto';
import console from 'node:console';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { pathToFileURL, URL } from 'node:url';
import { programNeeds, programsOf, toolNeeds, toolNeedsMessage } from './pe-needs.mjs';
import { downloadFile, downloadWithRetry, hashFile, loadVerified } from './tools-download.mjs';
import { archiveIdentity, LICENCE_MAX_BYTES, loadManifest, manifestProblems, MARKER, NODE_NAME, nodeOf, platformKey, programPlaces, readFetchState, STATE_FILE, stateOf, toolsOf, vendorToolsDir } from './tools-manifest.mjs';
import { createdAt, readWindows } from './test-processes.mjs';
import { endProcessTree, runInstaller, runProgram, systemDirectory } from './tools-run.mjs';
import { borrowedNames, borrowPass, comesLaterLine } from './tools-borrow.mjs';
import { downloadedTexts, isPlainFile, keptTexts, licenceGap, licenceRecords, placeOf, pointerProblems } from './tools-licence.mjs';
import { keepRuntime, runtimeGap } from './tools-runtime.mjs';
import { printable } from './printable.mjs';
import { programNamesIn, programNamesLine, setProgramNames, setProgramProblems } from './tools-set-programs.mjs';
import { createSetUnpacker, resolveSystemTools, systemToolProblem, unpackBz2, unpackMembers } from './tools-unpack.mjs';
import { unzipFiles } from './tools-zip.mjs';

const ROOT = path.join(import.meta.dirname, '..');
/** Marks a temporary folder as this command's own: only such a folder is ever removed as a leftover. */
export const TEMP_SENTINEL = '.aim-fetch-temp';
/**
 * The file BESIDE an ascmhl environment folder that says this command was still building it. It cannot live inside the environment: `python -m venv
 * --clear` empties that folder (verified with the system Python), and the environment cannot be built under a temporary name and renamed into place
 * either, because pip's launchers (and pyvenv.cfg's scripts) embed the environment's own path.
 */
export const buildingMarker = (envDir) => `${envDir}.building`;
const TEMP_PREFIX = '.tmp-';
/** A leftover temporary folder older than this is removed (the run that made it was killed); a younger one may be another run's, and stays. */
export const STALE_MS = 60 * 60_000;
export const MSIEXEC_TIMEOUT_MS = 10 * 60_000;
export const PIP_TIMEOUT_MS = 15 * 60_000;
const RENAME_RETRIES = 10;
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** msiexec's own wording for "this needs elevation" (ERROR_ELEVATION_REQUIRED, ERROR_INSTALL_PACKAGE_REJECTED... by code). */
const NEEDS_ADMIN = new Map([[740, 'it needs administrator rights'], [1925, 'it needs administrator rights'], [1730, 'it needs administrator rights'], [1625, 'a policy of this machine forbids it']]);

const megabytes = (bytes) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** Whether `p` is an existing file. */
const isFile = (p) => existsSync(p) && statSync(p).isFile();

// ── small file-system helpers ────────────────────────────────────────────────────────────────────────────────────────

/**
 * The programs of `provides` that are not in `dir` or `dir/bin` (or in `places`, relative to `dir`: a set's PATH entries, Debian's `usr/bin`) as `<name>.exe` (`<name>` off Windows).
 * A program that is there must be a file (a folder called `rclone` is not rclone).
 */
export function missingPrograms(dir, provides, platform, places = ['.', 'bin']) {
  const suffix = platform === 'win32' ? '.exe' : '';
  return provides.filter((name) => !places.some((place) => isFile(path.join(dir, place, name + suffix))));
}

/**
 * The programs of `provides` that are there (see `missingPrograms`) but that the system will not run: off Windows a program with no execute bit (the resolver asks X_OK, so a member
 * packed without the bit must fail the fetch and not the resolver later). On Windows nothing is asked: a file is run by its name. `access` is the test seam that answers for the bit.
 */
export function unrunnablePrograms(dir, provides, platform, places = ['.', 'bin'], access = accessSync) {
  if (platform === 'win32') return [];
  const runs = (file) => {
    try {
      access(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  return provides.filter((name) => {
    const found = places.map((place) => path.join(dir, place, name)).find((file) => isFile(file));
    return found !== undefined && !runs(found);
  });
}

/**
 * Renames `from` to `to` (which must not exist), trying again when Windows says the file is busy (an antivirus scan or an indexer holds a
 * freshly written executable): up to 10 attempts with waits that grow from 0.3 s to 1.5 s, about 11 s in all. `renameFn` is the test seam.
 */
export async function renameInto(from, to, sleep = sleepMs, renameFn = rename) {
  if (existsSync(to)) throw new Error(`${to} appeared while the tool was being fetched: it is left alone and nothing was put in its place`);
  return await renameRetrying(from, to, sleep, renameFn);
}

/** `renameInto` without the refusal of an existing `to`: a file moved over the one it replaces (a marker rewritten), with the same retries for a busy file. */
async function renameRetrying(from, to, sleep, renameFn) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await renameFn(from, to); // NOSONAR S9382: the retry is sequential on purpose
    } catch (e) {
      if (attempt >= RENAME_RETRIES || !RETRY_CODES.has(e?.code)) throw e;
      await sleep(Math.min(300 * attempt, 1500)); // NOSONAR S9382: backoff between attempts
    }
  }
}

/** Removes a folder the command made, trying again for busy files; a folder that will not go is said, never a failure of a tool that is in place. */
async function removeQuietly(dir, deps) {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
  } catch (e) {
    deps.progress(`could not remove ${dir} (${e instanceof Error ? e.message : String(e)}): delete it yourself`);
  }
}

/** Counts the entries and bytes under `dir` and refuses a link, a junction or any cap that is passed. Returns `{ entries, bytes }`. */
export async function measureTree(dir, limits) {
  let entries = 0;
  let bytes = 0;
  const walk = async (current) => {
    for (const name of await readdir(current)) {
      const entry = path.join(current, name);
      const stats = await lstat(entry); // NOSONAR S9382: the caps are checked in order
      entries += 1;
      if (stats.isSymbolicLink()) throw new Error(`${entry} is a link: refused`);
      if (entries > limits.maxEntries) throw new Error(`the unpacked tree holds more than ${limits.maxEntries} entries: refused`);
      if (stats.isDirectory()) await walk(entry); // NOSONAR S9382: depth first
      else bytes += stats.size;
      if (bytes > limits.maxUnpackedBytes) throw new Error(`the unpacked tree is more than ${limits.maxUnpackedBytes} bytes: refused`);
    }
  };
  await walk(dir);
  return { entries, bytes };
}

/** Writes `value` as JSON to `file` through a temporary name, so a reader never sees half of it. `write` is the test seam for the file write. */
export async function writeJson(file, value, write = writeFile) {
  const part = `${file}.${randomBytes(4).toString('hex')}.part`;
  try {
    await write(part, `${JSON.stringify(value, null, 2)}\n`);
    await rename(part, file);
  } catch (e) {
    await rm(part, { force: true }); // the write failed half way (a full disk) or the rename failed (a file that is read only or held by a scan): no half-written file stays beside it
    throw e;
  }
}

async function readMarker(folder) {
  try {
    return JSON.parse(await readFile(path.join(folder, MARKER), 'utf8'));
  } catch {
    return undefined;
  }
}

/** Whether the marker of a set lists exactly the parts the manifest lists, each with its hash (the identity says so too; this names a part that differs). */
const sameParts = (marker, tool) => tool.kind !== 'deb-set' || (Array.isArray(marker.parts) && marker.parts.length === tool.parts.length && tool.parts.every((part) => marker.parts.some((made) => made.name === part.name && made.sha256 === part.sha256)));

/**
 * Why a marker is not the one this tool's manifest entry would write (its version and its archive's identity: the archive's hash, or for a set the identity of its parts
 * and each part's hash), or undefined when it is.
 */
function identityGap(marker, name, tool) {
  const identity = archiveIdentity(tool);
  const wanted = `${name} ${tool.version} (${String(identity ?? '').slice(0, 12)}...)`;
  if (marker === undefined) return `has no marker of this command, not ${wanted}`;
  if (marker.tool === name && marker.version === tool.version && marker.sha256 === identity && sameParts(marker, tool)) return undefined;
  return `holds ${marker.tool ?? '?'} ${marker.version ?? '?'} (${String(marker.sha256 ?? '').slice(0, 12)}...), not ${wanted}`;
}

/** What a folder that is already there is: `in-place` (the marker names this tool's version and identity, every program is there and so is every licence text), `texts` (only downloaded texts are missing) or `different`. */
async function stateOfFolder(folder, name, tool, platform) {
  const marker = await readMarker(folder);
  const different = identityGap(marker, name, tool);
  if (different !== undefined) return { state: 'different', why: different };
  const missing = missingPrograms(folder, tool.provides, platform, programPlaces(tool));
  if (missing.length > 0) return { state: 'different', why: `lacks ${missing.join(', ')} although its marker says it is complete` };
  const unrunnable = unrunnablePrograms(folder, tool.provides, platform, programPlaces(tool));
  if (unrunnable.length > 0) return { state: 'different', why: `has ${unrunnable.join(', ')} without an execute bit although its marker says it is complete` };
  // A borrower's file is the last pass's business (scripts/tools-borrow.mjs), not part of its folder's identity; an installer's own kept files are.
  const gap = tool.runtime?.fromTool === undefined ? runtimeGap(folder, marker, tool.runtime, existsSync) : undefined;
  if (gap !== undefined) return { state: 'different', why: gap };
  return await textsState(folder, tool);
}

/**
 * What a folder whose program is in place holds of the tool's licence texts: `in-place`; `different` when a text its own download held is gone (a program is, as a missing program is); or `texts`
 * when only texts the fetch downloads are missing or are not the manifest's (`texts` names them): a folder fetched before the texts, which gets them without its program being fetched again.
 */
async function textsState(folder, tool) {
  const gap = await licenceGap(folder, tool);
  if (gap.kept.length > 0) return { state: 'different', why: `lacks its licence text ${gap.kept.join(', ')} although its marker says it is complete` };
  if (gap.texts.length === 0) return { state: 'in-place' };
  return { state: 'texts', texts: gap.texts, why: `lacks its licence text ${gap.texts.map((entry) => entry.to).join(', ')} (it is added without fetching the program again)` };
}

const refusedMessage = (folder, why) => `${folder} is there and ${why}; it is left alone (delete that folder yourself to fetch again)`;

// ── the temporary folder ─────────────────────────────────────────────────────────────────────────────────────────────

/** A new temporary folder of this command beside the tools, marked as its own; nothing in it is ever visible to the tool lookup (the files are one folder down). */
async function makeTemp(platformDir, name) {
  const dir = path.join(platformDir, `${TEMP_PREFIX}${name}-${randomBytes(4).toString('hex')}`);
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o700); // until a file is moved and its mode set, what a package carried (a setuid or world-writable file) is here: nobody else may enter
  await writeFile(path.join(dir, TEMP_SENTINEL), 'temporary folder of tools:fetch; safe to delete\n');
  return dir;
}

/**
 * Leftover temporary folders (a run that was killed): one that carries this command's sentinel, is a real folder and is older than
 * STALE_MS is removed; a younger one is reported and left. Returns the lines to print.
 */
export async function cleanLeftovers(platformDir, now, remove = (dir) => rm(dir, { recursive: true, force: true })) {
  const lines = [];
  let names;
  try {
    names = await readdir(platformDir);
  } catch {
    return lines;
  }
  for (const name of names.filter((n) => n.startsWith(TEMP_PREFIX))) {
    const dir = path.join(platformDir, name);
    try {
      const stats = await lstat(dir); // NOSONAR S9382: a handful of folders, one after the other
      if (!stats.isDirectory() || stats.isSymbolicLink() || !existsSync(path.join(dir, TEMP_SENTINEL))) continue;
      if (now() - stats.mtimeMs >= STALE_MS) {
        await remove(dir); // NOSONAR S9382: see above
        lines.push(`removed ${dir} (left by a run that did not finish)`);
      } else {
        lines.push(`${dir} was left by a run that ended less than an hour ago; it goes on a later run (delete it yourself to free the space now)`);
      }
    } catch (e) {
      lines.push(`could not look at ${dir}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return lines;
}

// ── zip, and the msi administrative install ──────────────────────────────────────────────────────────────────────────

/** Why `p` cannot be handed to msiexec as a property value (it parses `TARGETDIR=<value>` itself): a space, a quote or a semicolon, else undefined. */
export const msiPathProblem = (p) => (/[\s";]/.test(p) ? `the path ${p} holds a space, quote or semicolon, which msiexec's property syntax cannot take` : undefined);

/** The first folder under `base` (to `maxDepth` levels, no link followed) that holds `relative` as a file, or undefined; more than one is an error. */
async function findRootContaining(base, relative, maxDepth = 6) {
  const hits = [];
  const walk = async (dir, depth) => {
    const names = await readdir(dir, { withFileTypes: true });
    if (names.some((n) => n.isDirectory() && n.name.toLowerCase() === relative.split('/')[0].toLowerCase()) && existsSync(path.join(dir, ...relative.split('/')))) hits.push(dir);
    if (depth >= maxDepth) return;
    for (const entry of names) if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(path.join(dir, entry.name), depth + 1); // NOSONAR S9382: depth first
  };
  await walk(base, 0);
  if (hits.length > 1) throw new Error(`the unpacked installer has ${hits.length} folders with ${relative} (${hits.join(', ')}): which is Hugin's is not known`);
  return hits[0];
}

/** A few names at the top of `dir`, for the message that says what an unexpected layout held. */
async function topNames(dir) {
  const names = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    names.push(entry.name + (entry.isDirectory() ? '/' : ''));
    if (entry.isDirectory()) for (const inner of (await readdir(path.join(dir, entry.name))).slice(0, 6)) names.push(`${entry.name}/${inner}`); // NOSONAR S9382: a short listing
    if (names.length >= 30) break;
  }
  return names.slice(0, 30).join(', ');
}

/** Tells the user, in plain words and just before it happens, what is about to run. */
function announceInstaller({ name, tool, msiexec, target, deps }) {
  deps.log(`About to unpack ${name} ${tool.version}: Windows' own installer (${msiexec}) will run on ${tool.file} (built by ${tool.builtBy.name}; its SHA-256 matched the manifest) in its copy-the-files mode (/a), into ${target}, a folder inside this checkout.`);
  deps.log(`An installer can run steps of its own with your rights; that is the same trust as installing ${name} yourself, and what the mode writes outside that folder is not known. The command ends it after ${MSIEXEC_TIMEOUT_MS / 60_000} minutes. To leave it out: corepack pnpm tools:fetch --skip=${name}`);
}

/** What a finished-or-failed installer run means: `undefined` when it worked, else the reason it did not unpack. */
async function installerFailure(outcome, target) {
  if (outcome.error !== undefined && outcome.error !== null) {
    if (outcome.error.code !== 'ETIMEDOUT') return `msiexec could not be started (${outcome.error.message})`;
    let removed = 'the unpack folder was removed';
    try {
      await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
    } catch (e) {
      removed = `the unpack folder could not be removed (${e instanceof Error ? e.message : String(e)}): delete it yourself`;
    }
    return `msiexec did not finish within ${MSIEXEC_TIMEOUT_MS / 60_000} minutes: the installer process the command started and its children were ended (the Windows Installer service, which msiexec may have asked to do part of the work, is a system service and was not touched); ${removed}`;
  }
  if (outcome.status === 0 || outcome.status === 3010) return undefined;
  const why = NEEDS_ADMIN.get(outcome.status);
  const note = why === undefined ? '' : ` (${why})`;
  return `msiexec ended with code ${outcome.status}${note}`;
}

/**
 * Hugin's MSI through Windows' own installer in its administrative mode (`msiexec /a`: its copy-the-files mode, into TARGETDIR). This is the one tool
 * that is not merely unpacked: an installer can run steps of its own (custom actions of its admin sequence) with the user's rights, and what the mode writes
 * outside TARGETDIR (registry, installer logs) is not known. So the command says what it is about to run (`announceInstaller`), starts msiexec by the path
 * under the system directory the process loader reports, from `copy` (a file in the command's own temp folder, re-hashed right before it starts), ends the
 * whole process tree on the timeout, and checks the size and count caps AFTER it has finished (they do not bound the disk during the run).
 * Returns `{ ok: true, root }` (the folder to keep) or `{ ok: false, reason, log? }`; what the MSI or msiexec does is "did not unpack", never a throw.
 * A copy that is not the verified file any more throws (a failed tool).
 */
export async function unpackMsi({ copy, sha256, tmp, tool, name, deps, platform }) {
  if (platform !== 'win32') return { ok: false, reason: 'an MSI is the Windows Installer format and can only be unpacked on Windows' };
  const systemDir = deps.systemDirectory?.();
  if (systemDir === undefined) return { ok: false, reason: "could not establish the Windows directory from the process loader (no environment variable is trusted for it): the installer was not started" };
  const target = path.join(tmp, 'msi-stage');
  const problem = msiPathProblem(target) ?? msiPathProblem(copy);
  if (problem !== undefined) return { ok: false, reason: `${problem}; move the checkout to a path without one` };
  const msiexec = path.win32.join(systemDir, 'msiexec.exe');
  await mkdir(target, { recursive: true });
  const log = path.join(tmp, 'msi.log');
  announceInstaller({ name, tool, msiexec, target, deps });
  await deps.hooks?.stage?.(name, 'installer-copied', { file: copy });
  if ((await hashFile(copy)) !== sha256) throw new Error(`the installer file ${copy} changed after it was verified: the installer was not started`);
  const outcome = await deps.runInstaller(msiexec, ['/a', copy, '/qn', `TARGETDIR=${target}`, '/L*V', log], { timeout: MSIEXEC_TIMEOUT_MS });
  const failure = await installerFailure(outcome, target);
  if (failure !== undefined) return { ok: false, reason: failure, log };
  return await productOf({ target, tool, name, deps });
}

/** After msiexec: the caps, the folder that holds the programs, and the runtime files that go beside them. `{ ok: true, root, runtime? }` or `{ ok: false, reason }`. */
async function productOf({ target, tool, name, deps }) {
  try {
    await measureTree(target, tool.limits);
    const root = await findRootContaining(target, tool.root.containing);
    if (root === undefined) return { ok: false, reason: `msiexec finished but no folder holds ${tool.root.containing}; the installer holds: ${await topNames(target)}` };
    return await withRuntime({ target, root, tool, name, deps });
  } catch (e) {
    return { ok: false, reason: `${e instanceof Error ? e.message : String(e)} (the caps are checked after msiexec has finished)` };
  }
}

/**
 * The runtime files the tool's manifest names (`runtime`, scripts/tools-runtime.mjs: Hugin's installer carries Microsoft's Visual C++ runtime outside the product
 * folder) are found in the unpacked image and copied beside the programs, before the product folder is moved. Returns `{ ok: true, root, runtime }` (`runtime`:
 * what the marker records, undefined when the tool names none) or `{ ok: false, reason }`.
 */
async function withRuntime({ target, root, tool, name, deps }) {
  if (tool.runtime === undefined) return { ok: true, root };
  let kept;
  try {
    kept = await keepRuntime({ target, root, runtime: tool.runtime, toolName: name, topNames });
  } catch (e) {
    return { ok: false, reason: `${tool.runtime.name} could not be kept from the installer: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!kept.ok) return { ok: false, reason: kept.reason };
  deps.log(kept.line);
  return { ok: true, root, runtime: kept.records };
}

// ── one tool ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The result of one tool: `status` is fetched, skipped, refused, failed or not-unpacked. */
const result = (name, status, message, extra = {}) => ({ name, status, message, ...extra });

/** Says that the installation reached `stage`, for a test that ends the process there or changes a file (never anything else). */
const at = (deps, name, stage, info) => deps.hooks?.stage?.(name, stage, info);

/**
 * The archive for `tool`, as the verified BYTES: read once from the file `--from` points at (the user's file is never changed or deleted) or from a
 * fresh download into `tmp`, size and SHA-256 checked on those bytes. Everything after this uses the buffer, never the path again.
 */
async function obtainArchive({ name, tool, tmp, from, deps, manifest }) {
  if (from !== undefined) {
    const file = path.join(from, tool.file);
    if (!existsSync(file)) throw new Error(`${tool.file} is not in ${from} (the manifest wants exactly that file name; it comes from ${tool.url})`);
    const loaded = await loadVerified(file, tool, { maxBytes: tool.maxBytes, keep: true });
    await at(deps, name, 'verified', { file });
    return { file, ...loaded, source: 'a file given with --from' };
  }
  const file = path.join(tmp, tool.file);
  const host = new URL(tool.url).hostname;
  const sizeNote = tool.size === null ? '' : ` (${megabytes(tool.size)})`;
  deps.progress(`  downloading ${tool.file}${sizeNote} from ${host} ...`);
  const options = { url: tool.url, dest: file, allowedHosts: manifest.allowedHosts, redirectHosts: manifest.redirectHosts, maxBytes: tool.maxBytes, expectedSize: tool.size ?? undefined, request: deps.request, timers: deps.timers };
  await downloadWithRetry({ download: deps.download, options, label: tool.file, sleep: deps.sleep, progress: deps.progress }); // each download, a set's part too, is tried up to three times
  await at(deps, name, 'downloaded', { file });
  const loaded = await loadVerified(file, tool, { maxBytes: tool.maxBytes });
  await at(deps, name, 'verified', { file });
  return { file, ...loaded, source: host };
}

/**
 * What the marker of a fetched tool says (written last: its presence means the tool is complete): the tool, its version and kind, `sha256` (the archive's hash, or a set's identity: a hash over
 * its sorted part hashes), where it came from, how many bytes were downloaded, when, the files and (a tool with `licenceFiles`) its licence texts, `[{ path, sha256 }]`. `made.extra` adds what only some have: an installer tool's `runtime` (the files kept from the installer), and a set's `parts` (each package's name, version, file, hash,
 * size and whether its copyright file stayed) and `run` (the library path and PATH entries, relative to the tool's folder, and the environment entries, that the worker adds to the tool's spawn: tools-manifest.json; written as the manifest has them, a `${dir}` in an environment value unexpanded, because the worker expands it).
 */
const markerOf = (name, tool, made, at) => ({ schema: 1, tool: name, version: tool.version, kind: tool.kind, sha256: archiveIdentity(tool), sourceUrl: tool.url, archiveBytes: made.archiveBytes, fetchedAt: at, files: made.files, ...(made.licenceFiles === undefined ? {} : { licenceFiles: made.licenceFiles }), ...made.extra });

/** What a tar, a .deb or a bz2 needs of the system, and what each kind does with the verified bytes: the unpackers of scripts/tools-unpack.mjs, with the fetch's own process runner. */
const unpackers = {
  zip: ({ archive, tool, stage }) => unzipFiles(archive.buffer, tool.files, stage, tool.limits),
  'tar.gz': (a) => unpackMembers(membersOf(a)),
  'tar.xz': (a) => unpackMembers(membersOf(a)),
  deb: (a) => unpackMembers(membersOf(a)),
  bz2: ({ archive, tool, tmp, stage, deps }) => unpackBz2({ buffer: archive.buffer, sha256: archive.sha256, file: tool.file, output: tool.output, limits: tool.limits, tmp, stage, tools: deps.systemTools ?? {}, run: deps.run }),
};

/** The arguments of `unpackMembers` for the archive of one tool. */
const membersOf = ({ archive, tool, tmp, stage, deps }) => ({ kind: tool.kind, buffer: archive.buffer, sha256: archive.sha256, file: tool.file, files: tool.files, limits: tool.limits, tmp, stage, tools: deps.systemTools ?? {}, run: deps.run });

/** Unpacks the verified bytes of `tool` into `stage`: a zip, a tar, a .deb or a bz2 by its manifest, an MSI through Windows' installer. Returns `{ files }` or `{ failure }` for an MSI that did not unpack. */
async function unpackInto(ctx, archive, tmp, stage) {
  const { name, tool, deps, platform } = ctx;
  const unpack = unpackers[tool.kind];
  if (unpack !== undefined) return { files: (await unpack({ archive, tool, tmp, stage, deps })).files };
  const copy = path.join(tmp, `verified-${tool.file}`);
  await writeFile(copy, archive.buffer, { flag: 'wx' }); // the installer needs a path: a copy of the verified bytes in the command's own folder
  const msi = await unpackMsi({ copy, sha256: archive.sha256, tmp, tool, name, deps, platform });
  if (!msi.ok) return { failure: msi };
  await renameInto(msi.root, stage, deps.sleep);
  return { files: [{ to: '.', size: (await measureTree(stage, tool.limits)).bytes }], runtime: msi.runtime };
}

/**
 * What the unpacked programs need (scripts/pe-needs.mjs): each program of the tool must find every load-time DLL beside itself or among Windows' own, never
 * "wherever this PC happens to have it" (Hugin on a fresh Windows 11). Returns the sentence that says what is missing, or undefined when
 * nothing is. Windows programs only. A tool that borrows a runtime file (`runtime.fromTool`) is not failed for the borrowed names here: they are placed by the last pass, and said.
 */
async function programGap(ctx, stage) {
  const { name, tool, deps, platform } = ctx;
  if (platform !== 'win32') return undefined;
  const { failing, waived } = await toolNeeds(stage, tool, deps.programNeeds ?? programNeeds, { waive: borrowedNames(tool) });
  if (waived.length > 0) deps.progress(comesLaterLine(name, tool, [...new Set(waived.flatMap((w) => w.dlls.map((d) => d.toLowerCase())))]));
  return failing.length === 0 ? undefined : toolNeedsMessage(name, failing);
}

/** What one archive made: the files, the bytes downloaded, where from, and how to say how much there is. */
async function buildFromArchive(ctx, tmp, stage) {
  const archive = await obtainArchive({ name: ctx.name, tool: ctx.tool, tmp, from: ctx.from, deps: ctx.deps, manifest: ctx.manifest });
  const unpacked = await unpackInto(ctx, archive, tmp, stage);
  if (unpacked.failure !== undefined) return { failure: unpacked.failure };
  const count = unpacked.files.length;
  return { files: unpacked.files, archiveBytes: archive.bytes, source: archive.source, extra: unpacked.runtime === undefined ? {} : { runtime: unpacked.runtime }, amount: `${count} file${count === 1 ? '' : 's'}` };
}

/**
 * After a set is unpacked: says in one line the names its program folders (`run.path`) hold, and refuses the set when one of them is the name of a program another tool of the
 * key provides or of a system program the worker asks for by name (the resolver searches those folders before PATH for any name). Returns the names, for the marker.
 */
async function refuseReservedNames({ name, tool, deps, all }, stage) {
  const byFolder = await setProgramNames(stage, programPlaces(tool)); // every folder the resolver searches for this tool, from the one function both sides use
  deps.progress(programNamesLine(name, byFolder));
  const problems = setProgramProblems(name, byFolder, all ?? {});
  if (problems.length > 0) throw new Error(problems.join('; '));
  return programNamesIn(byFolder);
}

/** What a set made: each package is fetched, verified and merged in turn (so only one is in memory), and the marker records the packages and the run settings. */
async function buildFromParts(ctx, tmp, stage) {
  const { name, tool, deps } = ctx;
  const set = createSetUnpacker({ tool, tmp, stage, tools: deps.systemTools ?? {}, run: deps.run });
  const parts = [];
  let archiveBytes = 0;
  for (const part of tool.parts) {
    const archive = await obtainArchive({ name, tool: { ...part, maxBytes: tool.maxBytes }, tmp, from: ctx.from, deps, manifest: ctx.manifest }); // NOSONAR S9382: one package after the other, so the output and the disk use stay readable
    parts.push(await set.add(part, archive.buffer)); // NOSONAR S9382: see above
    archiveBytes += archive.bytes;
    if (ctx.from === undefined) await rm(archive.file, { force: true }); // NOSONAR S9382: a downloaded package is not kept once it is merged (a file given with --from is never touched)
  }
  const done = await set.finish();
  const programNames = await refuseReservedNames(ctx, stage);
  const pointers = await pointerProblems({ set: name, stage, packages: parts.filter((part) => part.copyright).map((part) => part.name) }); // the common texts the kept copyright files point to must be in the set
  if (pointers.length > 0) throw new Error(pointers.join('; '));
  const files = [{ to: '.', size: done.keptBytes, entries: done.kept }];
  if (done.dangling.length > 0) deps.progress(danglingLine(name, done.dangling));
  return { files, archiveBytes, source: ctx.from === undefined ? new URL(tool.parts[0].url).hostname : 'a folder given with --from', extra: { parts, run: tool.run, programNames, danglingLinks: done.dangling.length }, amount: `${parts.length} packages, ${done.kept} files and links` };
}

/** The line that names the links of a set that lead to nothing (they are left as they are), with the package each came from. */
export const danglingLine = (name, dangling) => {
  const one = dangling.length === 1;
  const shown = dangling.slice(0, 10).map((d) => `${printable(d.at)} (${printable(d.part)})`).join(', ');
  return `  ${name}: ${dangling.length} link${one ? ' leads' : 's lead'} to nothing in the unpacked set and ${one ? 'is' : 'are'} left as ${one ? 'it is' : 'they are'}: ${shown}${dangling.length > 10 ? ', ...' : ''}`;
};

/**
 * After an unpack: every program the tool provides (and what only has to be there) must be in the stage and, off Windows, executable. Resolves with the "did not unpack" result of an MSI
 * that lacks one, undefined when all is well, and throws for the others (the manifest and the archive disagree: a program the archive does not hold, or holds without an execute bit).
 */
async function refuseBadPrograms(ctx, stage) {
  const { name, tool, platformDir, platform } = ctx;
  const programs = programsOf(tool);
  const missing = missingPrograms(stage, programs, platform, programPlaces(tool));
  if (missing.length > 0) {
    if (tool.kind === 'msi-admin') return await recordNotUnpacked(ctx, name, tool, { reason: `the unpacked installer lacks ${missing.join(', ')}` }, platformDir);
    throw new Error(`the archive was unpacked but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not among the files; the manifest and the archive disagree`);
  }
  const unrunnable = unrunnablePrograms(stage, programs, platform, programPlaces(tool), ctx.deps.access);
  if (unrunnable.length > 0) throw new Error(`the archive was unpacked but ${unrunnable.join(', ')} ${unrunnable.length === 1 ? 'has' : 'have'} no execute bit: the program was packed so; the manifest and the archive disagree`);
  return undefined;
}

// ── the licence texts ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Fetches each of `entries` (the licence texts a tool downloads) into `stage`, each at its `to`: with the program's own checks, the same host lists and tries, `LICENCE_MAX_BYTES` as the cap,
 * the entry's size and SHA-256 on the bytes (a text named `<tool>-<file name of to>` in the `--from` folder). One text after the other, the way the program's parts are. A text that does not
 * match fails the tool, as a program that does not match does.
 */
async function fetchTexts(ctx, tmp, stage, entries) {
  const { name, deps } = ctx;
  for (const entry of entries) {
    const text = { url: entry.url, sha256: entry.sha256, size: entry.size, maxBytes: LICENCE_MAX_BYTES, file: `${name}-${path.posix.basename(entry.to)}` };
    const archive = await obtainArchive({ name, tool: text, tmp, from: ctx.from, deps, manifest: ctx.manifest }); // NOSONAR S9382: one text after the other, so the output stays readable
    const dest = placeOf(stage, entry.to);
    await mkdir(path.dirname(dest), { recursive: true }); // NOSONAR S9382: see above
    await writeFile(dest, archive.buffer, { flag: 'wx' }); // NOSONAR S9382: see above
    if (ctx.from === undefined) await rm(archive.file, { force: true }); // NOSONAR S9382: a downloaded text is not kept once it is written (a file given with --from is never touched)
  }
}

/** Each file a tool's own download should hold as a licence text must be a plain file in `stage`: else the tool fails (the program unpacked, but the tool is not whole). */
function checkKeptTexts(ctx, stage) {
  for (const text of keptTexts(ctx.tool)) {
    if (!isPlainFile(placeOf(stage, text))) throw new Error(`${ctx.name}: its licence text ${text} is not in what its download holds`);
  }
}

/**
 * The tool's licence texts, once its program is in `stage` and before its marker: the files its download holds are checked, the texts it downloads are fetched. Resolves with what the marker
 * lists, `[{ path, sha256 }]`, or undefined for a tool that names none (a set's texts are its packages': `buildFromParts`).
 */
async function licenceTexts(ctx, tmp, stage) {
  const { tool } = ctx;
  if (!Array.isArray(tool.licenceFiles)) return undefined;
  checkKeptTexts(ctx, stage);
  await fetchTexts(ctx, tmp, stage, downloadedTexts(tool));
  return await licenceRecords(stage, tool);
}

async function fetchArchive(ctx) {
  const { name, tool, platformDir, deps } = ctx;
  const folder = path.join(platformDir, name);
  const lacking = systemToolProblem(tool.kind, deps.systemTools ?? {});
  if (lacking !== undefined) throw new Error(lacking);
  const tmp = await makeTemp(platformDir, name);
  try {
    const stage = path.join(tmp, 'stage');
    const made = await (tool.kind === 'deb-set' ? buildFromParts(ctx, tmp, stage) : buildFromArchive(ctx, tmp, stage));
    if (made.failure !== undefined) return await recordNotUnpacked(ctx, name, tool, made.failure, platformDir);
    await at(deps, name, 'unpacked', { stage });
    const refused = await refuseBadPrograms(ctx, stage);
    if (refused !== undefined) return refused;
    const gap = await programGap(ctx, stage);
    if (gap !== undefined) {
      if (tool.kind === 'msi-admin') return await recordNotUnpacked(ctx, name, tool, { reason: gap }, platformDir);
      throw new Error(`the archive was unpacked but ${gap}`);
    }
    const licenceFiles = await licenceTexts(ctx, tmp, stage);
    await writeJson(path.join(stage, MARKER), markerOf(name, tool, { ...made, licenceFiles }, new Date(deps.now()).toISOString()));
    await at(deps, name, 'beforeRename', {});
    await renameInto(stage, folder, deps.sleep);
    await clearState(platformDir, name);
    return result(name, 'fetched', `${tool.version}: fetched (${megabytes(made.archiveBytes)} from ${made.source}, ${made.amount}) -> ${folder}`);
  } finally {
    await removeQuietly(tmp, deps);
  }
}

/** The state file: what the last run could not do. Written atomically; an entry is removed when the tool is later in place. */
async function updateState(platformDir, change) {
  const state = readFetchState(platformDir);
  change(state.tools);
  await mkdir(platformDir, { recursive: true });
  await writeJson(path.join(platformDir, STATE_FILE), { schema: 1, tools: state.tools });
}

async function clearState(platformDir, name) {
  if (stateOf(readFetchState(platformDir), name) !== undefined) await updateState(platformDir, (tools) => delete tools[name]);
}

/** The "did not unpack" state of an installer tool (Hugin): recorded for the gate, and a plain message. The others go on. */
async function recordNotUnpacked(ctx, name, tool, failure, platformDir) {
  const { deps } = ctx;
  let logNote = '';
  if (failure.log !== undefined && existsSync(failure.log)) {
    const kept = path.join(platformDir, `${name}-msi.log`);
    await copyFile(failure.log, kept);
    logNote = ` (msiexec's log: ${kept})`;
  }
  const at = new Date(deps.now()).toISOString();
  await updateState(platformDir, (tools) => {
    tools[name] = { status: 'not-unpacked', reason: failure.reason, at };
  });
  return result(name, 'not-unpacked', `${tool.version}: did not unpack: ${failure.reason}${logNote}. Its transforms read "Not available on Windows" until it does`);
}

// ── ascmhl: a private Python environment ─────────────────────────────────────────────────────────────────────────────

/** Python's own name for the null device (`os.devnull`: `nul` on Windows, `/dev/null` elsewhere; pip compares PIP_CONFIG_FILE with exactly that, Node's `os.devNull` is another string on Windows). */
export const pythonNullDevice = (platform) => (platform === 'win32' ? 'nul' : '/dev/null');

/**
 * The environment of every python child: the command's own with every `PIP_` variable removed (any case) and PIP_CONFIG_FILE at the null device, which makes pip load
 * NO configuration file (checked with `pip config debug`: the machine-wide and a site-level pip.ini included). What is kept on purpose: PATH and the standard proxy and
 * certificate variables (HTTPS_PROXY, SSL_CERT_FILE, REQUESTS_CA_BUNDLE), which are not pip settings and which a network behind a proxy needs. The caller's object is not changed.
 */
export function pythonEnv(env, platform) {
  const kept = Object.fromEntries(Object.entries(env ?? {}).filter(([name]) => !name.toUpperCase().startsWith('PIP_')));
  return { ...kept, PIP_CONFIG_FILE: pythonNullDevice(platform) };
}

/** The first `python.exe` (`python3`, `python` off Windows) on PATH that is a file, skipping the Microsoft Store's aliases (WindowsApps), which open the Store. */
export function findPython(env, platform, exists = (f) => existsSync(f) && statSync(f).isFile()) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  const names = platform === 'win32' ? ['python.exe'] : ['python3', 'python'];
  const delimiter = platform === 'win32' ? ';' : ':';
  const dirs = (key === undefined ? '' : env[key]).split(delimiter).map((d) => d.trim().replaceAll('"', '')).filter((d) => d !== '' && !/windowsapps/i.test(d));
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (path.isAbsolute(file) && exists(file)) return file;
    }
  }
  return undefined;
}

// The platform decides the names (Scripts and python.exe on Windows, bin and python elsewhere); the separators are the machine's own.
const venvPython = (env, platform) => (platform === 'win32' ? path.join(env, 'Scripts', 'python.exe') : path.join(env, 'bin', 'python'));
const venvScripts = (env, platform) => path.join(env, platform === 'win32' ? 'Scripts' : 'bin');

const hashText = (text) => createHash('sha256').update(text).digest('hex');

/** The Python to use, or the result that says there is none (or one that is too old). */
async function choosePython(ctx) {
  const { name, tool, deps, platform } = ctx;
  const python = ctx.python ?? (deps.findPython ?? findPython)(deps.env, platform);
  if (python === undefined) {
    return { early: result(name, 'not-fetched', `${tool.version}: not fetched: no Python ${tool.pythonMinimum} or later on PATH (the Microsoft Store's stub is skipped); install Python and run this again, or pass --python=<python.exe>. ascmhl is only used by the tests`) };
  }
  const [major, minor] = tool.pythonMinimum.split('.');
  const check = await deps.run(python, ['-I', '-c', `import sys; sys.exit(0 if sys.version_info >= (${major}, ${minor}) else 1)`], { timeout: 30_000, env: pythonEnv(deps.env, platform) });
  if (check.error || check.status !== 0) return { early: result(name, 'not-fetched', `${tool.version}: not fetched: ${python} is not Python ${tool.pythonMinimum} or later (or did not answer)`) };
  return { python };
}

/** pip's last lines, for a message. */
const lastLines = (text) => (text ?? '').trim().split('\n').slice(-3).join(' | ');

/** Makes the environment and installs the hashed requirements into it; the failure's result, or undefined when both steps worked. */
async function buildEnvironment(ctx, python, envDir, requirements) {
  const { name, tool, deps, platform } = ctx;
  const steps = [
    [python, ['-I', '-m', 'venv', '--clear', envDir], 'creating the environment'],
    [venvPython(envDir, platform), ['-I', '-m', 'pip', 'install', '--isolated', '--no-cache-dir', '--disable-pip-version-check', '--no-input', '--only-binary=:all:', '--require-hashes', '-r', requirements], 'installing the hashed requirements (pip downloads from PyPI over https)'],
  ];
  for (const [file, args, what] of steps) {
    deps.progress(`  ${what} ...`);
    const done = await deps.run(file, args, { timeout: PIP_TIMEOUT_MS, env: pythonEnv(deps.env, platform) }); // NOSONAR S9382: the two steps run one after the other
    if (done.error || done.status !== 0) {
      const how = done.error ? done.error.message : `exit ${done.status}`;
      const detail = lastLines(done.stderr);
      const tail = detail === '' ? '' : ': ' + detail;
      return result(name, 'failed', `${tool.version}: ${what} failed (${how})${tail}; the half-made ${envDir} is removed on the next run (its marker, ${buildingMarker(envDir)}, says it is ours)`);
    }
  }
  return undefined;
}

/** Copies the launchers pip made into `<tool>/bin` through a temporary folder, with the marker, and moves it into place. */
async function publishLaunchers(ctx, { python, envDir, requirementsSha256 }) {
  const { name, tool, platformDir, deps, platform } = ctx;
  const scripts = venvScripts(envDir, platform);
  const suffix = platform === 'win32' ? '.exe' : '';
  const tmp = await makeTemp(platformDir, name);
  try {
    const stage = path.join(tmp, 'stage');
    await mkdir(path.join(stage, 'bin'), { recursive: true });
    for (const p of tool.provides) await copyFile(path.join(scripts, p + suffix), path.join(stage, 'bin', p + suffix)); // NOSONAR S9382: two small files
    await writeJson(path.join(stage, MARKER), { schema: 1, tool: name, version: tool.version, kind: tool.kind, requirementsSha256, environment: envDir, python, fetchedAt: new Date(deps.now()).toISOString() });
    await renameInto(stage, path.join(platformDir, name), deps.sleep);
  } finally {
    await removeQuietly(tmp, deps);
  }
}

async function fetchPipVenv(ctx) {
  const { name, tool, platformDir, platform } = ctx;
  const envDir = path.join(platformDir, `${name}-env`);
  const requirements = path.join(ctx.root, tool.requirements);
  const marker = buildingMarker(envDir);
  const { python, early } = await choosePython(ctx);
  if (early !== undefined) return early;
  if (existsSync(envDir)) {
    if (!existsSync(marker)) return result(name, 'refused', `${tool.version}: ${refusedMessage(envDir, 'is not an environment this command was building')}`);
    await rm(envDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); // an earlier run of this command that did not finish: its own half-built environment
  }
  await writeFile(marker, 'a virtual environment tools:fetch is building beside this file; delete both when no run is going\n');
  const failure = await buildEnvironment(ctx, python, envDir, requirements);
  if (failure !== undefined) return failure;
  const suffix = platform === 'win32' ? '.exe' : '';
  const scripts = venvScripts(envDir, platform);
  const missing = tool.provides.filter((p) => !existsSync(path.join(scripts, p + suffix)));
  if (missing.length > 0) return result(name, 'failed', `${tool.version}: pip finished but made no ${missing.join(', ')} in ${scripts}`);
  await publishLaunchers(ctx, { python, envDir, requirementsSha256: hashText(readFileSync(requirements)) });
  await rm(marker, { force: true });
  const launchers = path.join(platformDir, name, 'bin');
  return result(name, 'fetched', `${tool.version}: fetched (a private environment in ${envDir}; its launchers in ${launchers}; never run by this command)`);
}

async function stateOfPip(folder, name, tool, platform, requirementsText) {
  const marker = await readMarker(folder);
  if (marker === undefined) return { state: 'different', why: 'has no marker of this command' };
  if (marker.tool !== name || marker.version !== tool.version) return { state: 'different', why: `holds ${marker.tool} ${marker.version}` };
  if (marker.requirementsSha256 !== hashText(requirementsText)) return { state: 'different', why: 'was made from other requirements than the repo holds now' };
  const missing = missingPrograms(folder, tool.provides, platform);
  return missing.length === 0 ? { state: 'in-place' } : { state: 'different', why: `lacks ${missing.join(', ')}` };
}

/** What the folder that is already there is, by the kind of tool: `{ state: 'in-place' }`, `{ state: 'texts', texts, why }` (the program is in place and only downloaded licence texts are missing; `texts` are those entries) or `{ state: 'different', why }`. A pip environment's launchers folder is `in-place` or `different`. */
function folderState({ name, tool, platform, root }, folder) {
  if (tool.kind !== 'pip-venv') return stateOfFolder(folder, name, tool, platform);
  return stateOfPip(folder, name, tool, platform, readFileSync(path.join(root, tool.requirements), 'utf8'));
}

// ── the run ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A folder of the tool that is in place but lacks texts its manifest entry downloads (it was fetched before the texts): the texts are fetched into a temporary folder beside the tools, then moved
 * in (a different file there is replaced), and the marker is rewritten with the full list of texts, through the temporary folder too. The program is not fetched again and no other field of
 * the marker changes (`fetchedAt` stays the program's). A text that cannot be fetched fails the tool and leaves the folder as it was: nothing moves before every text is verified.
 */
async function addTexts(ctx, folder, texts) {
  const { name, tool, platformDir, deps } = ctx;
  const tmp = await makeTemp(platformDir, name);
  try {
    const stage = path.join(tmp, 'stage');
    await mkdir(stage, { recursive: true });
    await fetchTexts(ctx, tmp, stage, texts);
    for (const entry of texts) await moveText(placeOf(stage, entry.to), placeOf(folder, entry.to), deps); // NOSONAR S9382: a few files, one after the other
    const markerFile = path.join(folder, MARKER);
    const marker = JSON.parse(await readFile(markerFile, 'utf8'));
    await writeJson(path.join(tmp, MARKER), { ...marker, licenceFiles: await licenceRecords(folder, tool) });
    await renameRetrying(path.join(tmp, MARKER), markerFile, deps.sleep, rename);
  } finally {
    await removeQuietly(tmp, deps);
  }
  await clearState(platformDir, name);
  return result(name, 'skipped', `${tool.version}: already in place (${folder}); its licence texts were added`);
}

/** Moves the verified text `from` to `to` inside a tool's folder, replacing a file that was there; a folder is no text and is never removed. */
async function moveText(from, to, deps) {
  await mkdir(path.dirname(to), { recursive: true });
  const stats = await lstat(to).catch(() => undefined);
  if (stats?.isDirectory()) throw new Error(`${to} is a folder, not a licence text: it is left alone`);
  await rm(to, { force: true });
  await renameInto(from, to, deps.sleep);
}

/** The folder of a tool that is not there yet: its archive, or its environment, fetched; a failure is a result, never a throw. */
async function fetchNew(ctx) {
  try {
    return ctx.tool.kind === 'pip-venv' ? await fetchPipVenv(ctx) : await fetchArchive(ctx);
  } catch (e) {
    return failure(ctx, e);
  }
}

/** The result of a tool that failed: a raw file-system error carries a name taken from the archive (ENOTDIR, EEXIST), so the message is printed as one line, once, here. */
const failure = ({ name, tool }, e) => result(name, 'failed', `${tool.version}: ${printable(e instanceof Error ? e.message : String(e), 4000)}`);

/**
 * `--replace`: the folder of the tool, which is there and different, is removed with the fetch's own helper (the waits Windows needs) and fetched again as a new one. The line says what it found and what
 * it did. Only the folder of this tool, at `<platform folder>/<name>`, is ever removed.
 */
async function replaceFolder(ctx, folder, why) {
  const { name, tool, deps } = ctx;
  const found = `${tool.version}: ${folder} was there and ${why}`;
  await removeQuietly(folder, deps);
  if (existsSync(folder)) return result(name, 'failed', `${found}, and could not be removed (delete it yourself)`);
  const done = await fetchNew(ctx);
  const lead = `${tool.version}: `;
  const rest = done.message.startsWith(lead) ? done.message.slice(lead.length) : done.message;
  const said = done.status === 'fetched' ? 'it was removed and fetched again' : 'it was removed, and fetching it again did not work';
  return { ...done, message: `${found}; ${said}: ${rest}` };
}

/** What `--replace` may remove: a different folder of a tool that is not the pip environment's launchers (their environment is another folder with a marker of its own). */
const mayReplace = (ctx) => ctx.replace === true && ctx.tool.kind !== 'pip-venv';

/** The folder of the tool is there: skipped when in place, its texts added when only they are missing, replaced with `--replace`, else refused and left alone. */
async function fetchPresent(ctx, folder) {
  const { name, tool, platformDir } = ctx;
  const here = await folderState(ctx, folder);
  if (here.state === 'in-place') {
    await clearState(platformDir, name);
    if (tool.kind === 'pip-venv') await rm(buildingMarker(path.join(platformDir, `${name}-env`)), { force: true });
    return result(name, 'skipped', `${tool.version}: already in place (${folder})`);
  }
  if (here.state === 'texts') return await addTexts(ctx, folder, here.texts).catch((e) => failure(ctx, e));
  if (mayReplace(ctx)) return await replaceFolder(ctx, folder, here.why);
  return result(name, 'refused', `${tool.version}: ${refusedMessage(folder, here.why)}`);
}

async function fetchOne(ctx) {
  const folder = path.join(ctx.platformDir, ctx.name);
  return existsSync(folder) ? await fetchPresent(ctx, folder) : await fetchNew(ctx);
}

/** How each kind is unpacked, for the plan line. */
const HOW = {
  zip: 'unzip',
  'msi-admin': "msiexec /a (Windows' installer in its copy-the-files mode; an installer can run its own steps with your rights)",
  'tar.gz': "the system's tar and gzip, the named members only",
  'tar.xz': "the system's tar and xz, the named members only",
  bz2: "the system's bzip2",
  deb: "the system's dpkg-deb -x, the named members only",
  'deb-set': "the system's dpkg-deb -x on each package, merged into one folder",
};

/** What a tool downloads: its archive's size (a set: all its parts), else the cap, else nothing known. */
const downloadBytes = (tool) => (tool.kind === 'deb-set' ? tool.parts.reduce((sum, part) => sum + part.size, 0) : (tool.size ?? tool.maxBytes ?? 0));

/** What a dry run says of a folder that is there, by its state; `verb` is what it would do with a different one (`replace` with the flag, else `refuse`). */
function hereWords(checked, verb) {
  if (checked.state === 'in-place') return 'already in place: would skip';
  if (checked.state === 'texts') return 'already in place: would add its licence texts';
  return `there but ${checked.why}: would ${verb}`;
}

/** The plan line of `--dry-run` for one tool: what, from where, how large, into what, and whether it is already there. */
async function planLine(name, tool, { platformDir, platform, root, replace }) {
  const folder = path.join(platformDir, name);
  let here = 'to fetch';
  if (existsSync(folder)) {
    const checked = await folderState({ name, tool, platform, root }, folder);
    here = hereWords(checked, mayReplace({ tool, replace }) ? 'replace' : 'refuse');
  }
  if (tool.kind === 'pip-venv') {
    const envDir = path.join(platformDir, `${name}-env`);
    return `${name} ${tool.version}: pip (PyPI, ${tool.requirements}, --isolated --no-cache-dir --require-hashes --only-binary=:all:) into ${envDir}, launchers in ${folder}; ${here}`;
  }
  if (tool.kind === 'deb-set') {
    const hosts = [...new Set(tool.parts.map((part) => new URL(part.url).hostname))].join(', ');
    return `${name} ${tool.version}: ${tool.parts.length} Debian packages from ${hosts} (${megabytes(downloadBytes(tool))}, ${HOW['deb-set']}, set identity SHA-256 ${archiveIdentity(tool).slice(0, 12)}...) into ${folder}; ${here}`;
  }
  const size = tool.size === null ? `up to ${megabytes(tool.maxBytes)}` : megabytes(tool.size);
  return `${name} ${tool.version}: ${tool.url} (${size}, ${HOW[tool.kind]}, SHA-256 ${tool.sha256.slice(0, 12)}...) into ${folder}; ${here}`;
}

function summaryOf(results) {
  const count = (status) => results.filter((r) => r.status === status).length;
  const namesOf = (status) => [...new Set(results.filter((r) => r.status === status).map((r) => r.name))];
  const parts = [['fetched', 'fetched'], ['completed', 'completed with a borrowed runtime file'], ['skipped', 'already in place'], ['refused', 'refused'], ['failed', 'failed'], ['not-unpacked', 'did not unpack'], ['not-ready', 'not ready'], ['not-fetched', 'not fetched']]
    .filter(([status]) => count(status) > 0)
    .map(([status, words]) => `${namesOf(status).length} ${words} (${namesOf(status).join(', ')})`);
  return parts.join('; ');
}

/** What the command does for `--dry-run`: says what it would fetch and writes nothing. */
async function dryRun({ names, all, platformDir, platform, root, key, replace }, deps) {
  deps.log(`tools:fetch --dry-run for ${key}: nothing is downloaded or written`);
  for (const name of names) deps.log(await planLine(name, all[name], { platformDir, platform, root, replace })); // NOSONAR S9382: in the order they would be fetched
  const total = names.reduce((sum, n) => sum + downloadBytes(all[n]), 0);
  deps.log(`total download: up to ${megabytes(total)}; the tools folder is ${platformDir}`);
  await lastPass({ platformDir, platform, root, deps, tools: toolsOf(deps.manifest, key), dryRun: true });
  return { exitCode: 0, results: [] };
}

/** The single archives first (zip, tar, bz2, .deb), then ascmhl (pip), then the set of Debian packages (the largest), then the installer tool (Hugin on Windows) LAST: the one that is not merely unpacked comes after everything else is in place. */
const KIND_ORDER = ['zip', 'tar.gz', 'tar.xz', 'bz2', 'deb', 'pip-venv', 'deb-set', 'msi-admin'];

/** What the command fetches for `key`: its tools, then its Node (which is not a tool: it is the manifest's own `node` entry, offered here as one fetchable thing under the name `node`). */
function fetchable(manifest, key) {
  const node = nodeOf(manifest, key);
  return node === undefined ? toolsOf(manifest, key) : { ...toolsOf(manifest, key), [NODE_NAME]: node };
}

/** The names of `list` that are no tool of `all` (an own-property test: `constructor` and `__proto__` are no tools). */
const unknownNames = (list, all) => (list ?? []).filter((n) => !Object.hasOwn(all, n));

/** The tools the run is about, in fetch order, or the `{ exitCode, results }` that ends it at once (a broken manifest, no tools for the platform, an unknown name, nothing left). */
function chooseTools(options, deps, key) {
  const problems = manifestProblems(deps.manifest);
  if (problems.length > 0) {
    for (const p of problems) deps.log(`manifest: ${p}`);
    return { end: { exitCode: 1, results: [] } };
  }
  const all = fetchable(deps.manifest, key);
  if (Object.keys(all).length === 0) {
    deps.log(`tools:fetch: the manifest lists no tools for ${key} (it lists ${Object.keys(deps.manifest.platforms).join(', ')}); nothing was fetched`);
    return { end: { exitCode: 1, results: [] } };
  }
  for (const [flag, list] of [['--only', options.only], ['--skip', options.skip]]) {
    const unknown = unknownNames(list, all);
    if (unknown.length > 0) {
      deps.log(`tools:fetch: ${flag} names ${unknown.join(', ')}; the tools for ${key} are ${Object.keys(all).join(', ')}`);
      return { end: { exitCode: 2, results: [] } };
    }
  }
  const wanted = Object.keys(all).filter((n) => (options.only === undefined || options.only.includes(n)) && !(options.skip ?? []).includes(n));
  const names = wanted.toSorted((a, b) => KIND_ORDER.indexOf(all[a].kind) - KIND_ORDER.indexOf(all[b].kind));
  if (names.length === 0) {
    deps.log('tools:fetch: nothing is left to fetch (--only and --skip leave no tool)');
    return { end: { exitCode: 2, results: [] } };
  }
  return { all, names };
}

/** A tool's folder as the last pass needs to see it: `{ state: 'in-place' | 'texts' | 'different' | 'absent', texts?, why?, marker? }` (`texts`: only downloaded licence texts are missing, `texts` names them; the last pass counts it as in place). */
async function viewOf(ctx, name) {
  const folder = path.join(ctx.platformDir, name);
  if (!existsSync(folder)) return { state: 'absent' };
  const here = await folderState({ name, tool: ctx.tools[name], platform: ctx.platform, root: ctx.root }, folder);
  return { ...here, marker: await readMarker(folder) };
}

/**
 * The last pass (scripts/tools-borrow.mjs): after every tool was handled, a tool that borrows a runtime file from another and is in place gets it, on every run and
 * whatever `--only` and `--skip` said. Logs one line per tool it speaks of and returns the results (`dryRun`: what it would do, nothing written).
 */
async function lastPass({ platformDir, platform, root, deps, tools, dryRun }) {
  if (platform !== 'win32') return []; // the files it moves are Windows programs' DLLs: nothing is read or written for another platform's folder
  const ctx = {
    tools,
    platformDir,
    platform,
    root,
    stateOf: (name) => viewOf({ platformDir, platform, root, tools }, name),
    fetchState: readFetchState(platformDir).tools,
    writeJson: deps.writeJson ?? writeJson,
    copyFile: deps.copyFile ?? copyFile,
    check: deps.programNeeds ?? programNeeds,
    log: (line) => deps.log(line),
    dryRun,
  };
  const results = await borrowPass(ctx);
  for (const r of results) deps.log(r.status === 'plan' ? r.message : `${r.status.padEnd(12)} ${r.name}: ${r.message}`);
  return results.filter((r) => r.status !== 'plan');
}

/** The file in the platform folder that says a run is fetching; a second run stops at it. */
export const LOCK_FILE = '.fetch.lock';

/** Stand-in for the identity of a process when the caller gave none: whether the pid exists (the real one reads the creation time on Windows). */
const pidOnly = (pid) => {
  try {
    process.kill(pid, 0);
    return Promise.resolve('alive');
  } catch {
    return Promise.resolve(undefined);
  }
};

/**
 * Takes the run's lock (a file made with `wx` in the platform folder) or says who holds it: `{ release }` or `{ held: <message> }`. A lock whose
 * process is gone, or whose pid now belongs to a process with another identity (a pid is not proof on Windows, where an ended pid is handed on:
 * the creation time is), is stale and is taken over.
 */
/** The lock file's holder (`{}` when it cannot be read: such a lock holds nothing). */
async function holderOf(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return {};
  }
}

/** What a lock held by `holder` means now: the message when its process is still the one that took it, else undefined (stale). */
async function liveHolder(holder, identityOf) {
  const alive = Number.isInteger(holder.pid) ? await identityOf(holder.pid) : undefined;
  if (alive === undefined || alive !== holder.started) return undefined;
  const since = Number.isFinite(holder.at) ? new Date(holder.at).toISOString() : 'an unknown time';
  return `another tools:fetch run (process ${holder.pid}) is fetching since ${since}; run this again when it has finished`;
}

export async function acquireLock(platformDir, deps) {
  const identityOf = deps.identityOf ?? pidOnly;
  const file = path.join(platformDir, LOCK_FILE);
  const mine = JSON.stringify({ pid: process.pid, started: await identityOf(process.pid), at: deps.now() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(file, mine, { flag: 'wx' }); // NOSONAR S9382: at most twice: once, and again after a stale lock was removed
      return { release: () => rm(file, { force: true }) };
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
    }
    const held = await liveHolder(await holderOf(file), identityOf); // NOSONAR S9382: see above
    if (held !== undefined) return { held };
    await rm(file, { force: true }); // NOSONAR S9382: the stale lock of a run that was killed
  }
  return { held: 'could not take the fetch lock (another run keeps taking it); run this again' };
}

const IN_PLACE = new Set(['fetched', 'skipped', 'completed']);

/** Fetches `names` one after the other under the lock; returns the results. */
async function fetchAll({ names, all, platformDir, platform, root, options }, deps) {
  const results = [];
  for (const name of names) {
    const ctx = { name, tool: all[name], all, platformDir, platform, root, deps, manifest: deps.manifest, from: options.from, python: options.python, replace: options.replace === true };
    const done = await fetchOne(ctx); // NOSONAR S9382: one tool after the other, so the output and the disk use stay readable
    results.push(done);
    deps.log(`${done.status.padEnd(12)} ${done.name}: ${done.message}`);
  }
  return results;
}

/**
 * The command. `options`: `{ root, platform, arch, only, skip, from, to, dryRun, replace, python }` (`to`: the platform's folder of fetched tools, in place of `vendor/tools/<platform>-<arch>`; `replace`: remove a folder that is there but differs and fetch it again, never a folder in place nor a pip venv's). `deps`: `manifest`, `download`, `run(file, args, { timeout })`
 * (async, `{ status, stdout, stderr, error }`: the system Python, whose timeout ends the whole process tree), `runInstaller(file, args, { timeout })` (async: Windows' installer, whose timeout ends its process
 * tree), `systemTools` (`{ tar, gzip, xz, bzip2, 'dpkg-deb' }` to absolute paths, found once on Linux and empty elsewhere: the programs a tar, a bz2 or a .deb is unpacked by, started through `run` with `env`),
 * `systemDirectory()` (where Windows keeps msiexec, from the process loader), `identityOf(pid)` (for the lock), `now()` (ms), `sleep(ms)`,
 * `env`, `log(line)` (the lines of the result, stdout), `progress(line)` (stderr), and the test seams `request`, `timers`, `hooks`, `findPython`.
 * Resolves with `{ exitCode, results }`.
 */
export async function fetchTools(options, deps) {
  const { root, platform, arch } = options;
  const key = platformKey(platform, arch);
  const { all, names, end } = chooseTools(options, deps, key);
  if (end !== undefined) return end;
  const platformDir = options.to ?? vendorToolsDir(root, key);
  if (options.dryRun === true) return dryRun({ names, all, platformDir, platform, root, key, replace: options.replace === true }, deps);
  if (deps.env?.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    deps.log('tools:fetch: NODE_TLS_REJECT_UNAUTHORIZED=0 turns certificate checking off for everything this command downloads; unset it and run again. Nothing was fetched.');
    return { exitCode: 2, results: [] };
  }
  await mkdir(platformDir, { recursive: true });
  let lock;
  try {
    lock = await acquireLock(platformDir, deps);
  } catch (e) {
    deps.log(`tools:fetch: ${e instanceof Error ? e.message : String(e)}`);
    return { exitCode: 1, results: [] };
  }
  if (lock.held !== undefined) {
    deps.log(`tools:fetch: ${lock.held}`);
    return { exitCode: 1, results: [] };
  }
  try {
    for (const line of await cleanLeftovers(platformDir, deps.now)) deps.progress(line);
    const results = await fetchAll({ names, all, platformDir, platform, root, options }, deps);
    results.push(...(await lastPass({ platformDir, platform, root, deps, tools: toolsOf(deps.manifest, key), dryRun: false })));
    const ok = results.every((r) => IN_PLACE.has(r.status));
    deps.log(`tools:fetch ${ok ? 'done' : 'INCOMPLETE'}: ${summaryOf(results)}. Tools folder: ${platformDir}`);
    return { exitCode: ok ? 0 : 1, results };
  } finally {
    await lock.release();
  }
}

// ── the command line ─────────────────────────────────────────────────────────────────────────────────────────────────

const USAGE = 'usage: tools-fetch.mjs [--dry-run] [--replace] [--only=<tool>[,<tool>...]] [--skip=<tool>[,<tool>...]] [--from=<folder>] [--to=<folder>] [--python=<python.exe>] [--for=<platform>-<arch> (with --dry-run)]';

/** A comma list as names, or undefined when it holds none (`--only=` and `--only=,` name nothing, which is an error and not "everything"). */
const namesOf = (value) => {
  const names = value.split(',').map((s) => s.trim()).filter(Boolean);
  return names.length === 0 ? undefined : names;
};

const VALUED = {
  '--only': (value) => (namesOf(value) === undefined ? undefined : { only: namesOf(value) }),
  '--skip': (value) => (namesOf(value) === undefined ? undefined : { skip: namesOf(value) }),
  '--from': (value) => ({ from: path.resolve(value) }),
  '--to': (value) => ({ to: path.resolve(value) }),
  '--python': (value) => ({ python: path.resolve(value) }),
  '--for': (value) => (/^[a-z0-9]+-[a-z0-9]+$/.test(value) ? { for: value } : undefined),
};

/** The options of an argument list, or `{ error }`. */
export function parseArgs(argv) {
  const options = {};
  for (const arg of argv) {
    const at = arg.indexOf('=');
    const value = at === -1 ? '' : arg.slice(at + 1);
    let parsed;
    if (arg === '--dry-run') parsed = { dryRun: true };
    else if (arg === '--replace') parsed = { replace: true };
    else if (value !== '') parsed = VALUED[arg.slice(0, at)]?.(value);
    if (parsed === undefined) return { error: `unknown or incomplete option ${arg}` };
    Object.assign(options, parsed);
  }
  if (options.for !== undefined && options.dryRun !== true) return { error: '--for only goes with --dry-run' };
  return { options };
}

/** Whether `p` is an existing folder. */
const isFolder = (p) => existsSync(p) && statSync(p).isDirectory();

/** The platform and architecture the run is for: this machine's, or (`--for`, a dry run only) the one named. */
const targetOf = (options) => (options.for === undefined ? [process.platform, process.arch] : options.for.split('-'));

/** What identifies a process, for the lock: its creation time on Windows (where an ended pid is handed on), the bare pid elsewhere. */
async function processIdentity(pid) {
  // Off Windows the identity is the pid alone (`createdAt` answers 0 for a process that is running, and a zombie does not count as running: a pid is not handed on
  // within milliseconds there). On Windows the creation time is read with PowerShell, located under the system directory the process loader reports (not from SystemRoot).
  const directory = process.platform === 'win32' ? systemDirectory() : undefined;
  if (process.platform === 'win32' && directory === undefined) throw new Error('could not establish the Windows directory from the process loader: the fetch lock cannot tell a live run from a stale one, so nothing was fetched');
  const read = directory === undefined ? undefined : (pids) => readWindows(pids, path.win32.join(directory, 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  const found = await createdAt([pid], read === undefined ? {} : { read });
  return found.has(pid) ? String(found.get(pid)) : undefined;
}

/**
 * The real way to start the two programs the command does not control, on `platform` (the machine's: this is the entry point): the system Python (version check,
 * `venv`, pip) and Windows' installer. Both go through `runProgram`, whose timeout ends the WHOLE tree they started with the product's tree killer: on Windows
 * `taskkill /F` (no `/T`) of the program and the descendants its process list proves, from the system directory the process loader reports (no environment variable is trusted for it), and of nothing when the program has exited already; elsewhere the process group the
 * program leads and its descendants. `msiexec` itself only ever runs on Windows (`unpackMsi` refuses another platform before anything starts).
 */
function processDeps(platform) {
  const end = (pid) => endProcessTree(pid, { platform, systemDirectory: systemDirectory() });
  return {
    systemDirectory,
    run: (file, args, { timeout, env }) => runProgram(file, args, { timeoutMs: timeout, env: env ?? process.env, capture: true, platform, endTree: end }),
    runInstaller: (file, args, { timeout }) => runInstaller(file, args, { timeoutMs: timeout, platform, endTree: end }),
  };
}

/** The real wiring; `argv` without the node and script names. Resolves with the exit code. */
export async function main(argv, io = {}) {
  const log = io.log ?? ((line) => console.log(line));
  const parsed = parseArgs(argv);
  if (parsed.error !== undefined) {
    console.error(`tools:fetch: ${parsed.error}\n${USAGE}`);
    return 2;
  }
  const { options } = parsed;
  const [platform, arch] = targetOf(options);
  if (options.from !== undefined && !isFolder(options.from)) {
    console.error(`tools:fetch: --from ${options.from} is not a folder`);
    return 2;
  }
  const deps = {
    manifest: loadManifest(),
    download: downloadFile,
    ...processDeps(process.platform),
    identityOf: processIdentity,
    systemTools: resolveSystemTools(process.platform),
    now: () => Date.now(),
    sleep: (ms) => sleepMs(ms),
    env: process.env,
    log,
    progress: (line) => console.error(line),
  };
  const { exitCode } = await fetchTools({ ...options, root: ROOT, platform, arch }, deps);
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2)).catch((e) => {
    console.error(`tools:fetch: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  });
}
