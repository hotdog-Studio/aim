// scripts/ci-images-base.mjs — the Windows stage chooses its base image by evidence (ruling R1157), early, before the 40-minute part of the build.
//
//   node scripts/ci-images.mjs base win     (needs SHA)
//
// 1. From the PE import tables of every program the image ships (scripts/pe-imports.mjs, run on the agent's host over vendor/tools/win32-x64, nothing run):
//    the system DLL names they need and that are not shipped beside them (`needed`: static imports; `wanted`: names only a delay-load table holds, which
//    fail a program only when it calls into them).
// 2. For each candidate base in scripts/windows-bases.json, in order: free disk first, `docker pull` (unless it is already on the agent), ONE short
//    Hyper-V container that lists C:\Windows\System32 (and the .NET Framework 4 folder), a table of what is present and what is MISSING, and the first
//    candidate with every needed DLL present wins. A rejected candidate that this build pulled is removed by name (one that was there before is not).
//    No candidate: the stage fails here, in minutes, with the whole table.
// 3. The choice is written to dist/win-base.json; `build win` reads it and passes it to `docker build` as `--build-arg BASE=<ref>` and as a label.
//
// A file listing says that a DLL is THERE, not that a program starts with it (a DLL can be present and fail to initialise): the start check stays the proof.
// Everything that touches docker, the disk or the clock is injected (scripts/ci-images-base.test.mjs); `main` of ci-images.mjs wires the real ones.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { neededDlls } from './pe-imports.mjs';

export const BASES_FILE = path.join(import.meta.dirname, 'windows-bases.json');
/** Where the choice is kept for `build win` (dist/ is git-ignored and `build:app` only clears dist/aim). */
export const STATE_FILE = path.join('dist', 'win-base.json');

const REF = /^mcr\.microsoft\.com\/windows[\w/.-]*:[\w.-]+$/;
const GB = 1e9;

/** The candidate list: `{ candidates: [{ ref, compressedGB, minFreeGB }], buildFreeGB }`; a malformed file is a thrown message. */
export function loadBases(file = BASES_FILE, read = (f) => readFileSync(f, 'utf8')) {
  const bases = JSON.parse(read(file));
  if (!Array.isArray(bases.candidates) || bases.candidates.length === 0) throw new Error(`${file} lists no candidate base`);
  for (const c of bases.candidates) {
    if (!REF.test(c.ref ?? '') || !(c.minFreeGB > 0) || !(c.compressedGB > 0)) throw new Error(`${file}: '${c.ref}' is not a Microsoft Container Registry Windows image with sizes`);
  }
  if (!(bases.buildFreeGB > 0)) throw new Error(`${file} has no buildFreeGB`);
  if (!Array.isArray(bases.installedByDockerfile)) throw new Error(`${file} has no installedByDockerfile list`);
  return bases;
}

