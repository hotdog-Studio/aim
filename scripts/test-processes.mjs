// Which processes of a script test are still running, by construction (R1109). `process.kill(pid, 0)` alone cannot say: on Windows an
// ended process gives its pid to the next one started (9 of 600 new processes took an ended pid on an idle box), so a stand-in that is
// gone reads as running, and a cleanup that signals the pid would end somebody else's process. A pid is the test's own process only if
// the process now holding it was CREATED no later than a moment the test knew the pid to be its own (`knownAlive`: when a stand-in wrote
// its ready file, or when the test read the pid from something running): a process that took the pid afterwards was created after the
// first one ended, so after that moment. Off Windows the pid alone is kept (a pid is not reused within milliseconds there).
// The Windows reader is injectable, so the logic runs on every platform; `readWindows` answers "<pid> <creation time, epoch ms>" lines
// for the pids that exist. It reads the creation time the way scripts/start.mjs does (`CIM_UTC_TICKS`, the same text in scripts/cim-ticks.mjs: the raw CIM date and its own offset, to UTC),
// not as a local `DateTime`, which in the hour the clocks repeat in autumn is one of two instants.
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { promisify } from 'node:util';
import { CIM_UTC_TICKS } from './cim-ticks.mjs';

const run = promisify(execFile);
const SYSTEM_ROOT = process.env.SystemRoot || String.raw`C:\Windows`;
const POWERSHELL = join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** How long PowerShell may take: a stalled CIM service would otherwise hang the test (or `tools:fetch`, which asks the same) until its stage bound. */
export const READ_TIMEOUT_MS = 30_000;

/** .NET ticks of the Unix epoch (`CIM_UTC_TICKS` counts from year 1), and ticks per millisecond. */
const EPOCH_TICKS = '621355968000000000';
const TICKS_PER_MS = 10_000;

/** The PowerShell that prints "<pid> <creation time in UTC epoch ms>" for the processes of `filter`; a process whose date cannot be read prints nothing. Exported for the tests. */
export const readScript = (filter) =>
  `Get-WmiObject Win32_Process -Filter "${filter}" | ForEach-Object { $s=$_.CreationDate; ${CIM_UTC_TICKS}; if ($t -ne '') { "$($_.ProcessId) $([long][math]::Floor(($t - ${EPOCH_TICKS}) / ${TICKS_PER_MS}))" } }`;

/** The pid and creation time (epoch ms, UTC) of each of these pids that exists, one "<pid> <ms>" line each. `powershell` is the program to ask (default: from SystemRoot); `exec` is the test seam. */
export async function readWindows(pids, powershell = POWERSHELL, exec = run) {
  const filter = pids.map((pid) => `ProcessId=${Number(pid)}`).join(' OR ');
  const script = readScript(filter);
  const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: READ_TIMEOUT_MS });
  return stdout;
}

/**
 * Whether `pid` can be a process id: a whole number above 0. Pid 0 and the negative pids are not processes: `kill(0, 0)` signals the caller's own process group and
 * succeeds, `kill(-1, 0)` a whole group of them, and `/proc/0/stat` does not exist, so a test that waited for "pid 0" to end waited for ever (the `Number('')` of an empty
 * ready file did exactly that).
 */
export const isPid = (pid) => Number.isSafeInteger(pid) && pid > 0;

/**
 * Whether the process `pid` is running off Windows: it exists AND is not a zombie. A process that has exited but whose parent has not reaped it (in a container whose PID 1
 * does not reap, every orphan of a killed tree) still answers `kill(pid, 0)`; its state in `/proc/<pid>/stat` is Z (or X). Without /proc (macOS) the pid alone is kept.
 * `kill` and `read` are the test seams.
 */
export function isRunningPosix(pid, { kill = process.kill, read = (file) => readFileSync(file, 'utf8') } = {}) {
  if (!isPid(pid)) return false; // never asked: the system answers for a process group, not a process
  try {
    kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = read(`/proc/${pid}/stat`);
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    return state !== 'Z' && state !== 'X';
  } catch {
    return true;
  }
}

const existsPosix = (pid) => isRunningPosix(pid);

