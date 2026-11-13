#!/usr/bin/env node
// `corepack pnpm tools:fetch` (Task W3-fetch, owner decision D75): ONE command fetches the external programs AIM runs (ffmpeg and ffprobe, rclone,
// restic, dnglab, Hugin where its installer unpacks, and the test-only ascmhl) into AIM's own folder, pinned and hash-checked, and AIM finds
// them there: no manual checklist, no PATH change, no administrator rights.
//
//   corepack pnpm tools:fetch                         everything the manifest lists for this machine
//   corepack pnpm tools:fetch --only=ffmpeg,rclone    only those
//   corepack pnpm tools:fetch --from=<folder>         use archives already downloaded to <folder> (same hash check; for a machine behind a proxy)
//   corepack pnpm tools:fetch --dry-run               say what it would fetch, from where and how large; touch nothing
//   corepack pnpm tools:fetch --python=<python.exe>   the Python for ascmhl, when PATH has none
//
// Where: `vendor/tools/<platform>-<arch>/<tool>/...` in the checkout (git ignores it; apps/worker/src/tools.ts reads it as the bundled place and
// scripts/build-app.mjs copies it into a build folder). What it will not do: edit PATH or the registry, ask for administrator rights, run
// anything it downloaded, overwrite or delete a tool that is already there, follow a redirect to http, trust a file before its SHA-256 matched.
// The one place it runs something that downloads is pip (the system's Python, `--require-hashes --only-binary=:all:` on the repo's hashed
// requirements) for ascmhl. Exit code 0 only when every requested tool is in place; 1 when one is not; 2 for a bad command line.
//
// Everything that touches the system is injected (`deps`: the download, the process runner, the clock, the sleeper), so scripts/tools-fetch.test.mjs
// drives it against stand-in archives served from 127.0.0.1 and a fake msiexec and pip. `main` wires the real ones.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import console from 'node:console';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { pathToFileURL, URL } from 'node:url';
import { downloadFile, verifyFile } from './tools-download.mjs';
import { loadManifest, manifestProblems, MARKER, platformKey, readFetchState, STATE_FILE, stateOf, toolsOf, vendorToolsDir } from './tools-manifest.mjs';
import { unzipFiles } from './tools-zip.mjs';

const ROOT = path.join(import.meta.dirname, '..');
/** Marks a temporary folder as this command's own: only such a folder is ever removed as a leftover. */
export const TEMP_SENTINEL = '.aim-fetch-temp';
/** Marks an ascmhl environment folder as one this command was still building. */
export const BUILDING_SENTINEL = '.aim-fetch-building';
const TEMP_PREFIX = '.tmp-';
/** A leftover temporary folder older than this is removed (the run that made it was killed); a younger one may be another run's, and stays. */
export const STALE_MS = 60 * 60_000;
export const MSIEXEC_TIMEOUT_MS = 10 * 60_000;
export const PIP_TIMEOUT_MS = 15 * 60_000;
const RENAME_RETRIES = 5;
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** msiexec's own wording for "this needs elevation" (ERROR_ELEVATION_REQUIRED, ERROR_INSTALL_PACKAGE_REJECTED... by code). */
const NEEDS_ADMIN = new Map([[740, 'it needs administrator rights'], [1925, 'it needs administrator rights'], [1730, 'it needs administrator rights'], [1625, 'a policy of this machine forbids it']]);

const megabytes = (bytes) => `${(bytes / 1_000_000).toFixed(1)} MB`;

// ── small file-system helpers ────────────────────────────────────────────────────────────────────────────────────────

/** The programs of `provides` that are not in `dir` or `dir/bin` as `<name>.exe` (`<name>` off Windows). */
export function missingPrograms(dir, provides, platform) {
  const suffix = platform === 'win32' ? '.exe' : '';
  return provides.filter((name) => ![dir, path.join(dir, 'bin')].some((place) => existsSync(path.join(place, name + suffix))));
}

/** Renames `from` to `to` (which must not exist), trying again when Windows says the file is busy (an antivirus scan, an indexer). */
export async function renameInto(from, to, sleep = sleepMs) {
  if (existsSync(to)) throw new Error(`${to} appeared while the tool was being fetched: it is left alone and nothing was put in its place`);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rename(from, to); // NOSONAR S9382: the retry is sequential on purpose
    } catch (e) {
      if (attempt >= RENAME_RETRIES || !RETRY_CODES.has(e?.code)) throw e;
      await sleep(200 * attempt); // NOSONAR S9382: backoff between attempts
    }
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

