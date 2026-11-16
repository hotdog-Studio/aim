// scripts/ci-images-base.mjs — the Windows stage chooses its base image by evidence (ruling R1157), early, before the 40-minute part of the build.
//
//   node scripts/ci-images.mjs base win     (needs SHA)
//
// WHEN it runs (R1160, D100): at the START of the Windows agent's work in a build that makes the platform images (main, or a branch build that asked), in the Jenkinsfile's
// `Windows base: windows-x64` stage (engine check, sweep, install, tools:fetch, this), beside the controller's tests, so a base that cannot be had fails the platform build early;
// the `Image: windows-x64` stage, in the same node block and workspace, runs it again with WIN_BASE set to the base that stage chose, which is on the agent by then,
// so that second run is the listing and the disk check only. Build 6 (8415c9f) did it last, after the gate, and its pull ran into a 45-minute bound twice, unseen.
//
// 1. From the PE import tables of every program the image ships (scripts/pe-imports.mjs, run on the agent's host over vendor/tools/win32-x64, nothing run):
//    the system DLL names they need and that are not shipped beside them (`needed`: static imports; `wanted`: names only a delay-load table holds, which
//    fail a program only when it calls into them).
// 2. For each candidate base in scripts/windows-bases.json, in order: free disk first, `docker pull` (unless it is already on the agent), ONE short
//    Hyper-V container that lists C:\Windows\System32 (and the .NET Framework 4 folder), a table of what is present and what is MISSING, and the first
//    candidate with every needed DLL and the .NET Framework 4 CLR present wins (the CLR runs aim-helper.exe, the image's entry since Task WINSTOP: without it the
//    image does not start). A candidate that was LISTED and lacks a needed DLL or the CLR is removed by name when this build pulled it (one that was there before is not).
//    A pull's output is shown as it comes (every line with the minutes since it began, a line at least every 5 minutes when docker is silent: R1161); a pull has ONE
//    bound of 120 minutes for both its attempts, is retried once only when it failed with an error and at least 60 minutes of the bound are left, and is never retried when the bound ended it. The free disk
//    is read with up to three `docker info` tries and, failing those, from the workspace's drive (R1162), and `docker system df` / `docker image ls` are shown first.
//    No candidate: the stage fails here with the whole table: after the pulls, but at the START of the build (the early stage), not after the quality gate.
//    What moves the check on to the next candidate: the listing shows a needed DLL or the .NET Framework 4 CLR missing, or the engine answers the container with an error (the client-host
//    refusal 0xc0370101, any HCS error: see `isDaemonRefusal`). A base the engine refused is KEPT, not removed (a refusal for lack of memory or disk says nothing
//    against it), and the final message tells apart "every candidate lacks a DLL", "every candidate refused by the engine" and a mix. A failed pull (after one retry), a pull that ran into its bound, a listing that cannot be read and a container that times out say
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

const MIN = 60_000;
/**
 * The bound of ONE pull, both attempts together (R1161): 150 minutes. Build 6 (8415c9f) showed a pull of the 6.7 GB base that did not finish in 45 minutes, twice, on
 * a 2-core VM with 8 GB; a pull cannot be resumed (see `boundFailure`), so a bound that is too short only repeats the work. Build 8 (a29ae2e) then pulled the base in 51.9 minutes,
 * once, so 150 is 2.9 times one measurement (the unpack is CPU- and disk-bound on that VM and varies with the load; the bound was 120 until the final review of Sprint 18).
 */
export const PULL_BOUND_MS = 150 * MIN;
/**
 * A failed attempt is tried once more only when at least HALF of the pull's bound is left (75 minutes). Why 75: a second attempt given less than the time the first
 * needed is the same loss, later. With less left the stage stops with the FIRST attempt's error and says so. What is known now: build 6's pulls did not finish in 45
 * minutes, and build 8 (a29ae2e) pulled `windows/server:ltsc2025` in 51.9 minutes, once, on one agent (both layers downloaded by minute 2.8, unpacked by minute 51.9,
 * 16.4 GB of the drive taken), so 75 minutes is 1.45 times that measurement (the first figure, 60, was 1.16 times it: a retry given 60 to 66 minutes for a pull that needs
 * 52 plus the load could run into the bound) and 150 is 2.9 times it. The 75 is still a judgement resting on one pull, not a measured threshold; `windows:ltsc2019`
 * has never been pulled.
 */
