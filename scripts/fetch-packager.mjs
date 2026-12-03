#!/usr/bin/env node
// scripts/fetch-packager.mjs — puts the programs the desktop packager downloads where the packager looks for them (design 6.10, Task 231). It runs ONCE, as a layer of the lane image
// (scripts/lane-image.mjs), as the image's unprivileged user, so that an unpacked Linux app built in a container finds every file in the packager's cache and downloads nothing
// (`build:desktop` is run without `--fetch`: scripts/build-desktop.mjs stops, before any slow step, when a cache file is missing). The layer is the cache, as it is for the fetched tools.
// The unpacked app needs Electron's zip and nothing else (the packager's own 7-Zip and fpm archives were the .deb's, and went with it).
//
//   x64 machine    Electron's Linux zips for x64 AND arm64 (an x64 machine builds the unpacked app for both)
//   arm64 machine  Electron's arm64 zip only
//
// What it fetches, where it is kept and its SHA-256 are the pins of apps/desktop/packager-pins.mjs, the one file it reads besides the repository's own downloader (scripts/tools-download.mjs:
// https only, the hosts named below and nothing else, redirects to named hosts only, a size cap, the stall limit, the retry). A file that is there and has its hash is not fetched again; one
// that is there with another hash is replaced; a download whose hash is wrong is deleted and the command fails (nothing is left in the cache). The place is the packager's own:
//   Electron's zip     <XDG_CACHE_HOME or ~/.cache>/electron/<SHA-256 of the release's folder address>/<file>   (@electron/get's cache)
// scripts/fetch-packager.test.mjs compares this list with the pre-check of scripts/build-desktop.mjs (which reads the place from the packager's own code) for each host.
import { createHash } from 'node:crypto';
import console from 'node:console';
import { mkdirSync, renameSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { pathToFileURL } from 'node:url';
import { ELECTRON_CHECKSUMS, ELECTRON_RELEASE_URL, PACKAGER_HOSTS, electronZipName } from '../apps/desktop/packager-pins.mjs';
import { downloadFile, downloadWithRetry, hashFile, verifyFile } from './tools-download.mjs';

/** The most any one file may be (the largest, Electron's zip, is about 110 MB): a download over it is refused. */
export const MAX_BYTES = 256 * 1024 * 1024;

/**
 * The files to place for a machine of `hostArch` (`x64` or `arm64`), `[{ label, url, dir, file, sha256 }]`: `dir` is the folder below @electron/get's cache and `file` the name. An architecture this
 * does not know gets none.
 */
export function packagerFiles(hostArch) {
  const zip = (arch) => {
    const file = electronZipName('linux', arch);
    return { label: `Electron ${file}`, url: `${ELECTRON_RELEASE_URL}/${file}`, dir: createHash('sha256').update(ELECTRON_RELEASE_URL).digest('hex'), file, sha256: ELECTRON_CHECKSUMS[file] };
  };
  if (hostArch === 'x64') return [zip('x64'), zip('arm64')];
  if (hostArch === 'arm64') return [zip('arm64')];
  return [];
}

/** An absolute path from a variable (a blank or relative value counts as unset, as the packager reads its cache variable). */
const absolute = (value) => (typeof value === 'string' && value.trim() !== '' && path.isAbsolute(value.trim()) ? value.trim() : undefined);

/** The cache folder for `env` and the user's `home`: the place `@electron/get` uses on Linux. */
export function cacheRoots({ env = process.env, home = homedir() } = {}) {
  const xdg = absolute(env.XDG_CACHE_HOME) ?? path.join(home, '.cache');
  return { electron: path.join(xdg, 'electron') };
}

/** The absolute path a file of `packagerFiles` has in the cache `roots`. */
export const placeOf = (entry, roots) => path.join(roots.electron, entry.dir, entry.file);

/** The size of a file, or undefined when there is none. */
function sizeOf(file) {
  try {
    return statSync(file).isFile() ? statSync(file).size : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the file is there with the hash it should have (a read error or another hash: no). */
async function isPlaced(file, sha256) {
  if (sizeOf(file) === undefined) return false;
  return (await hashFile(file).catch(() => undefined)) === sha256;
}

/**
 * Places one file: it is not fetched again when it is there with its hash; otherwise it is downloaded to `<file>.part` (a download that fails or hashes wrong leaves nothing: the downloader
 * and `verifyFile` delete it) and moved into place. Resolves with `'present'` or `'fetched'`.
 */
async function placeOne(entry, { roots, deps, progress }) {
  const target = placeOf(entry, roots);
  if (await isPlaced(target, entry.sha256)) return 'present';
  const part = `${target}.part`;
  mkdirSync(path.dirname(target), { recursive: true });
  rmSync(part, { force: true });
  const options = { url: entry.url, dest: part, allowedHosts: PACKAGER_HOSTS.allowed, redirectHosts: PACKAGER_HOSTS.redirects, maxBytes: MAX_BYTES, request: deps.request, timers: deps.timers };
  try {
    await downloadWithRetry({ download: deps.download, options, label: entry.file, sleep: deps.sleep, progress });
    await verifyFile(part, { sha256: entry.sha256 });
    renameSync(part, target);
  } catch (error) {
    rmSync(part, { force: true });
    removeIfEmpty(path.dirname(target));
    throw error;
  }
  return 'fetched';
}

/** Removes a folder this run made when nothing is in it (never throws). */
function removeIfEmpty(folder) {
  try {
    rmdirSync(folder);
  } catch {
    // not empty, or not there: left as it is
  }
}

/**
 * Places every file of `files` (default: those of `hostArch`) in the caches of `env` and `home`, one after the other. `deps` are the test seams: `download` (the downloader), `request`,
 * `timers`, `sleep`. Resolves with `[{ label, file, status }]`; the first failure is thrown with the file's name in its message.
 */
export async function fetchPackager({ hostArch = process.arch, files = packagerFiles(hostArch), env = process.env, home = homedir(), deps = {}, log = (line) => console.log(line) } = {}) {
  const roots = cacheRoots({ env, home });
  const used = { download: downloadFile, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), ...deps };
  const placed = [];
  for (const entry of files) {
    try {
      const status = await placeOne(entry, { roots, deps: used, progress: log }); // NOSONAR S9382: one file after the other, so the log and the disk use stay readable
      log(`fetch-packager: ${entry.label}: ${status === 'present' ? 'already there' : 'fetched'} -> ${placeOf(entry, roots)}`);
      placed.push({ label: entry.label, file: placeOf(entry, roots), status });
    } catch (error) {
      throw new Error(`fetch-packager: ${entry.label} (${entry.url}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return placed;
}

/** Whether the file is the one a user ran (so importing this module for a test starts nothing). */
const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;

if (isMain) {
  try {
    const placed = await fetchPackager({});
    console.log(`fetch-packager: ${placed.length} file(s) in the packager's caches for ${process.arch}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