/** pid -> creation time (epoch ms) of each of `pids` that exists now; off Windows 0, as only the pid is kept. */
export async function createdAt(pids, { platform = process.platform, read = readWindows } = {}) {
  const found = new Map();
  if (pids.length === 0) return found;
  if (platform !== 'win32') {
    for (const pid of pids) if (existsPosix(pid)) found.set(pid, 0);
    return found;
  }
  for (const line of (await read(pids)).split(/\r?\n/)) {
    const match = /^(\d+) (\d+)$/.exec(line.trim());
    if (match) found.set(Number(match[1]), Number(match[2]));
  }
  return found;
}

/** Records that these pids were the test's own processes at `atMs` (default now): the caller knows them alive at that moment. A pid that is not a whole number above 0 is refused at once, by name. */
export function knownAlive(pids, atMs = Date.now()) {
  for (const pid of pids) {
    if (!isPid(pid)) throw new TypeError(`knownAlive was given ${typeof pid === 'string' ? JSON.stringify(pid) : String(pid)}, which is not a pid (a whole number above 0): a pid that was read before its file was written is a bug in the test, not a process to wait for`);
  }
  return new Map(pids.map((pid) => [pid, atMs]));
}

/** `knownAlive` at the moment a running process last wrote `file` (its ready file): it was alive then, whenever it ends. */
export function knownAliveWhenWritten(pids, file) {
  return knownAlive(pids, statSync(file).mtimeMs);
}

/** The pids of `known` whose process is still running: the one that was alive at the recorded moment, not a later process with its pid. */
export async function stillOurs(known, options) {
  const now = await createdAt([...known.keys()], options);
  return [...known].filter(([pid, at]) => now.has(pid) && now.get(pid) <= at).map(([pid]) => pid);
}

/** How long `goneWithin` waits by default, and how often it asks. */
export const GONE_WITHIN_MS = 5000;
const GONE_POLL_MS = 20;

/**
 * Resolves with `[]` once none of `known` is still the test's own process (`stillOurs`), asking every `every` ms; rejects naming the pids still running when
 * `ms` have passed. A tree end does not always return with the processes gone: off Windows `process.kill(..., 'SIGKILL')` returns when the signal is QUEUED, and
 * the kernel tears the process down a few ms later (fix round 4, N-1), so a test that asserts "gone" right after the end reads a process still running. The
 * last answer is taken after the deadline, so a process that went in the final interval counts as gone. `still`, `wait` and `clock` are the test seams.
 */
export async function goneWithin(known, ms = GONE_WITHIN_MS, { every = GONE_POLL_MS, still = stillOurs, wait = (n) => new Promise((resolve) => setTimeout(resolve, n)), clock = Date.now } = {}) {
  const deadline = clock() + ms;
  for (;;) {
    const left = await still(known); // NOSONAR S9382: a poll, one answer after the other
    if (left.length === 0) return left;
    if (clock() >= deadline) throw new Error(`still running ${ms} ms after the end: ${left.join(', ')}`);
    await wait(every); // NOSONAR S9382: a poll
  }
}

/** How long `readReady` asks, by default, for a ready file to hold what it should, and how often. */
export const READY_WAIT_MS = 10_000;
const READY_POLL_MS = 20;

/** The pid a ready file holds: its whole text is a whole number above 0 (a trailing newline is allowed). `undefined` for anything else, an empty file included. */
export function parseReadyPid(text) {
  const pid = /^\d+$/.test(text.trim()) ? Number(text) : Number.NaN;
  return isPid(pid) ? pid : undefined;
}

/** The TCP port a stand-in wrote to its `.port` file: its whole text is a whole number from 1 to 65535. `undefined` for anything else, an empty file included. */
export function parseReadyPort(text) {
  const port = /^\d+$/.test(text.trim()) ? Number(text) : Number.NaN;
  return Number.isSafeInteger(port) && port <= 65_535 && port > 0 ? port : undefined;
}