/** Writes `value` as JSON to `file` through a temporary name, so a reader never sees half of it. */
async function writeJson(file, value) {
  const part = `${file}.${randomBytes(4).toString('hex')}.part`;
  await writeFile(part, `${JSON.stringify(value, null, 2)}\n`);
  await rename(part, file);
}

async function readMarker(folder) {
  try {
    return JSON.parse(await readFile(path.join(folder, MARKER), 'utf8'));
  } catch {
    return undefined;
  }
}

/** What a folder that is already there is: `in-place` (the marker names this tool's version and hash, and every program is there), or `different`. */
async function stateOfFolder(folder, name, tool, platform) {
  const marker = await readMarker(folder);
  const same = marker !== undefined && marker.tool === name && marker.version === tool.version && marker.sha256 === tool.sha256;
  if (!same) {
    const found = marker === undefined ? 'has no marker of this command' : `holds ${marker.tool ?? '?'} ${marker.version ?? '?'} (${String(marker.sha256 ?? '').slice(0, 12)}...)`;
    return { state: 'different', why: `${found}, not ${name} ${tool.version} (${String(tool.sha256 ?? '').slice(0, 12)}...)` };
  }
  const missing = missingPrograms(folder, tool.provides, platform);
  return missing.length === 0 ? { state: 'in-place' } : { state: 'different', why: `lacks ${missing.join(', ')} although its marker says it is complete` };
}

const refusedMessage = (folder, why) => `${folder} is there and ${why}; it is left alone (delete that folder yourself to fetch again)`;

// ── the temporary folder ─────────────────────────────────────────────────────────────────────────────────────────────