export const PULL_RETRY_MIN_MS = 75 * MIN;
/** A line at least this often while a pull runs, even when docker says nothing (it prints no progress when its output is not a terminal). */
export const QUIET_MS = 5 * MIN;
const TICK_MS = MIN;
/** `docker info` is asked this many times for the data root (build 6: the one try, 60 s, right after `tools:fetch` on the busy VM, timed out). */
export const DISK_TRIES = 3;
export const DISK_INFO_MS = 120_000;
/** `docker system df` and `docker image ls` before the first pull. */
export const STATE_MS = 120_000;

/**
 * The stage's worst case, in minutes, computed in ONE place (the Jenkinsfile's bound, its comments, the docs and R1160 quote these numbers and
 * scripts/ci-images-base.test.mjs checks that they do). Every step is counted at the bound it runs under, and the steps without one at an estimate.
 * Once per stage: `acquire` 10 (the wait for the agent, which the stage's timeout includes; the Jenkinsfile gives up after that), `checkout` 5, `engineAndSweep` 7
 * (docker version 2, the sweep's `ps` 1 and a leftover's inspect 1 and removal 2, with a margin), `install` 20 (build 3 measured 12), `fetch` 15 (estimate),
 * `state` 4 (`docker system df` and `image ls`, 120 s each), `locate` 6 (three `docker info` tries of 120 s, once), `cleanup` 2 (reading the choice, the clean-up).
 * Per candidate that is pulled: `isLocal` 1 (60 s), `removeContainer` before and after the listing 3 each (inspect 60 s and removal 120 s), `listing` 5 (its bound),
 * `rejected` 2 (the removal of a rejected base: `image rm` 120 s; a refused base's `image inspect` is 60 s), and the pull itself, `PULL_BOUND_MS`.
 * The second candidate is pulled only after the first was LISTED and rejected, so the first pull had finished inside its bound.
 * Measured so far (build 8, one run): the pull, 51.9 minutes. The other steps' figures are bounds and estimates: that console records no per-step times.
 */
export const STEP_MINUTES = { acquire: 10, checkout: 5, engineAndSweep: 7, install: 20, fetch: 15, state: 4, locate: 6, cleanup: 2, isLocal: 1, removeContainer: 3, listing: 5, rejected: 2 };
export function worstCaseMinutes(steps = STEP_MINUTES) {
  const once = steps.acquire + steps.checkout + steps.engineAndSweep + steps.install + steps.fetch + steps.state + steps.locate + steps.cleanup;
  const perCandidate = steps.isLocal + 2 * steps.removeContainer + steps.listing + steps.rejected;
  const pull = PULL_BOUND_MS / MIN;
  return { once, perCandidate, pull, one: once + pull + perCandidate, both: once + 2 * pull + 2 * perCandidate };
}
/** The Jenkinsfile's bound for the `Windows base` stage: the worst case of both candidates and a margin of `WORST_CASE_MARGIN` minutes. */
export const WORST_CASE_MARGIN = 23;
export const STAGE_BOUND_MINUTES = worstCaseMinutes().both + WORST_CASE_MARGIN;

const gb = (bytes) => `${(bytes / GB).toFixed(1)} GB`;
const minutesOf = (ms) => `${(ms / MIN).toFixed(1)} min`;
const firstLine = (error) => String(error.message).split('\n')[0].slice(0, 200);


/**
 * Where free space is read, once per check (`memo` keeps it): Docker's data root (`docker info`, up to `DISK_TRIES` times with a longer bound), or, when it
 * never answers, the drive of the workspace (R1162: said as such, it may not be Docker's). The DRIVE ROOT is what is asked of `statfs`: the data root
 * (`C:\ProgramData\docker`) is readable by Administrators and SYSTEM only, and `statfs` on a folder the agent's account cannot open fails with EPERM.
 */