/** The first `<name>.exe` in a tool's folder or below it (four levels at most), or undefined. */
function findExe(dir, name, depth = 0) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const hit = entries.find((e) => e.isFile() && e.name.toLowerCase() === `${name}.exe`);
  if (hit !== undefined) return path.join(dir, hit.name);
  if (depth >= 4) return undefined;
  for (const e of entries.filter((x) => x.isDirectory())) {
    const found = findExe(path.join(dir, e.name), name, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Every program the manifest ships for win32-x64 (`provides` of each shipped tool), found under `toolsDir/<tool>`: `{ programs, missing }`. */
export function shippedPrograms({ manifest, toolsDir }) {
  const tools = Object.entries(manifest?.platforms?.['win32-x64']?.tools ?? {}).filter(([, tool]) => tool.ships === true);
  const programs = [];
  const missing = [];
  for (const [tool, { provides = [tool] }] of tools) {
    for (const name of provides) {
      const found = findExe(path.join(toolsDir, tool), name);
      if (found === undefined) missing.push(`${name} (in ${path.join(toolsDir, tool)})`);
      else programs.push(found);
    }
  }
  return { programs, missing };
}

/** Free space of the drive Docker's data root is on: `{ dir, bytes }`. `statfs(dir)` is fs.statfsSync's shape. */
export function freeSpace({ run, statfs }) {
  const dir = run(['info', '--format', '{{.DockerRootDir}}'], { timeoutMs: 60_000 }).trim();
  const s = statfs(dir);
  return { dir, bytes: s.bavail * s.bsize };
}

const gb = (bytes) => `${(bytes / GB).toFixed(1)} GB`;

/** The `docker run` that lists what the base holds: System32 and the .NET Framework 4 folder, ended by END so a cut answer is known. One short Hyper-V container. */
export function listingArgs({ ref, name, runFlags }) {
  const script = String.raw`dir /b C:\Windows\System32 & echo ---- & dir /b C:\Windows\Microsoft.NET\Framework64\v4.0.30319 2>nul & echo END`;
  return ['run', '--rm', '--name', name, ...runFlags, ref, 'cmd', '/c', script];
}

/** The two folder listings out of the container's answer, as sets of lower-case names; a cut answer is a thrown message. */
export function parseListing(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter(Boolean);
  const sep = lines.indexOf('----');
  const end = lines.lastIndexOf('end');
  if (sep < 0 || end < sep) throw new Error('the container\'s listing is cut short (no end marker)');
  return { system: new Set(lines.slice(0, sep)), dotnet: new Set(lines.slice(sep + 1, end)) };
}

/** The CLR of .NET Framework 4 (what aim-helper.exe, compiled by csc, runs on): mscoree.dll in System32, clr.dll and mscorlib.dll in its folder. */
const dotnetPresent = (listing) => listing.system.has('mscoree.dll') && listing.dotnet.has('clr.dll') && listing.dotnet.has('mscorlib.dll');

/** What one candidate's listing says about the needed and the wanted DLLs and the .NET Framework: the lists of names that are MISSING. */
export function assess({ needed, wanted, listing }) {
  const absent = (names) => [...names].filter((n) => !listing.system.has(n)).sort((a, b) => a.localeCompare(b));
  return { missingNeeded: absent(needed.keys()), missingWanted: absent(wanted.keys()), dotnet: dotnetPresent(listing) };
}

const byWords = (programs) => (programs.length > 3 ? `${programs.slice(0, 3).join(', ')} and ${programs.length - 3} more` : programs.join(', '));

/** One cell: present, MISSING, or "not tested" for a candidate that could not be listed. */
const cell = (result, key, name) => {
  if (result.listed !== true) return 'not tested';
  return result[key].includes(name) ? 'MISSING' : 'present';
};

const dotnetCell = (result) => {
  if (result.listed !== true) return 'not tested';
  return result.dotnet ? 'present' : 'MISSING';
};

/** The table the stage prints: a row per needed DLL, per wanted DLL and the .NET Framework, a column per candidate tried so far. */
export function renderTable(results, { needed, wanted }) {
  const rows = [
    ...[...needed].sort(([a], [b]) => a.localeCompare(b)).map(([name, by]) => [`${name}  (needed: ${byWords(by)})`, (r) => cell(r, 'missingNeeded', name)]),
    ...[...wanted].sort(([a], [b]) => a.localeCompare(b)).map(([name, by]) => [`${name}  (wanted, delay-load: ${byWords(by)})`, (r) => cell(r, 'missingWanted', name)]),
    ['.NET Framework 4 CLR  (wanted: aim-helper.exe)', dotnetCell],
  ];
  const heads = results.map((r) => r.ref.replace('mcr.microsoft.com/', ''));
  const width = Math.max(...rows.map(([label]) => label.length), 'DLL'.length);
  const widths = heads.map((h) => Math.max(h.length, 'not tested'.length));
  const line = (label, cells) => `  ${label.padEnd(width)}  ${cells.map((c, i) => c.padEnd(widths[i])).join('  ')}`.trimEnd();
  return ['base candidates:', line('DLL', heads), ...rows.map(([label, of]) => line(label, results.map((r) => of(r))))].join('\n');
}

/** A disk that is too full for a pull: ends the stage (a rejected candidate would not help). */
export class DiskError extends Error {}

/** Free space before a pull or a build: said in the log, refused under `needGB`. Returns the bytes free. */
function checkDisk({ needGB, what }, deps) {
  const free = freeSpace(deps);
  deps.log(`base check: free space on ${free.dir}'s drive before ${what}: ${gb(free.bytes)} (at least ${needGB} GB wanted; an estimate, GB = 10^9 bytes)`);
  if (free.bytes < needGB * GB) {
    throw new DiskError(`only ${gb(free.bytes)} is free on the drive of ${free.dir}, and ${what} needs at least ${needGB} GB (the unpacked layers are larger than the compressed ones; this is an estimate): free some space on the agent (docker image rm of a base you no longer use) and run again`);
  }
  return free.bytes;
}

/** Whether the image is on the agent already (then this build did not pull it and must not remove it). */
function isLocal(ref, { run }) {
  try {
    run(['image', 'inspect', '--format', '{{.Id}}', ref], { timeoutMs: 60_000, quiet: true });
    return true;
  } catch {
    return false;
  }
}

/** Pulls `candidate` after the disk check, and says how much the pull took. */
function pull(candidate, deps) {
  const before = checkDisk({ needGB: candidate.minFreeGB, what: `pulling ${candidate.ref} (${candidate.compressedGB} GB compressed)` }, deps);
  // 45 minutes per pull: two pulls (a rejected first candidate, then the second) are 90, and the rest of the Windows stage is about 55 (install, tools:fetch, build:app, build, check),
  // so the worst case stays under the stage's 150-minute bound; 45 minutes is 2.5 MB/s for the 6.7 GB layers (an estimate: no log of a Windows pull has timestamps)
  deps.run(['pull', candidate.ref], { show: true, timeoutMs: 45 * 60_000 });
  const after = freeSpace(deps).bytes;
  deps.log(`base check: free space after the pull: ${gb(after)} (the pull took ${gb(before - after)} of the drive)`);
}

/** The one short container: lists the candidate's folders. Whatever it leaves behind (a timeout) is removed by name. */
function listContainer(candidate, deps) {
  const { run, name, runFlags, removeContainer } = deps;
  try {
    return parseListing(run(listingArgs({ ref: candidate.ref, name, runFlags }), { timeoutMs: 300_000 }));
  } finally {
    removeContainer({ run, name });
  }
}

/** Removes a rejected candidate this build pulled; a failed removal is a WARNING (the disk is what is at stake). */
function discard(candidate, { run, log }) {
  try {
    run(['image', 'rm', candidate.ref], { timeoutMs: 120_000 });
    log(`base check: ${candidate.ref} removed (this build pulled it and it was rejected)`);
  } catch (error) {
    log(`WARNING base check: ${candidate.ref} was rejected and could not be removed: ${String(error.message).split('\n')[0]}`);
  }
}

const sentence = (result) => {
  if (result.listed !== true) return `could not be used: ${result.reason}`;
  if (result.missingNeeded.length > 0) return `is missing ${result.missingNeeded.length} DLL(s) the shipped programs need: ${result.missingNeeded.join(', ')}`;
  return 'has every DLL the shipped programs need';
};

/** One candidate: made local (pulled, after the disk check), listed, judged; a pull or a start that fails rejects it in words. */
function tryCandidate(candidate, deps) {
  const { log } = deps;
  const local = isLocal(candidate.ref, deps);
  let result;
  try {
    if (local) checkDisk({ needGB: deps.buildFreeGB, what: `building on ${candidate.ref} (already on the agent, not pulled)` }, deps);
    else pull(candidate, deps);
    result = { ref: candidate.ref, listed: true, ...assess({ ...deps, listing: listContainer(candidate, deps) }) };
  } catch (error) {
    if (error instanceof DiskError) throw error;
    result = { ref: candidate.ref, listed: false, reason: String(error.message).split('\n')[0].slice(0, 300) };
  }
  result.ok = result.listed && result.missingNeeded.length === 0;
  result.pulledByUs = !local;
  log(`base check: ${candidate.ref} ${sentence(result)}`);
  if (result.listed && result.missingWanted.length > 0) log(`base check: ${candidate.ref} lacks the delay-load (wanted) DLL(s) ${result.missingWanted.join(', ')}: a program fails only when it calls into them`);
  if (result.listed && !result.dotnet) log(`base check: ${candidate.ref} has no .NET Framework 4 CLR: aim-helper.exe cannot run there, and AIM goes on without it with one alert ("The Windows helper could not be started"), which is not a failure of the image`);
  if (!result.ok && result.pulledByUs) discard(candidate, deps);
  return result;
}

/**
 * Tries the candidates in order and returns `{ ref, results }` for the first with every needed DLL present; throws, with the table of all of them,
 * when none has. `deps`: `{ candidates, buildFreeGB, needed, wanted, run, statfs, log, name, runFlags, removeContainer }`.
 */
export function chooseBase(deps) {
  const results = [];
  for (const candidate of deps.candidates) {
    const result = tryCandidate(candidate, deps);
    results.push(result);
    deps.log(renderTable(results, deps));
    if (result.ok) return { ref: candidate.ref, results };
  }
  throw new Error(`none of the candidate bases has every system DLL the shipped programs need (the first column of the table is what a base would have to hold); the stage stops here so the build does not run for an hour on a base that cannot start them:\n${renderTable(results, deps)}`);
}

/** What `build win` reads: the chosen base, or a thrown message that says to run `base win` first. */
export function readChosenBase(read = (f) => readFileSync(f, 'utf8')) {
  let state;
  try {
    state = JSON.parse(read(STATE_FILE));
  } catch {
    throw new Error(`${STATE_FILE} is missing or unreadable: run 'node scripts/ci-images.mjs base win' before 'build win' (it chooses the base image)`);
  }
  if (!REF.test(state.ref ?? '')) throw new Error(`${STATE_FILE} does not name a base image`);
  return state.ref;
}

/** The programs' DLL needs for the stage: `{ needed, wanted, apiSets, programs }`, or a thrown message when a shipped program is not in the tools folder. */
export function shippedNeeds({ manifest, toolsDir, installedByDockerfile = [] }) {
  const { programs, missing } = shippedPrograms({ manifest, toolsDir });
  if (missing.length > 0) throw new Error(`these shipped programs are not in the fetched tools folder (did corepack pnpm tools:fetch complete?):\n- ${missing.join('\n- ')}`);
  const found = neededDlls({ programs });
  for (const name of installedByDockerfile) {
    found.needed.delete(name);
    found.wanted.delete(name);
  }
  return { ...found, programs, installedByDockerfile };
}

/** The line that says what was read, for the log. */
export const needsLine = ({ needed, wanted, apiSets, programs, installedByDockerfile = [] }) =>
  `base check: ${programs.length} shipped programs read: ${needed.size} system DLL name(s) needed, ${wanted.size} only wanted (delay-load), ${apiSets} api-ms-win-*/ext-ms-win-* name(s) and the ${installedByDockerfile.length} Visual C++ runtime DLL(s) the Dockerfile installs left out`;
