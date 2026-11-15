// scripts/ci-images-base.mjs — the Windows stage chooses its base image by evidence (ruling R1157), early, before the 40-minute part of the build.
//
//   node scripts/ci-images.mjs base win     (needs SHA)
//
// 1. From the PE import tables of every program the image ships (scripts/pe-imports.mjs, run on the agent's host over vendor/tools/win32-x64, nothing run):
//    the system DLL names they need and that are not shipped beside them (`needed`: static imports; `wanted`: names only a delay-load table holds, which
//    fail a program only when it calls into them).
// 2. For each candidate base in scripts/windows-bases.json, in order: free disk first, `docker pull` (unless it is already on the agent), ONE short
//    Hyper-V container that lists C:\Windows\System32 (and the .NET Framework 4 folder), a table of what is present and what is MISSING, and the first
//    candidate with every needed DLL present wins. A candidate that was LISTED and lacks a needed DLL is removed by name when this build pulled it (one that was there before is not).
//    No candidate: the stage fails here with the whole table. That is after the pulls, not "in minutes": on a fresh agent about 45 to 75 minutes of the stage
//    have passed by then (install, tools:fetch and up to two pulls of 10 to 25 minutes, estimates), but before the 40-minute build and the start check.
//    What moves the check on to the next candidate: the listing shows a needed DLL missing, or the engine answers the container with an error (the client-host
//    refusal 0xc0370101, any HCS error: see `isDaemonRefusal`). A base the engine refused is KEPT, not removed (a refusal for lack of memory or disk says nothing
//    against it), and the final message tells apart "every candidate lacks a DLL", "every candidate refused by the engine" and a mix. A failed pull (after one retry), a listing that cannot be read and a container that times out say
//    nothing about the base: they fail the stage with the daemon's own words and keep whatever was pulled, so the network does not decide the base.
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

const positive = (value) => typeof value === 'number' && value > 0;

/**
 * The candidate list: `{ candidates: [{ ref, compressedGB, minFreeGB }], buildFreeGB, installedByDockerfile }` where `installedByDockerfile` is a RegExp (the
 * names of the Visual C++ runtime family the Dockerfile installs); a malformed file is a thrown message.
 */