function locateDrive({ run, workspace }) {
  const failures = [];
  for (let attempt = 0; attempt < DISK_TRIES; attempt += 1) {
    try {
      const dir = String(run(['info', '--format', '{{.DockerRootDir}}'], { timeoutMs: DISK_INFO_MS })).trim();
      if (dir !== '') return { dir, root: path.win32.parse(dir).root, whose: 'docker', failures };
      failures.push('docker info printed no data root');
    } catch (error) {
      failures.push(firstLine(error));
    }
  }
  if (typeof workspace === 'string' && workspace !== '') return { dir: workspace, root: path.win32.parse(workspace).root, whose: 'workspace', failures };
  return { dir: 'Docker\'s data root', failures };
}

/**
 * Free space: `{ dir, whose, root, failures, bytes }`, or `{ ..., error }` when it cannot be read. `whose` is 'docker' (the drive of Docker's data root) or
 * 'workspace' (the drive of the agent's workspace, read because `docker info` did not answer in `DISK_TRIES` tries: "which may not be Docker's"). `statfs(dir)` is
 * fs.statfsSync's shape. A failure is a finding, not a verdict on a base: the caller says it and goes on.
 */
export function freeSpace({ run, statfs, workspace, memo = {} }) {
  memo.reading ??= locateDrive({ run, workspace });
  const where = memo.reading;
  if (where.root === undefined) return { ...where, error: `docker info did not answer in ${DISK_TRIES} tries (${where.failures[0]}) and the workspace is not known` };
  try {
    const s = statfs(where.root);
    return { ...where, bytes: s.bavail * s.bsize };
  } catch (error) {
    return { ...where, error: firstLine(error) };
  }
}

/** The free bytes of the drive already located, or undefined: asked while a pull runs, so it never starts `docker`. */
function driveBytes({ statfs, memo }) {
  const root = memo.reading?.root;
  if (root === undefined) return undefined;
  try {
    const s = statfs(root);
    return s.bavail * s.bsize;
  } catch {
    return undefined;
  }
}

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
    [".NET Framework 4 CLR  (needed: aim-helper.exe, the image's entry)", dotnetCell],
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
  if (free.whose === 'workspace') deps.log(`base check: docker info did not answer in ${DISK_TRIES} tries (${free.failures.at(-1)}); the drive of the workspace is read instead`);
  if (free.bytes === undefined) {
    deps.log(`base check: free space could not be read (${free.error}); ${what} goes ahead without the disk check`);
    return undefined;
  }
  const where = free.whose === 'workspace' ? `the workspace's drive (${free.root}), which may not be Docker's` : `the drive of ${free.dir}`;
  const comma = free.whose === 'workspace' ? ',' : '';
  deps.log(`base check: free space on ${where}${comma} before ${what}: ${gb(free.bytes)} (at least ${needGB} GB wanted; an estimate, GB = 10^9 bytes)`);
  if (free.bytes < needGB * GB) {
    throw new DiskError(`only ${gb(free.bytes)} is free on ${where}, and ${what} needs at least ${needGB} GB (the unpacked layers are larger than the compressed ones; this is an estimate): free some space on the agent (docker image rm of a base you no longer use) and run again`);
  }
  return free.bytes;
}

/**
 * What holds the disk, said before the first pull (R1162): `docker system df` and `docker image ls`, each bounded, a failure of either said and tolerated. It is
 * the first thing anyone asks after a failure like build 6's, and Docker answers it in seconds.
 */