/** The ready file of a stand-in that holds JSON with a `pid`: the parsed object once its text is whole JSON and its `pid` is a pid. `undefined` for anything else (a partial write included). */
export function parseReadyJson(text) {
  try {
    const value = JSON.parse(text);
    return isPid(value?.pid) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A stand-in's file that holds one JSON object (its environment, its arguments): the parsed object once its text is whole JSON. `undefined` for anything else (an empty file, a partial write, `null`, an array, a bare value). */
export function parseReadyObject(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Asks for `file` again, every `every` ms, until `accept(its text)` answers something other than `undefined`, and hands that back; when `ms` have passed (the last
 * answer is taken after the deadline) it throws naming the file and what it held. A file that does not exist yet, or exists and is empty (a stand-in creates it and
 * writes it in two steps), is the same "not yet". `read`, `wait` and `clock` are the test seams.
 */
export async function readReady(file, accept, ms = READY_WAIT_MS, { every = READY_POLL_MS, read = (name) => readFile(name, 'utf8'), wait = (n) => new Promise((resolve) => setTimeout(resolve, n)), clock = Date.now } = {}) {
  const deadline = clock() + ms;
  let held;
  for (;;) {
    try {
      const text = await read(file); // NOSONAR S9382: a poll, one answer after the other
      const value = accept(text);
      if (value !== undefined) return value;
      held = JSON.stringify(text);
    } catch (readError) {
      held = `nothing readable (${readError?.code ?? readError?.message})`;
    }
    if (clock() >= deadline) throw new Error(`${file} did not hold what it should ${ms} ms after it was first asked for; it held ${held}`);
    await wait(every); // NOSONAR S9382: a poll
  }
}

/** The pid a stand-in wrote to its ready file (`readReady` with `parseReadyPid`): only a whole positive number, never the `0` of a file that is created and not yet written. */
export const readyPid = (file, ms, seams) => readReady(file, parseReadyPid, ms, seams);

/** The object a stand-in wrote as JSON to its ready file, once it is whole and has a pid (`readReady` with `parseReadyJson`); any further fields (`cwd`, `env`, `grandchild`) come with it. */
export const readyJson = (file, ms, seams) => readReady(file, parseReadyJson, ms, seams);

/** The object a stand-in wrote as JSON to a file that carries no pid (`readReady` with `parseReadyObject`), once it is whole: a stand-in's `.env` file, which a test must not parse while the stand-in is still writing it. */
export const readyObject = (file, ms, seams) => readReady(file, parseReadyObject, ms, seams);

/** The port a stand-in wrote to its `.port` file (`readReady` with `parseReadyPort`): only a whole number from 1 to 65535, never the `0` of a file that is created and not yet written. */
export const readyPort = (file, ms, seams) => readReady(file, parseReadyPort, ms, seams);

/**
 * The writing side, for the stand-ins that are source text: put this at the top of a stand-in's module (a template literal's `${ANNOUNCE_SOURCE}`) and call
 * `announce(file, text)` instead of `writeFileSync(file, text)`. The text is written under `<file>.part` and moved to `file`, so the file appears with its content
 * already in it (a reader that only asks whether it exists is then right too), as the product's own writers do.
 *
 * The fallback: a move that is refused (Windows, a reader holding the old file) falls back to writing the file itself, which truncates it first. For that instant a
 * reader may see the file EMPTY or cut short, and a reader that only asks whether the file exists is not protected there. Every reader of an announced file that
 * reads its CONTENT goes through `readReady` (`readyPid`, `readyJson`, `readyPort`), which takes an empty or unparseable file for "not yet" and asks again; a
 * reader that only checks existence (`waitFor`, `waitUntil(existsSync …)`) uses the file as "the stand-in has started" and reads nothing from it. The one direct read is start.test.mjs's
 * poll that compares `web.ready` with the last line of `web.log`: it is inside `waitUntil`, so an empty file is a mismatch and it asks again. A part file is left
 * behind if the direct write itself throws, or if the stand-in is killed between the write and the move. The third parameter is the test seam for the move (the case is in test-processes.test.mjs).
 */
export const ANNOUNCE_SOURCE = `
import { renameSync as announceRename, rmSync as announceRemove, writeFileSync as announceWrite } from 'node:fs';
const announce = (file, text, rename = announceRename) => {
  announceWrite(file + '.part', text);
  try {
    rename(file + '.part', file);
  } catch {
    announceWrite(file, text);
    announceRemove(file + '.part', { force: true });
  }
};
`;