/** A new temporary folder of this command beside the tools, marked as its own; nothing in it is ever visible to the tool lookup (the files are one folder down). */
async function makeTemp(platformDir, name) {
  const dir = path.join(platformDir, `${TEMP_PREFIX}${name}-${randomBytes(4).toString('hex')}`);
  await mkdir(dir, { recursive: true });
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
        lines.push(`${dir} is left from a run that did not finish (less than an hour old, so it may be running now): delete it yourself when it is not`);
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

/** `<SystemRoot>\System32\msiexec.exe`, built with Windows path rules (`C:\Windows` when the variable is not set). */
export const msiexecPath = (env) => path.win32.join(env.SystemRoot ? env.SystemRoot : String.raw`C:\Windows`, 'System32', 'msiexec.exe');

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

/**
 * Hugin's MSI through Windows' own administrative install (`msiexec /a`: copies the files into TARGETDIR and registers nothing). Returns
 * `{ ok: true, root }` (the folder to keep) or `{ ok: false, reason }`, never throws for what the MSI or msiexec does: that is "did not unpack".
 */
export async function unpackMsi({ msi, tmp, tool, run, env, platform }) {
  if (platform !== 'win32') return { ok: false, reason: 'an MSI is the Windows Installer format and can only be unpacked on Windows' };
  const target = path.join(tmp, 'msi-stage');
  const problem = msiPathProblem(target) ?? msiPathProblem(msi);
  if (problem !== undefined) return { ok: false, reason: `${problem}; move the checkout to a path without one` };
  await mkdir(target, { recursive: true });
  const log = path.join(tmp, 'msi.log');
  const result = run(msiexecPath(env), ['/a', msi, '/qn', `TARGETDIR=${target}`, '/L*V', log], { timeout: MSIEXEC_TIMEOUT_MS });
  if (result.error !== undefined && result.error !== null) {
    return { ok: false, reason: result.error.code === 'ETIMEDOUT' ? `msiexec did not finish within ${MSIEXEC_TIMEOUT_MS / 60_000} minutes and was ended` : `msiexec could not be started (${result.error.message})` };
  }
  if (result.status !== 0 && result.status !== 3010) {
    const why = NEEDS_ADMIN.get(result.status);
    const note = why === undefined ? '' : ` (${why})`;
    return { ok: false, reason: `msiexec ended with code ${result.status}${note}`, log };
  }
  try {
    await measureTree(target, tool.limits);
    const root = await findRootContaining(target, tool.root.containing);
    if (root === undefined) return { ok: false, reason: `msiexec finished but no folder holds ${tool.root.containing}; the installer holds: ${await topNames(target)}` };
    return { ok: true, root };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

// ── one tool ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The result of one tool: `status` is fetched, skipped, refused, failed or not-unpacked. */
const result = (name, status, message, extra = {}) => ({ name, status, message, ...extra });

/** The archive for `tool`: the file `--from` points at, or a fresh download into `tmp`. Verified before it is returned. */
async function obtainArchive({ tool, tmp, from, deps, manifest }) {
  if (from !== undefined) {
    const file = path.join(from, tool.file);
    if (!existsSync(file)) throw new Error(`${tool.file} is not in ${from} (the manifest wants exactly that file name; it comes from ${tool.url})`);
    const checked = await verifyFile(file, tool, { keep: true });
    return { file, ...checked, source: 'a file given with --from' };
  }
  const file = path.join(tmp, tool.file);
  const host = new URL(tool.url).hostname;
  const sizeNote = tool.size === null ? '' : ` (${megabytes(tool.size)})`;
  deps.progress(`  downloading ${tool.file}${sizeNote} from ${host} ...`);
  await deps.download({ url: tool.url, dest: file, allowedHosts: manifest.allowedHosts, redirectHosts: manifest.redirectHosts, maxBytes: tool.maxBytes, expectedSize: tool.size ?? undefined, request: deps.request, timers: deps.timers });
  const checked = await verifyFile(file, tool);
  return { file, ...checked, source: host };
}

const markerOf = (name, tool, archive, files, at) => ({ schema: 1, tool: name, version: tool.version, kind: tool.kind, sha256: tool.sha256, sourceUrl: tool.url, archiveBytes: archive.bytes, fetchedAt: at, files });

async function fetchArchive(ctx) {
  const { name, tool, platformDir, deps, platform } = ctx;
  const folder = path.join(platformDir, name);
  const tmp = await makeTemp(platformDir, name);
  try {
    const archive = await obtainArchive({ tool, tmp, from: ctx.from, deps, manifest: ctx.manifest });
    const stage = path.join(tmp, 'stage');
    let files;
    if (tool.kind === 'zip') {
      const unpacked = await unzipFiles(archive.file, tool.files, stage, tool.limits);
      files = unpacked.files;
    } else {
      const msi = await unpackMsi({ msi: archive.file, tmp, tool, run: deps.run, env: deps.env, platform });
      if (!msi.ok) return await recordNotUnpacked(ctx, name, tool, msi, platformDir);
      await rename(msi.root, stage);
      files = [{ to: '.', size: (await measureTree(stage, tool.limits)).bytes }];
    }
    const missing = missingPrograms(stage, tool.provides, platform);
    if (missing.length > 0) {
      if (tool.kind === 'msi-admin') return await recordNotUnpacked(ctx, name, tool, { reason: `the unpacked installer lacks ${missing.join(', ')}` }, platformDir);
      throw new Error(`the archive was unpacked but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not among the files; the manifest and the archive disagree`);
    }
    await writeJson(path.join(stage, MARKER), markerOf(name, tool, archive, files, new Date(deps.now()).toISOString()));
    await deps.hooks?.beforeRename?.(name);
    await renameInto(stage, folder, deps.sleep);
    await clearState(platformDir, name);
    return result(name, 'fetched', `${tool.version}: fetched (${megabytes(archive.bytes)} from ${archive.source}, ${files.length} file${files.length === 1 ? '' : 's'}) -> ${folder}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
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
function choosePython(ctx) {
  const { name, tool, deps, platform } = ctx;
  const python = ctx.python ?? (deps.findPython ?? findPython)(deps.env, platform);
  if (python === undefined) {
    return { early: result(name, 'not-fetched', `${tool.version}: not fetched: no Python ${tool.pythonMinimum} or later on PATH (the Microsoft Store's stub is skipped); install Python and run this again, or pass --python=<python.exe>. ascmhl is only used by the tests`) };
  }
  const [major, minor] = tool.pythonMinimum.split('.');
  const check = deps.run(python, ['-I', '-c', `import sys; sys.exit(0 if sys.version_info >= (${major}, ${minor}) else 1)`], { timeout: 30_000 });
  if (check.error || check.status !== 0) return { early: result(name, 'not-fetched', `${tool.version}: not fetched: ${python} is not Python ${tool.pythonMinimum} or later (or did not answer)`) };
  return { python };
}

/** pip's last lines, for a message. */
const lastLines = (text) => (text ?? '').trim().split('\n').slice(-3).join(' | ');

/** Makes the environment and installs the hashed requirements into it; the failure's result, or undefined when both steps worked. */
function buildEnvironment(ctx, python, envDir, requirements) {
  const { name, tool, deps, platform } = ctx;
  const steps = [
    [python, ['-I', '-m', 'venv', '--clear', envDir], 'creating the environment'],
    [venvPython(envDir, platform), ['-I', '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--only-binary=:all:', '--require-hashes', '-r', requirements], 'installing the hashed requirements (pip downloads from PyPI over https)'],
  ];
  for (const [file, args, what] of steps) {
    deps.progress(`  ${what} ...`);
    const done = deps.run(file, args, { timeout: PIP_TIMEOUT_MS });
    if (done.error || done.status !== 0) {
      const how = done.error ? done.error.message : `exit ${done.status}`;
      const detail = lastLines(done.stderr);
      const tail = detail === '' ? '' : ': ' + detail;
      return result(name, 'failed', `${tool.version}: ${what} failed (${how})${tail}; the half-made ${envDir} is removed on the next run`);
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
    await rm(tmp, { recursive: true, force: true });
  }
}

async function fetchPipVenv(ctx) {
  const { name, tool, platformDir, platform } = ctx;
  const envDir = path.join(platformDir, `${name}-env`);
  const requirements = path.join(ctx.root, tool.requirements);
  const { python, early } = choosePython(ctx);
  if (early !== undefined) return early;
  if (existsSync(envDir)) {
    if (!existsSync(path.join(envDir, BUILDING_SENTINEL))) return result(name, 'refused', `${tool.version}: ${refusedMessage(envDir, 'is not an environment this command was building')}`);
    await rm(envDir, { recursive: true, force: true }); // an earlier run of this command that did not finish: its own half-built environment
  }
  await mkdir(envDir, { recursive: true });
  await writeFile(path.join(envDir, BUILDING_SENTINEL), 'a virtual environment tools:fetch is building\n');
  const failure = buildEnvironment(ctx, python, envDir, requirements);
  if (failure !== undefined) return failure;
  const suffix = platform === 'win32' ? '.exe' : '';
  const scripts = venvScripts(envDir, platform);
  const missing = tool.provides.filter((p) => !existsSync(path.join(scripts, p + suffix)));
  if (missing.length > 0) return result(name, 'failed', `${tool.version}: pip finished but made no ${missing.join(', ')} in ${scripts}`);
  await publishLaunchers(ctx, { python, envDir, requirementsSha256: hashText(readFileSync(requirements)) });
  await rm(path.join(envDir, BUILDING_SENTINEL), { force: true });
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

/** What the folder that is already there is, by the kind of tool: `{ state: 'in-place' }` or `{ state: 'different', why }`. */
function folderState({ name, tool, platform, root }, folder) {
  if (tool.kind !== 'pip-venv') return stateOfFolder(folder, name, tool, platform);
  return stateOfPip(folder, name, tool, platform, readFileSync(path.join(root, tool.requirements), 'utf8'));
}

// ── the run ──────────────────────────────────────────────────────────────────────────────────────────────────────────

async function fetchOne(ctx) {
  const { name, tool, platformDir } = ctx;
  const folder = path.join(platformDir, name);
  if (existsSync(folder)) {
    const here = await folderState(ctx, folder);
    if (here.state === 'in-place') {
      await clearState(platformDir, name);
      return result(name, 'skipped', `${tool.version}: already in place (${folder})`);
    }
    return result(name, 'refused', `${tool.version}: ${refusedMessage(folder, here.why)}`);
  }
  try {
    return tool.kind === 'pip-venv' ? await fetchPipVenv(ctx) : await fetchArchive(ctx);
  } catch (e) {
    return result(name, 'failed', `${tool.version}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The plan line of `--dry-run` for one tool: what, from where, how large, into what, and whether it is already there. */
async function planLine(name, tool, platformDir, platform, root) {
  const folder = path.join(platformDir, name);
  let here = 'to fetch';
  if (existsSync(folder)) {
    const checked = await folderState({ name, tool, platform, root }, folder);
    here = checked.state === 'in-place' ? 'already in place: would skip' : `there but ${checked.why}: would refuse`;
  }
  if (tool.kind === 'pip-venv') {
    const envDir = path.join(platformDir, `${name}-env`);
    return `${name} ${tool.version}: pip (PyPI, ${tool.requirements}, --require-hashes --only-binary=:all:) into ${envDir}, launchers in ${folder}; ${here}`;
  }
  const size = tool.size === null ? `up to ${megabytes(tool.maxBytes)}` : megabytes(tool.size);
  const how = tool.kind === 'msi-admin' ? 'msiexec /a (administrative install, no registration)' : 'unzip';
  return `${name} ${tool.version}: ${tool.url} (${size}, ${how}, SHA-256 ${tool.sha256.slice(0, 12)}...) into ${folder}; ${here}`;
}

function summaryOf(results) {
  const count = (status) => results.filter((r) => r.status === status).length;
  const parts = [['fetched', 'fetched'], ['skipped', 'already in place'], ['refused', 'refused'], ['failed', 'failed'], ['not-unpacked', 'did not unpack'], ['not-fetched', 'not fetched']]
    .filter(([status]) => count(status) > 0)
    .map(([status, words]) => `${count(status)} ${words} (${results.filter((r) => r.status === status).map((r) => r.name).join(', ')})`);
  return parts.join('; ');
}

const IN_PLACE = new Set(['fetched', 'skipped']);

/** What the command does for `--dry-run`: says what it would fetch and writes nothing. */
async function dryRun({ names, all, platformDir, platform, root, key }, deps) {
  deps.log(`tools:fetch --dry-run for ${key}: nothing is downloaded or written`);
  for (const name of names) deps.log(await planLine(name, all[name], platformDir, platform, root)); // NOSONAR S9382: in manifest order
  const total = names.reduce((sum, n) => sum + (all[n].size ?? all[n].maxBytes ?? 0), 0);
  deps.log(`total download: up to ${megabytes(total)}; the tools folder is ${platformDir}`);
  return { exitCode: 0, results: [] };
}

/** The tools the run is about, or the `{ exitCode, results }` that ends it at once (a broken manifest, no tools for the platform, an unknown --only name). */
function chooseTools(options, deps, key) {
  const problems = manifestProblems(deps.manifest);
  if (problems.length > 0) {
    for (const p of problems) deps.log(`manifest: ${p}`);
    return { end: { exitCode: 1, results: [] } };
  }
  const all = toolsOf(deps.manifest, key);
  if (Object.keys(all).length === 0) {
    deps.log(`tools:fetch: the manifest lists no tools for ${key} (it lists ${Object.keys(deps.manifest.platforms).join(', ')}); nothing was fetched`);
    return { end: { exitCode: 1, results: [] } };
  }
  const unknown = (options.only ?? []).filter((n) => !(n in all));
  if (unknown.length > 0) {
    deps.log(`tools:fetch: --only names ${unknown.join(', ')}; the tools for ${key} are ${Object.keys(all).join(', ')}`);
    return { end: { exitCode: 2, results: [] } };
  }
  return { all, names: Object.keys(all).filter((n) => options.only === undefined || options.only.includes(n)) };
}

/**
 * The command. `options`: `{ root, platform, arch, only, from, dryRun, python }`. `deps`: `manifest`, `download`, `run(file, args, { timeout })`
 * (spawnSync's result shape), `now()` (ms), `sleep(ms)`, `env`, `log(line)` (the lines of the result, stdout), `progress(line)` (stderr),
 * and the test seams `request`, `timers`, `hooks`, `findPython`. Resolves with `{ exitCode, results }`.
 */
export async function fetchTools(options, deps) {
  const { root, platform, arch } = options;
  const key = platformKey(platform, arch);
  const { all, names, end } = chooseTools(options, deps, key);
  if (end !== undefined) return end;
  const platformDir = vendorToolsDir(root, key);
  if (options.dryRun === true) return dryRun({ names, all, platformDir, platform, root, key }, deps);
  await mkdir(platformDir, { recursive: true });
  for (const line of await cleanLeftovers(platformDir, deps.now)) deps.progress(line);
  const results = [];
  for (const name of names) {
    const ctx = { name, tool: all[name], platformDir, platform, root, deps, manifest: deps.manifest, from: options.from, python: options.python };
    const done = await fetchOne(ctx); // NOSONAR S9382: one tool after the other, so the output and the disk use stay readable
    results.push(done);
    deps.log(`${done.status.padEnd(12)} ${done.name}: ${done.message}`);
  }
  const ok = results.every((r) => IN_PLACE.has(r.status));
  deps.log(`tools:fetch ${ok ? 'done' : 'INCOMPLETE'}: ${summaryOf(results)}. Tools folder: ${platformDir}`);
  return { exitCode: ok ? 0 : 1, results };
}

// ── the command line ─────────────────────────────────────────────────────────────────────────────────────────────────

const USAGE = 'usage: tools-fetch.mjs [--dry-run] [--only=<tool>[,<tool>...]] [--from=<folder>] [--python=<python.exe>] [--for=<platform>-<arch> (with --dry-run)]';

const VALUED = {
  '--only': (value) => ({ only: value.split(',').map((s) => s.trim()).filter(Boolean) }),
  '--from': (value) => ({ from: path.resolve(value) }),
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
    run: (file, args, { timeout }) => spawnSync(file, args, { encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env }),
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