function showDiskState({ run, log }) {
  for (const args of [['system', 'df'], ['image', 'ls']]) {
    try {
      const text = String(run(args, { timeoutMs: STATE_MS })).trimEnd();
      const indented = text.split(/\r?\n/).map((l) => '  ' + l).join('\n');
      log(`base check: docker ${args.join(' ')}:\n${indented}`);
    } catch (error) {
      log(`base check: docker ${args.join(' ')} could not be read (${reasonOf(error)}); going on`);
    }
  }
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

/** The pull's own bound ended it: `last` is docker's last line, `afterMs` the time into the attempt. */
export class PullBound extends Error {
  constructor(last, afterMs) {
    super(`the pull was ended after ${minutesOf(afterMs)}`);
    this.last = last;
    this.afterMs = afterMs;
  }
}

/** Splits what a stream delivers into lines (docker ends a status line with \n, or \r when it redraws one); `end` passes on the last, unfinished one. */
function lineSplitter(onLine) {
  let rest = '';
  return {
    write(chunk) {
      const parts = (rest + String(chunk)).split(/\r\n|\r|\n/);
      rest = parts.pop();
      for (const part of parts) onLine(part);
    },
    end() {
      const last = rest;
      rest = '';
      onLine(last);
    },
  };
}

/**
 * One `docker pull <ref>`, its output shown AS IT COMES (R1161): every line docker prints, on either stream, with the minutes since the pull began, and, when docker
 * has said nothing for a while, a line at least every `QUIET_MS` (5 minutes) that says so, repeats the last thing it said and adds `progress()`'s text. (Docker
 * prints no progress bars when its output is not a terminal, so a long download is silent: build 6's console showed nothing of two 45-minute pulls.) Resolves
 * `{ afterMs }` when docker exits 0; rejects with an error that carries the exit code and docker's first stderr line (`docker pull exited N: ...`, like the runner's),
 * or with `PullBound` when `boundMs` passed: the docker client is ended then, which, per Docker's documentation (the pull reference: "the Engine terminates a pull
 * when the connection is cut or lost for any reason or the command is manually terminated"), ends the pull in the daemon. `spawn(command, args)` returns a child
 * process (stdout and stderr with `on('data')`, `on('error')`, `on('close', code)` and `kill()`); `timers` is `{ now, setTimeout, clearTimeout }`.
 */
export function streamPull({ ref, spawn, timers, log, boundMs, progress = () => undefined }) {
  return new Promise((resolve, reject) => {
    const began = timers.now();
    const since = () => minutesOf(timers.now() - began);
    const said = { last: undefined, heardAt: began, loggedAt: began, firstError: undefined };
    let tickId;
    let boundId;
    let over = false;
    const finish = (settle, value) => {
      if (over) return;
      over = true;
      timers.clearTimeout(tickId);
      timers.clearTimeout(boundId);
      settle(value);
    };
    const hear = (isError) => (raw) => {
      const line = raw.trim();
      if (line === '') return;
      said.last = line;
      said.heardAt = timers.now();
      said.loggedAt = said.heardAt;
      if (isError) said.firstError ??= line;
      log(`base check: docker pull [+${since()}]: ${line}`);
    };
    const beat = () => {
      const quiet = minutesOf(timers.now() - said.heardAt);
      const lastWords = said.last === undefined ? 'it has printed nothing yet' : `its last line was "${said.last}"`;
      const extra = progress();
      const progressWords = extra === undefined ? '' : '; ' + extra;
      log(`base check: docker pull [+${since()}]: still running; nothing from docker for ${quiet}; ${lastWords}${progressWords}`);
      said.loggedAt = timers.now();
    };
    const tick = () => {
      if (timers.now() - said.loggedAt + TICK_MS > QUIET_MS) beat();
      tickId = timers.setTimeout(tick, TICK_MS);
    };
    const child = spawn('docker', ['pull', ref]);
    const out = lineSplitter(hear(false));
    const err = lineSplitter(hear(true));
    child.stdout.on('data', (chunk) => out.write(chunk));
    child.stderr.on('data', (chunk) => err.write(chunk));
    child.on('error', (error) => finish(reject, error));
    child.on('close', (code, signal) => {
      out.end();
      err.end();
      if (code === 0) finish(resolve, { afterMs: timers.now() - began });
      else finish(reject, new Error(`docker pull exited ${code ?? '(ended by ' + signal + ')'}: ${said.firstError ?? said.last ?? 'no output'}`));
    });
    tickId = timers.setTimeout(tick, TICK_MS);
    boundId = timers.setTimeout(() => {
      child.kill();
      finish(reject, new PullBound(said.last, timers.now() - began));
    }, boundMs);
  });
}

/**
 * The pull ran into its bound: the stage stops. NOT retried (R1161): the daemon discards what it had not finished registering (below), so another attempt repeats the
 * same work and doubles the wait. What Docker documents: ending the client ends the pull ("the Engine terminates a pull when the connection is cut or lost for any
 * reason or the command is manually terminated", docs.docker.com, `docker pull`); it documents nothing about keeping or resuming what was fetched. What the Engine's
 * source does (moby, distribution/xfer/download.go, read 2026-11-15): a cancelled layer download ends with "layer registration cancelled", keeps no partial data, and a
 * new pull builds new transfers from scratch. A layer is kept only once it is downloaded AND registered (unpacked), and `windows/server:ltsc2025` is two layers of 4.5 and 2.2 GB, so a
 * cut pull usually keeps nothing. There is no documented way to keep a timed-out pull's finished layers; the lever that exists is the bound, and the console now shows how far it got.
 */
function boundFailure(candidate, bound, elapsedMs) {
  const lastWords = bound.last === undefined ? 'docker had printed nothing' : `docker's last line was "${bound.last}"`;
  return new BaseCheckError(
    `pulling ${candidate.ref} ran into the PULL's own bound of ${PULL_BOUND_MS / MIN} minutes (the bound of one pull, in scripts/ci-images-base.mjs; the stage's timeout did not end it), ${minutesOf(elapsedMs)} after the pull began; ${lastWords}. ` +
      'The docker client was ended, which ends the pull; the Docker Engine keeps a layer only once it is downloaded and unpacked, so what was cut is pulled again from the start next time (Docker documents no way to keep it). ' +
      'It is not tried again in this run (the same work would take the same time). Look at the agent\'s disk, memory and network, then run the build again',
  );
}

/** One attempt, bounded by what is left of the pull's bound. */
function pullAttempt(candidate, deps, boundMs, progress) {
  return streamPull({ ref: candidate.ref, spawn: deps.spawn, timers: deps.timers, log: deps.log, boundMs, progress });
}

/**
 * After a failed first attempt: a bound ends the stage (no retry); a quick failure with an error is tried once more with what is left of the pull's bound, unless
 * less than `PULL_RETRY_MIN_MS` (half the bound) is left, when it stops with the first error and says why; the second failure ends the stage with the daemon's words and keeps whatever was pulled (it says nothing about the base).
 */
async function retryOrStop(first, candidate, deps, { began, progress }) {
  const spent = deps.timers.now() - began;
  if (first instanceof PullBound) throw boundFailure(candidate, first, spent);
  const left = PULL_BOUND_MS - spent;
  if (left < PULL_RETRY_MIN_MS) {
    throw new BaseCheckError(`pulling ${candidate.ref} failed after ${minutesOf(spent)} (${reasonOf(first)}) and only ${minutesOf(left)} of the pull's ${PULL_BOUND_MS / MIN}-minute bound remain, less than the ${PULL_RETRY_MIN_MS / MIN} minutes a second attempt is given at least (it could not finish), so it is not tried again and the stage stops with this first error (a failed pull says nothing about the base, and what was pulled is kept)`);
  }
  deps.log(`base check: pulling ${candidate.ref} failed (${reasonOf(first)}); trying once more (${minutesOf(left)} of its ${PULL_BOUND_MS / MIN}-minute bound are left)`);
  try {
    await pullAttempt(candidate, deps, left, progress);
  } catch (error) {
    if (error instanceof PullBound) throw boundFailure(candidate, error, deps.timers.now() - began);
    throw new BaseCheckError(`pulling ${candidate.ref} failed twice, so the stage stops (a failed pull says nothing about the base, and what was pulled is kept): ${reasonOf(error)}`);
  }
}

/**
 * Pulls `candidate` after the disk check, once more when it fails quickly, and says how much the pull took. The 150 minutes of `PULL_BOUND_MS` are the whole
 * pull's (both attempts). Its output is live in the log, with a line at least every 5 minutes that also says how much of the drive the pull has taken so far
 * (the download and the unpacking take the disk: the one progress figure that exists while docker is silent).
 */
async function pull(candidate, deps) {
  const before = checkDisk({ needGB: candidate.minFreeGB, what: `pulling ${candidate.ref} (${candidate.compressedGB} GB compressed)` }, deps);
  const progress = () => {
    const now = driveBytes(deps);
    if (now === undefined) return undefined;
    return before === undefined ? `${gb(now)} free on the drive` : `${gb(now)} free on the drive, ${gb(before - now)} less than before the pull`;
  };
  const began = deps.timers.now();
  try {
    await pullAttempt(candidate, deps, PULL_BOUND_MS, progress);
  } catch (error) {
    await retryOrStop(error, candidate, deps, { began, progress });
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
function keepRefused(result, deps) {
  const advice = result.pulledByUs
    ? `free the space by hand with \`docker image rm ${result.ref}\` if it is not wanted`
    : `it was on the agent before this build, so something else may use it: remove it by hand (\`docker image rm ${result.ref}\`) only if it is not wanted`;
  deps.log(`base check: ${result.ref} is KEPT on the agent (${sizeWords(result.ref, deps)}): a refusal by the engine says nothing against the base; ${advice}`);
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
  if (!result.dotnet) return "has no .NET Framework 4 CLR: aim-helper.exe, the image's entry (its CMD), cannot start there, so the image would not start";
  return 'has every DLL the shipped programs need';
};

/** What is said about a candidate that was listed: the wanted DLLs are information, not a verdict (the .NET Framework is one: `sentence`). */
function sayExtras(result, { log }) {
  if (result.listed !== true) return;
  if (result.missingWanted.length > 0) log(`base check: ${result.ref} lacks the delay-load (wanted) DLL(s) ${result.missingWanted.join(', ')}: a program fails only when it calls into them`);
}

/**
 * One candidate: made local (pulled, after the disk check), listed, judged. Only two outcomes move the check on: the listing shows a needed DLL or the .NET Framework 4 CLR missing (the base
 * is removed if this build pulled it), or the daemon answers the container with an error (the base is KEPT). Everything else that goes wrong ends the stage
 * (BaseCheckError) and keeps what was pulled.
 */
async function tryCandidate(candidate, deps) {
  const local = isLocal(candidate.ref, deps);
  if (local) checkDisk({ needGB: deps.buildFreeGB, what: `building on ${candidate.ref} (already on the agent, not pulled)` }, deps);
  else await pull(candidate, deps);
  const got = listContainer(candidate, deps);
  const result = got.refused === undefined ? { ref: candidate.ref, listed: true, ...assess({ ...deps, listing: got.listing }) } : { ref: candidate.ref, listed: false, reason: got.refused };
  result.ok = result.listed && result.missingNeeded.length === 0 && result.dotnet;
  result.pulledByUs = !local;
  deps.log(`base check: ${candidate.ref} ${sentence(result)}`);
  sayExtras(result, deps);
  if (!result.listed) keepRefused(result, deps);
  else if (!result.ok && result.pulledByUs) discard(candidate, deps);
  return result;
}

/**
 * Tries the candidates in order and returns `{ ref, results }` for the first with every needed DLL present; throws, with the table of all of them,
 * when none has. `input`: `{ candidates, buildFreeGB, needed, wanted, run, statfs, log, name, runFlags, removeContainer, spawn, timers }` and `workspace` (a path on the drive read
 * when `docker info` does not answer). `spawn` (a child process for `docker pull`) and `timers` (`{ now, setTimeout, clearTimeout }`) have NO default here: a missing one throws.
 */
export async function chooseBase(input) {
  // nothing here reaches the real docker or the real clock by default: `main` of scripts/ci-images.mjs wires them, and a caller that forgot gets this plain error
  // before any docker call (a test that forgot once ran a real `docker pull`)
  if (typeof input.spawn !== 'function' || typeof input.timers?.setTimeout !== 'function') throw new Error('chooseBase needs `spawn` and `timers` (the real ones are wired in scripts/ci-images.mjs `main`; none is defaulted here)');
  const deps = { memo: {}, ...input };
  showDiskState(deps);
  const results = [];
  for (const candidate of deps.candidates) {
    const result = await tryCandidate(candidate, deps);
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
  if (refused.length === 0) return `none of the candidate bases has every system DLL the shipped programs need and the .NET Framework 4 CLR the image's entry runs on (the table is what a base would have to hold); ${when}:\n${perCandidate(results)}`;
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
