// Which processes of a script test are still running, by construction (R1109). `process.kill(pid, 0)` alone cannot say: on Windows an
// ended process gives its pid to the next one started (9 of 600 new processes took an ended pid on an idle box), so a stand-in that is
// gone reads as running, and a cleanup that signals the pid would end somebody else's process. A pid is the test's own process only if
// the process now holding it was CREATED no later than a moment the test knew the pid to be its own (`knownAlive`: when a stand-in wrote
// its ready file, or when the test read the pid from something running): a process that took the pid afterwards was created after the
// first one ended, so after that moment. Off Windows the pid alone is kept (a pid is not reused within milliseconds there).
// The Windows reader is injectable, so the logic runs on every platform; `readWindows` answers "<pid> <creation time, epoch ms>" lines
// for the pids that exist. It reads the creation time the way scripts/start.mjs does (`CIM_UTC_TICKS`: the raw CIM date and its own offset, to UTC),
// not as a local `DateTime`, which in the hour the clocks repeat in autumn is one of two instants.
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { promisify } from 'node:util';
import { CIM_UTC_TICKS } from './start.mjs';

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
 * Whether the process `pid` is running off Windows: it exists AND is not a zombie. A process that has exited but whose parent has not reaped it (in a container whose PID 1
 * does not reap, every orphan of a killed tree) still answers `kill(pid, 0)`; its state in `/proc/<pid>/stat` is Z (or X). Without /proc (macOS) the pid alone is kept.
 * `kill` and `read` are the test seams.
 */
export function isRunningPosix(pid, { kill = process.kill, read = (file) => readFileSync(file, 'utf8') } = {}) {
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

/** Records that these pids were the test's own processes at `atMs` (default now): the caller knows them alive at that moment. */
export function knownAlive(pids, atMs = Date.now()) {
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