export function loadBases(file = BASES_FILE, read = (f) => readFileSync(f, 'utf8')) {
  const bases = JSON.parse(read(file));
  if (!Array.isArray(bases.candidates) || bases.candidates.length === 0) throw new Error(`${file} lists no candidate base`);
  for (const c of bases.candidates) {
    if (!REF.test(c.ref ?? '') || !positive(c.minFreeGB) || !positive(c.compressedGB)) throw new Error(`${file}: '${c.ref}' is not a Microsoft Container Registry Windows image with sizes`);
  }
  if (!positive(bases.buildFreeGB)) throw new Error(`${file} has no buildFreeGB`);
  if (typeof bases.installedByDockerfile !== 'string') throw new Error(`${file} has no installedByDockerfile pattern`);
  return { ...bases, installedByDockerfile: new RegExp(bases.installedByDockerfile) };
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

/**
 * Free space of the drive Docker's data root is on: `{ dir, bytes }`, or `{ dir, error }` when it cannot be read. The data root (`C:\ProgramData\docker`) is
 * readable by Administrators and SYSTEM only, and `statfs` on a folder the agent's account cannot open fails with EPERM, so the DRIVE ROOT is asked (it answers
 * for any user, and is the same figure). `statfs(dir)` is fs.statfsSync's shape. A failure is a finding, not a verdict on a base: the caller says it and goes on.
 */
export function freeSpace({ run, statfs }) {
  let dir = 'Docker\'s data root';
  try {
    dir = run(['info', '--format', '{{.DockerRootDir}}'], { timeoutMs: 60_000 }).trim();
    const s = statfs(path.win32.parse(dir).root);
    return { dir, bytes: s.bavail * s.bsize };
  } catch (error) {
    return { dir, error: String(error.message).split('\n')[0].slice(0, 200) };
  }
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

/** Ends the stage with a message that says nothing about any base (a failed pull, a listing that cannot be read, a container that timed out): the network or the engine must not decide which base a release is built on. */
export class BaseCheckError extends Error {}

/** A disk that is too full for a pull: ends the stage (a rejected candidate would not help). */
export class DiskError extends BaseCheckError {}

/** The first line of an error's message, as the reason in a log line; the `docker <verb> exited N: ` prefix of the runner is dropped so the daemon's sentence is what is left. */
const reasonOf = (error) => String(error.message).split('\n')[0].replace(/^docker \w+ exited \d+: /, '').slice(0, 300);

/**
 * What moves the check on to the next candidate: ANY answer of the daemon to `docker run` ("Error response from daemon"), not only the client-host refusal
 * (0xc0370101, "the operating system of the container does not match the operating system of the host"). It is broad on purpose: nobody has seen the wording
 * of the real refusal on this engine, and a refusal that a narrow match missed would stop the stage and never reach the second candidate, which costs a 95-minute
 * run. The price is that an answer that says nothing about the base (out of memory or disk at container creation, an HCS error) also counts. That is why a
 * leftover container of the same name is removed BEFORE the listing (no name conflict), why a refused base is KEPT (never removed: only a base that was
 * LISTED and lacks a needed DLL is), and why the final message tells "every candidate refused by the engine" apart from "every candidate lacks a DLL".
 */
export const isDaemonRefusal = (error) => /Error response from daemon/i.test(String(error.message));

/** Free space before a pull or a build: said in the log, refused under `needGB`. Returns the bytes free, or undefined when they cannot be read (said, not refused). */
function checkDisk({ needGB, what }, deps) {
  const free = freeSpace(deps);
  if (free.bytes === undefined) {
    deps.log(`base check: free space could not be read (${free.error}); ${what} goes ahead without the disk check`);
    return undefined;
  }
  deps.log(`base check: free space on the drive of ${free.dir} before ${what}: ${gb(free.bytes)} (at least ${needGB} GB wanted; an estimate, GB = 10^9 bytes)`);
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

/** One `docker pull`: its output is captured (its stderr's first line is the daemon's own words when it fails) and the last line is said. */
function pullOnce(candidate, deps) {
  // 45 minutes per attempt is 2.5 MB/s for the 6.7 GB layers (an estimate: no log of a Windows pull has timestamps). The worst case is FOUR attempts, two per
  // candidate with the retry, 180 minutes, which is over the stage's 150-minute bound (Jenkinsfile `onAgent('windows-x64', 150)`): the stage timeout ends the
  // stage first and the build fails with that echo ("agent 'windows-x64': the stage failed or did not finish within 150 minutes: <the abort>"). Not changed: four
  // attempts that all run to their bound mean a dead link to the registry, the stage fails either way, and a lower bound (30 minutes, 3.7 MB/s) would not make
  // four attempts fit either (4 x 30 + the roughly 50 minutes of the other steps is 170). The fits that matter: one pull that succeeds (any of the first attempts
  // that finishes within 45 minutes) plus the rest is about 80 to 95 minutes, and a first candidate that is rejected with a second pull is about 115 to 120.
  const output = deps.run(['pull', candidate.ref], { both: true, timeoutMs: 45 * 60_000 });
  const last = String(output).split(/\r?\n/).map((l) => l.trim()).findLast(Boolean);
  if (last !== undefined) deps.log(`base check: docker pull: ${last}`);
}

/** The second and last attempt of a pull: its failure ends the stage with the daemon's words. */
function pullAgain(candidate, deps) {
  try {
    pullOnce(candidate, deps);
  } catch (error) {
    throw new BaseCheckError(`pulling ${candidate.ref} failed twice, so the stage stops (a failed pull says nothing about the base, and what was pulled is kept): ${reasonOf(error)}`);
  }
}

/**
 * Pulls `candidate` after the disk check, once more when it fails, and says how much the pull took. A pull that fails twice ends the stage with the daemon's
 * words and keeps whatever was pulled: it says nothing about the base.
 */
function pull(candidate, deps) {
  const before = checkDisk({ needGB: candidate.minFreeGB, what: `pulling ${candidate.ref} (${candidate.compressedGB} GB compressed)` }, deps);
  try {
    pullOnce(candidate, deps);
  } catch (error) {
    deps.log(`base check: pulling ${candidate.ref} failed (${reasonOf(error)}); trying once more`);
    pullAgain(candidate, deps);
  }
  const after = freeSpace(deps).bytes;
  if (before !== undefined && after !== undefined) deps.log(`base check: free space after the pull: ${gb(after)} (the pull took ${gb(before - after)} of the drive)`);
}

/**
 * The one short container: lists the candidate's folders. Returns `{ listing }`, or `{ refused }` with the daemon's sentence when the daemon will not create
 * or start a container from this base on this host (evidence about the base). Any other failure (a timeout, a non-daemon error, a listing that cannot be read)
 * says nothing about the base and ends the stage. Whatever the container leaves behind is removed by name.
 */
function listContainer(candidate, deps) {
  const { run, name, runFlags, removeContainer } = deps;
  removeContainer({ run, name });
  let text;
  try {
    text = run(listingArgs({ ref: candidate.ref, name, runFlags }), { both: true, timeoutMs: 300_000 });
  } catch (error) {
    if (isDaemonRefusal(error)) return { refused: reasonOf(error) };
    throw new BaseCheckError(`the listing container of ${candidate.ref} failed in a way that says nothing about the base, so the stage stops: ${reasonOf(error)}`);
  } finally {
    removeContainer({ run, name });
  }
  try {
    return { listing: parseListing(text) };
  } catch (error) {
    throw new BaseCheckError(`the listing from ${candidate.ref} could not be read (${error.message}), which says nothing about the base, so the stage stops`);
  }
}

/** The size on disk of an image, from `docker image inspect`, as words; "its size is not known" when the engine does not say. */
function sizeWords(ref, { run }) {
  try {
    const bytes = Number(String(run(['image', 'inspect', '--format', '{{.Size}}', ref], { timeoutMs: 60_000, quiet: true })).trim());
    return bytes > 0 ? `${gb(bytes)} on disk` : 'its size is not known';
  } catch {
    return 'its size is not known';
  }
}

/** A candidate the engine refused is KEPT: a refusal for lack of memory or disk says nothing against the base, and removing a 6.7 GB pull to pull it again next run is the wrong default. */
function keepRefused(candidate, deps) {
  deps.log(`base check: ${candidate.ref} is KEPT on the agent (${sizeWords(candidate.ref, deps)}): a refusal by the engine says nothing against the base; free the space by hand with \`docker image rm ${candidate.ref}\` if it is not wanted`);
}

/** Removes a rejected candidate this build pulled; a failed removal is a WARNING (the disk is what is at stake). */
function discard(candidate, { run, log }) {
  try {
    run(['image', 'rm', candidate.ref], { timeoutMs: 120_000 });
    log(`base check: ${candidate.ref} removed (this build pulled it and it was rejected)`);
  } catch (error) {
    log(`WARNING base check: ${candidate.ref} was rejected and could not be removed: ${reasonOf(error)}`);
  }
}

const sentence = (result) => {
  if (result.listed !== true) return `was refused by the engine on this host: ${result.reason}`;
  if (result.missingNeeded.length > 0) return `is missing ${result.missingNeeded.length} DLL(s) the shipped programs need: ${result.missingNeeded.join(', ')}`;
  return 'has every DLL the shipped programs need';
};

/** What is said about a candidate that was listed: the wanted DLLs and the .NET Framework are information, not a verdict. */
function sayExtras(result, { log }) {
  if (result.listed !== true) return;
  if (result.missingWanted.length > 0) log(`base check: ${result.ref} lacks the delay-load (wanted) DLL(s) ${result.missingWanted.join(', ')}: a program fails only when it calls into them`);
  if (!result.dotnet) log(`base check: ${result.ref} has no .NET Framework 4 CLR: aim-helper.exe cannot run there, and AIM goes on without it with one alert ("The Windows helper could not be started"), which is not a failure of the image`);
}

/**
 * One candidate: made local (pulled, after the disk check), listed, judged. Only two outcomes move the check on: the listing shows a needed DLL missing (the base
 * is removed if this build pulled it), or the daemon answers the container with an error (the base is KEPT). Everything else that goes wrong ends the stage
 * (BaseCheckError) and keeps what was pulled.
 */
function tryCandidate(candidate, deps) {
  const local = isLocal(candidate.ref, deps);
  if (local) checkDisk({ needGB: deps.buildFreeGB, what: `building on ${candidate.ref} (already on the agent, not pulled)` }, deps);
  else pull(candidate, deps);
  const got = listContainer(candidate, deps);
  const result = got.refused === undefined ? { ref: candidate.ref, listed: true, ...assess({ ...deps, listing: got.listing }) } : { ref: candidate.ref, listed: false, reason: got.refused };
  result.ok = result.listed && result.missingNeeded.length === 0;
  result.pulledByUs = !local;
  deps.log(`base check: ${candidate.ref} ${sentence(result)}`);
  sayExtras(result, deps);
  if (!result.listed) keepRefused(candidate, deps);
  else if (!result.ok && result.pulledByUs) discard(candidate, deps);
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
  throw new Error(`${failureHeadline(results)}\n${renderTable(results, deps)}`);
}

/** Each candidate, in the daemon's own sentences or as the DLLs it lacks, one line apiece. */
const perCandidate = (results) => results.map((r) => `- ${r.ref}: ${sentence(r)}`).join('\n');

/**
 * What the failure says, by what happened: every candidate listed and lacking a DLL (the table is the answer), every candidate refused by the engine (nothing is
 * known about the DLLs: the agent's engine or resources are the subject), or a mix (both are said). Never "none has every DLL" when no candidate was listed.
 */
export function failureHeadline(results) {
  const refused = results.filter((r) => r.listed !== true);
  const when = 'the stage stops here, after the pulls and before the long build, so it does not run for another hour on a base that cannot start the programs';
  if (refused.length === 0) return `none of the candidate bases has every system DLL the shipped programs need (the table is what a base would have to hold); ${when}:\n${perCandidate(results)}`;
  if (refused.length === results.length) {
    return `the engine refused to create or start a container from EVERY candidate base, so no base could be listed and nothing is known about their DLLs: this is about the agent's engine, its host or its resources (memory, disk, Hyper-V, the client-host rule), not about DLLs; the refused bases were kept on the agent; ${when}:\n${perCandidate(results)}`;
  }
  return `no candidate base is usable: some were listed and lack DLLs the shipped programs need, and some were refused by the engine (so nothing is known about their DLLs; they were kept on the agent); ${when}:\n${perCandidate(results)}`;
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

/**
 * The programs' DLL needs for the stage: `{ needed, wanted, apiSets, programs, installed, problems }`, or a thrown message when a shipped program is not in the
 * fetched tools folder. `installedByDockerfile` is a RegExp over the names of the Visual C++ runtime family: matching names are left out (`installed` lists
 * them). `problems` are files that could not be read or parsed: said by the caller, never fatal.
 */
export function shippedNeeds({ manifest, toolsDir, installedByDockerfile = /$^/ }) {
  const { programs, missing } = shippedPrograms({ manifest, toolsDir });
  if (missing.length > 0) throw new Error(`these shipped programs are not in the fetched tools folder (did corepack pnpm tools:fetch complete?):\n- ${missing.join('\n- ')}`);
  const found = neededDlls({ programs });
  const installed = [...found.needed.keys(), ...found.wanted.keys()].filter((name) => installedByDockerfile.test(name));
  for (const name of installed) {
    found.needed.delete(name);
    found.wanted.delete(name);
  }
  return { ...found, programs, installed: [...new Set(installed)] };
}

/** The line that says what was read, for the log. */
export const needsLine = ({ needed, wanted, apiSets, programs, installed = [] }) =>
  `base check: ${programs.length} shipped programs read: ${needed.size} system DLL name(s) needed, ${wanted.size} only wanted (delay-load), ${apiSets} api-ms-win-*/ext-ms-win-* name(s) and ${installed.length} Visual C++ runtime DLL name(s) (the family the Dockerfile installs) left out`;
