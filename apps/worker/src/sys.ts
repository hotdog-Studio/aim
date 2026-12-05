import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcess, ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { constants, readdirSync, readFileSync } from 'node:fs';
import { access, open, stat } from 'node:fs/promises';
import path from 'node:path';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { exitedWithCode } from './exit-words.ts';
import { leftOutWords, locateCommand, resolveTool, withRunSettings } from './tools.ts';
import type { RunSettings } from './tools.ts';

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface RunOptions {
  /** A line about how the tool was ended that its caller should keep (the job log): what was left running. Default the worker's stderr. */
  onNote?: (line: string) => void;
  timeoutMs?: number;
  cwd?: string;
  /** Overlaid on process.env, so PATH survives. An undefined value unsets that inherited key in the child. */
  env?: Record<string, string | undefined>;
  allowNonZero?: boolean;
  maxBuffer?: number;
  /**
   * How stdout and stderr are decoded; default utf8. `latin1` maps each byte to one char, so
   * binary output survives: `Buffer.from(stdout, 'latin1')` gives the bytes back.
   */
  encoding?: 'utf8' | 'latin1';
  /**
   * Aborting it ends the command as `StreamOptions.signal` does (the child and everything it started: on POSIX found by parent pid,
   * SIGTERM, then SIGKILL after a short grace; restic starts rclone this way) and rejects with a SysError of kind `aborted`,
   * `allowNonZero` or not. A signal that is already aborted starts nothing. Unlike a streamed child, this one does not lead a process
   * group of its own (`execFile` does not take `detached`), so a descendant that left the tree before the signal is not reached.
   */
  signal?: AbortSignal;
}

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Why a command failed, for the callers that must tell the cases apart without reading the message (ledger 94): it ran and
 * exited non-zero (`exit`), it ran out of time (`timeout`), the caller's signal stopped it (`aborted`), or it could not be started
 * or was killed by a signal that was not ours (`failed`).
 */
export type SysErrorKind = 'exit' | 'timeout' | 'aborted' | 'failed';

/** A failed system command. `code` is null when killed by a signal, a timeout, or never spawned; `kind` says which of those it was. */
export class SysError extends Error {
  cmd: string;
  args: string[];
  code: number | null;
  stderr: string;
  kind: SysErrorKind;

  /** `reason` replaces the head of the message; `kind` defaults to `exit` for a code and `failed` for none. */
  constructor(cmd: string, args: string[], code: number | null, stderr: string, reason?: string, kind?: SysErrorKind) {
    const base = `${cmd} ${args.join(' ')}`;
    const trimmed = stderr.trim();
    // A Windows loader status (0xC0000135, a DLL the program needs is missing) is said in words and keeps its number; every other code reads as it always did.
    const head = reason ?? `${base} ${exitedWithCode(code)}`;
    super(trimmed ? `${head}: ${trimmed}` : head);
    this.name = 'SysError';
    this.cmd = cmd;
    this.args = args;
    this.code = code;
    this.stderr = stderr;
    this.kind = kind ?? (code === null ? 'failed' : 'exit');
  }
}

/**
 * The program a command starts: the tool's absolute path for a name (tools folder first, then PATH), a path as written. A `.cmd` or
 * `.bat` shim is refused (design 5.4). A name that is nowhere starts nothing, and never goes to the system by its bare name (on
 * Windows that would search the working directory first): it fails with the error a spawn of a missing program always gave.
 */
async function programOf(cmd: string, args: string[]): Promise<{ file: string; run?: RunSettings }> {
  const located = await locateCommand(cmd);
  if ('refused' in located) throw new SysError(cmd, args, null, '', located.refused, 'failed');
  if ('missing' in located) throw new SysError(cmd, args, null, `spawn ${cmd} ENOENT`, `${cmd} ${args.join(' ')} failed`, 'failed');
  return located;
}

/**
 * The environment of ONE spawn: the worker's own plus the caller's, with the run settings of a fetched program (its marker's library and
 * program folders) in front of `LD_LIBRARY_PATH` and `PATH`. `process.env` itself is never changed, so no other tool sees them.
 */
function spawnEnv(callers: Record<string, string | undefined> | undefined, run: RunSettings | undefined): NodeJS.ProcessEnv {
  return withRunSettings({ ...process.env, ...callers }, run);
}

/** Runs a command with execFile (never a shell). Throws SysError on non-zero unless allowNonZero. */
export async function realRun(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const { signal } = opts;
  const aborted = (stderr: string): SysError => new SysError(cmd, args, null, stderr, `${cmd} ${args.join(' ')} aborted`, 'aborted');
  if (signal?.aborted) throw aborted('');
  const { file: program, run } = await programOf(cmd, args);
  // The signal may have aborted while the lookup ran; a listener added now would never hear it.
  if (signal?.aborted) throw aborted('');
  return new Promise((resolve, reject) => {
    let cancelled = false;
    let timedOut = false;
    // The tool had exited already (a grandchild held its pipes open) and was not aimed at; the pipes were closed instead.
    let released = false;
    let timer: NodeJS.Timeout | undefined;
    let killer: TreeKiller | undefined;
    const onAbort = (): void => {
      cancelled = true;
      released ||= killer?.start() ?? false;
    };
    // execFile's own `timeout` ends only the direct child, once, with SIGTERM, and a taskkill-style end leaves an exit code, not a
    // signal: the timeout is armed here instead and ends the whole tree (design 5.4).
    const limit = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? opts.timeoutMs : undefined;
    const child = execFile(
      program,
      args,
      {
        cwd: opts.cwd,
        env: spawnEnv(opts.env, run),
        maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
        encoding: opts.encoding ?? 'utf8',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        killer?.stop();
        if (!error && !released) {
          resolve({ stdout, stderr, code: 0 });
          return;
        }
        if (cancelled) {
          reject(aborted(stderr));
          return;
        }
        // Ended by taskkill, a tool has no exit code of its own (it leaves 1, whatever the tool meant); ended by a signal it has none
        // either, and one that answered the signal itself keeps the code it chose, as execFile's own timeout reported it (ef73f97).
        const exitCode = typeof error?.code === 'number' && !(timedOut && hostTreePlatform() === 'win32') ? error.code : null;
        if (exitCode !== null && opts.allowNonZero) {
          resolve({ stdout, stderr, code: exitCode });
          return;
        }
        const text = stderr || (exitCode === null ? (error?.message ?? '') : '');
        let reason: string | undefined;
        let kind: SysErrorKind = 'exit';
        if (timedOut && exitCode === null) {
          reason = `${cmd} ${args.join(' ')} timed out after ${opts.timeoutMs}ms`;
          kind = 'timeout';
        } else if (exitCode === null) {
          reason = `${cmd} ${args.join(' ')} failed`;
          kind = 'failed';
        }
        reject(new SysError(cmd, args, exitCode, text, reason, kind));
      },
    );
    if (signal !== undefined || limit !== undefined) killer = treeKiller(child, false, opts?.onNote);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (limit !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        released ||= killer?.start() ?? false;
      }, limit);
    }
  });
}

let runner: Runner | null = null;

export async function run(cmd: string, args: string[], opts?: RunOptions): Promise<RunResult> {
  return await (runner ? runner(cmd, args, opts) : realRun(cmd, args, opts));
}

export type Runner = typeof run;

/** Test seam: replace the runner; null restores the real execFile. */
export function setRunner(fn: Runner | null): void {
  runner = fn;
}

export interface StreamOptions {
  /** A line about how the tool was ended that its caller should keep (the job log): what was left running. Default the worker's stderr. */
  onNote?: (line: string) => void;
  /** Aborting it ends the child and everything it started (`endTree`: SIGTERM, then SIGKILL after a short grace; one `taskkill /F` for the processes the process list proves on Windows) and rejects with a SysError. */
  signal?: AbortSignal;
  timeoutMs?: number;
  cwd?: string;
  /** Overlaid on process.env, as for `run`. */
  env?: Record<string, string | undefined>;
  /** Each complete line of stdout or stderr (`\n`, `\r\n` or a lone `\r` ends one; the last may end with the stream). */
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** How many of the last non-empty stderr lines to keep (default 20). */
  stderrTailLines?: number;
  /** Resolve with the exit code instead of rejecting on a non-zero one. */
  allowNonZero?: boolean;
  /** Written to the child's stdin, which is then closed (R589); absent, the child's stdin is closed at once (`'ignore'`). */
  stdin?: string | Uint8Array;
}

export interface StreamResult {
  code: number;
  /** The last `stderrTailLines` non-empty lines of stderr, oldest first. */
  stderrTail: string[];
}

const DEFAULT_STDERR_TAIL = 20;
/** After SIGTERM, how long a child may take to exit before SIGKILL. */
export const KILL_GRACE_MS = 2000;

/** Whether tools run in a process group of their own, which a kill can then signal as a whole (POSIX; Windows has no such groups). */
const GROUPS = process.platform !== 'win32';

/** Where the process table comes from: `/proc`, else `ps`. A seam, so tests cover the `ps` fallback and the neither case without either. */
export interface ProcessTable {
  /** The parent pid of every process from `/proc`, or undefined where there is none (macOS, BSD). */
  proc: () => Map<number, number> | undefined;
  /** The text of `ps -A -o pid=,ppid=` (one "pid ppid" line per process); throws when `ps` cannot run. */
  ps: () => string;
  /**
   * The start time of one process (field 22 of its `/proc/<pid>/stat`, in clock ticks since boot, as text), or undefined when it cannot be
   * read: the process is gone, or there is no `/proc`. Together with its pid it names a process for as long as it lives (design §6.2). Optional:
   * a table without it identifies a process by its parent alone, as the `ps` fallback does.
   */
  startOf?: (pid: number) => string | undefined;
}

/** The field of `/proc/<pid>/stat` that holds the start time, as an index into what follows the command name: fields 3 (state) onward, so 22 - 3. */
const STAT_START_INDEX = 19;

/**
 * The start time (field 22) of a `/proc/<pid>/stat` line, or undefined when the line has none. The command name (field 2) may hold spaces and
 * parentheses, so the fields are counted from the LAST ")" of the line, after which nothing but numbers and letters follows.
 */
export function startTimeOfStat(stat: string): string | undefined {
  const close = stat.lastIndexOf(')');
  if (close < 0) return undefined;
  const start = stat.slice(close + 2).trim().split(' ')[STAT_START_INDEX];
  return start !== undefined && /^\d+$/.test(start) ? start : undefined;
}

function readStartTime(pid: number): string | undefined {
  try {
    return startTimeOfStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return undefined; // the process ended, or there is no /proc
  }
}

function readProc(): Map<number, number> | undefined {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return undefined;
  }
  const parents = new Map<number, number>();
  for (const entry of entries) {
    if (!/^\d{1,10}$/.test(entry)) continue;
    try {
      // "pid (comm) state ppid ...": comm may hold spaces and parentheses, so read from the last ")".
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      parents.set(Number(entry), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
    } catch {
      // The process ended while the list was read.
    }
  }
  return parents;
}

const REAL_TABLE: ProcessTable = {
  proc: readProc,
  startOf: readStartTime,
  // A fixed path, never a PATH lookup (Sonar S4036): procps' home on Debian (merged-usr links `/bin` to `/usr/bin`) and on
  // macOS; where it is absent the call throws and the fallback finds nothing, like any other failure of it.
  ps: () => execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }),
};

let processTable: ProcessTable = REAL_TABLE;

/** Test seam: replace where the process table is read from; null restores `/proc` with the `ps` fallback. */
export function setProcessTable(table: ProcessTable | null): void {
  processTable = table ?? REAL_TABLE;
}

/** The parent pid of every process from `ps`; empty when it cannot run (only the process group is then signalled). */
function parentsFromPs(): Map<number, number> {
  const parents = new Map<number, number>();
  try {
    for (const line of processTable.ps().split('\n')) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (pid !== undefined && ppid !== undefined && Number.isFinite(pid) && Number.isFinite(ppid)) parents.set(pid, ppid);
    }
  } catch {
    // No ps: nothing to read the tree from.
  }
  return parents;
}

const parentsOfAll = (): Map<number, number> => processTable.proc() ?? parentsFromPs();

/** The process table and whether `/proc` gave it (only then are start times to be had, see `ProcessTable.startOf`). */
function readTable(): { parents: Map<number, number>; fromProc: boolean } {
  const fromProc = processTable.proc();
  return fromProc ? { parents: fromProc, fromProc: true } : { parents: parentsFromPs(), fromProc: false };
}

/** Every process that descends from `root` in `parents` (pid -> parent pid): children, their children, ... */
function descendantsIn(parents: ReadonlyMap<number, number>, root: number): number[] {
  const found: number[] = [];
  const queue = [root];
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    for (const [pid, ppid] of parents) {
      if (ppid === at && !found.includes(pid)) {
        found.push(pid);
        queue.push(pid);
      }
    }
  }
  return found;
}

/** Every process that descends from `root` right now (children, their children, ...), found by parent pid. Exported for the tests. */
export function descendantsOf(root: number): number[] {
  return descendantsIn(parentsOfAll(), root);
}

/** The pids of both lists, each once. */
const unionOf = (a: readonly number[], b: readonly number[]): number[] => [...new Set([...a, ...b])];

/** How long a taskkill may take; it answers at once, so this only bounds a wedged one. */
const TASKKILL_TIMEOUT_MS = 10_000;
/** What `taskkill` exits with when the pid is not there (any more): the tree has ended by itself. */
const TASKKILL_NOT_FOUND = 128;
/**
 * How long the Windows process list may take before the tool is ended alone (its children left to run on until the worker ends, or in a stop to the helper's job). The list is
 * PowerShell's `Get-WmiObject Win32_Process`, and it takes about 1 s, not 0.3 s: measured on this PC (Windows 11, 12 cores, about 350 processes, 40 runs) 1.0 to 1.5 s idle, cold (20 s apart)
 * and under 12 and 24 busy processes, with one outlier of 3.4 s; the 5 s of before was 3.4 times the slowest ordinary run. 10 s is 7 times it and 3 times the outlier: only a wedged list runs past it.
 */
export const LIST_TIMEOUT_MS = 10_000;

/**
 * One process of the Windows process list: its pid, its parent's pid, its creation time (.NET ticks, a whole number as text; empty when it could not
 * be read) and, when the list gives it, its name.
 */
export interface ListedProcess {
  pid: number;
  ppid: number;
  started: string;
  name?: string;
}

/**
 * PowerShell that turns `$s`, the raw CIM creation date of a process (`yyyyMMddHHmmss.ffffff` + a signed offset in minutes, as WMI states it:
 * `20261101015000.000000-240`), into `$t`, its UTC ticks. The CIM cmdlets hand over a LOCAL `DateTime` with the offset dropped, so in the hour the
 * clocks repeat in autumn a child started after the step back would read as OLDER than its parent and be left out of its own tree; the offset in the
 * raw string tells the two apart. An empty date gives an empty `$t`. This is the text of `CIM_UTC_TICKS` in `scripts/start.mjs` (the native
 * supervisor's reader), and a test holds the two equal so they cannot disagree.
 */
export const CIM_UTC_TICKS =
  "$t=''; if ($s) { $d=[DateTime]::ParseExact($s.Substring(0,21),'yyyyMMddHHmmss.ffffff',[Globalization.CultureInfo]::InvariantCulture); $t=$d.AddMinutes(-[int]$s.Substring(21)).Ticks }";

/** The PowerShell command that prints the list: `pid,ppid,creation time in UTC ticks` per line (a process whose date cannot be read prints an empty time). */
export const WINDOWS_LISTING = `Get-WmiObject Win32_Process | ForEach-Object { $s=$_.CreationDate; ${CIM_UTC_TICKS}; '{0},{1},{2},{3}' -f $_.ProcessId, $_.ParentProcessId, $t, $_.Name }`;

/**
 * The processes in the text `WINDOWS_LISTING` prints: a line whose pid and parent pid are not whole numbers is left out; one whose creation time cannot be
 * read is kept with an empty time (it proves nothing, but `unprovenBelow` can still say it is there). The name is the rest of the line.
 */
export function parseWindowsListing(text: string): ListedProcess[] {
  const out: ListedProcess[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [pid, ppid, started, ...name] = line.trim().split(',');
    if (/^\d+$/.test(pid ?? '') && /^\d+$/.test(ppid ?? '') && started !== undefined && /^\d*$/.test(started)) {
      out.push({ pid: Number(pid), ppid: Number(ppid), started, ...(name.length > 0 ? { name: name.join(',') } : {}) });
    }
  }
  return out;
}

/** Whether the creation time of `p` was read: whole digits (an empty one is a date PowerShell could not read). */
const hasTime = (p: { started: string }): boolean => /^\d+$/.test(p.started);

/**
 * Whether `child` began before `parent` did (creation ticks). A process that names `parent` as its parent but is older is not its child: its
 * real parent ended and a later process took the pid, and Windows keeps the parent pid it recorded for ever (the native gate counted the
 * system's own program as AIM's that way, and `taskkill /T` would end it with the tool that drew the pid).
 */
const startedBefore = (child: ListedProcess, parent: { started: string }): boolean => BigInt(child.started) < BigInt(parent.started);

/**
 * The processes of `list` that provably descend from `root` (children, their children, ...), not `root` itself: each names its parent by
 * pid and did not begin before it. `root.started` is the creation time of the tool, read while it was alive; a process of that pid with
 * another creation time is a stranger's, not the tool's, and has no descendants of the tool's.
 */
export function provenDescendants(list: readonly ListedProcess[], root: { pid: number; started: string }): number[] {
  // Only a time that is all digits proves anything: an entry with none (its creation date could not be read) is skipped as a member and never a parent, whatever BigInt makes of ''.
  if (!hasTime(root)) return [];
  // The pid now belongs to a process that began at another time: the tool ended and a later one took the pid, whose children are not its.
  if (list.some((p) => p.pid === root.pid && hasTime(p) && p.started !== root.started)) return [];
  const members: Array<{ pid: number; started: string }> = [root];
  const seen = new Set([root.pid]);
  // The loop reads `members` while it grows: a for...of over an array also visits what is pushed meanwhile.
  for (const current of members) {
    for (const p of list) {
      if (hasTime(p) && p.ppid === current.pid && !seen.has(p.pid) && !startedBefore(p, current)) {
        seen.add(p.pid);
        members.push(p);
      }
    }
  }
  return members.slice(1).map((m) => m.pid);
}

/**
 * The processes below `root` by the parent-pid rule alone (children, their children, ...) that `provenDescendants` leaves out: those whose creation
 * time, or their parent's, cannot be read, so nothing proves they are below it. A process that began before its parent when both times are known is a
 * stranger, not "left running". The same rule as `unprovenBelow` of `scripts/start.mjs`.
 */
export function unprovenBelow(list: readonly ListedProcess[], root: { pid: number; started: string }): ListedProcess[] {
  const readable = list.filter((p) => hasTime(p));
  const proven = new Set(provenDescendants(readable, root));
  const found: ListedProcess[] = [];
  const members: Array<{ pid: number; started: string }> = [root];
  const seen = new Set([root.pid]);
  for (const current of members) {
    for (const p of list) {
      const stranger = hasTime(p) && hasTime(current) && BigInt(p.started) < BigInt(current.started);
      if (p.ppid === current.pid && !seen.has(p.pid) && !stranger) {
        seen.add(p.pid);
        members.push(p);
        if (!proven.has(p.pid)) found.push(p);
      }
    }
  }
  return found;
}

/** Every process of the machine with its creation time, from PowerShell at its fixed path (never a shell, never a PATH lookup). Rejects when that cannot be done. */
export function runWindowsListing(env: NodeJS.ProcessEnv, timeoutMs: number = LIST_TIMEOUT_MS): Promise<ListedProcess[]> {
  const root = env.SystemRoot === undefined || env.SystemRoot === '' ? String.raw`C:\Windows` : env.SystemRoot;
  const powershell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LISTING], { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(parseWindowsListing(stdout));
    });
  });
}

export interface EndTreeOptions {
  platform: Platform;
  /**
   * POSIX: SIGTERM, then SIGKILL after 2 s when true; SIGKILL at once when false. Windows has no SIGTERM for a console program, so
   * its `taskkill /F` ignores it.
   */
  grace: boolean;
  /** Aborting it cancels the pending SIGKILL: the tool closed during the grace by itself. */
  cancel?: AbortSignal;
  /** Used where there is no process group to signal (the pid itself is signalled otherwise); `ChildProcess.kill` for a child we hold. */
  fallback?: (signal: NodeJS.Signals) => void;
  /** Test seams: the signal call (default `process.kill`), the grace timer (default a real one), taskkill, its environment, the log. */
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
  wait?: (ms: number, cancel?: AbortSignal) => Promise<void>;
  taskkill?: (file: string, args: string[]) => Promise<{ code: number | null; stderr: string }>;
  /** Windows: the process list with creation times, read before the tool is ended (default PowerShell); rejects when it cannot be read. */
  listProcesses?: (env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<ListedProcess[]>;
  /** Windows: how long the list may take before the tool is ended alone (default `LIST_TIMEOUT_MS`); a caller with a tool that has no children and little time gives less. */
  listTimeoutMs?: number;
  /**
   * Windows: an UPPER BOUND of the tool's creation, in ms since the epoch: the instant just after it was spawned (`treeKiller` and the rcd take it
   * there). The tool was created before `spawn` returned, and its pid cannot be handed to another process while the caller's handle to it is open,
   * which is until the exit event is seen, long after that instant; so an entry on the pid that began LATER is a stranger that took the pid
   * after the tool ended, never the tool. Default: the moment the end is asked for, which is a weaker bound (callers with no spawn to take it at).
   */
  startedAt?: number;
  /**
   * Windows: whether the tool has ended meanwhile (the list takes a moment). Its pid may then be another process's, so it is not
   * ended by pid (the descendants the list proved still are): default never.
   */
  exited?: () => boolean;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}

/** Resolves after `ms`, or as soon as `cancel` aborts. */
function graceTimer(ms: number, cancel?: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  cancel?.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      resolve();
    },
    { once: true },
  );
  return promise;
}

/** Runs `taskkill.exe` from its fixed path with execFile (never a shell, never a PATH lookup); an exit code is an answer, not an error. Exported for the tests, which run it on a stand-in program. */
export function runTaskkill(file: string, args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS }, (error, _stdout, stderr) => {
      if (!error) resolve({ code: 0, stderr });
      else resolve({ code: typeof error.code === 'number' ? error.code : null, stderr: stderr || error.message });
    });
  });
}

/** `<SystemRoot>\System32\taskkill.exe`; `C:\Windows` when the environment has no SystemRoot. Built with win32 path rules on any host. */
function taskkillPath(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot === undefined || env.SystemRoot === '' ? String.raw`C:\Windows` : env.SystemRoot;
  return path.win32.join(root, 'System32', 'taskkill.exe');
}

/** .NET ticks (100 ns since 0001-01-01 UTC) of the instant `ms` since the epoch. */
const ticksOf = (ms: number): bigint => BigInt(Math.trunc(ms)) * 10_000n + 621_355_968_000_000_000n;
/** The system's file-time clock moves in steps of up to 15.6 ms, and the spawn bound is read from another clock call: 50 ms of slack, far below what a pid takes to be recycled AFTER its tool ended. */
const CLOCK_SLACK_TICKS = 500_000n;

/**
 * Windows: ends the tool and the processes that provably descend from it, never less than what is held and proven. `taskkill /T` is not
 * used: it finds a tool's children by the parent pid they recorded and never compares creation times, so a stranger that recorded the pid
 * the tool now has would be ended with it. The list is read ONCE (`listProcesses`, one PowerShell start). The entry on the tool's pid is the
 * tool only if it began no later than `startedAt` (the bound taken at spawn, see `EndTreeOptions.startedAt`, plus 50 ms of clock slack): a
 * later one is a stranger that took the pid after the tool ended. A descendant is proven by `provenDescendants` against that entry. Then:
 * - the tool itself is ended through the handle the caller holds (`fallback`: exact, Windows cannot hand that pid to another process
 *   while the handle lives) whenever it has not exited, whether the list read, failed, timed out or left the tool out; with no handle, by
 *   pid only when the list failed (nothing proves otherwise) or lists it;
 * - the proven descendants are ended by pid in one `taskkill /F`, also when the tool exited after the list was read (or while it was made):
 *   the entry passes the bound above, so it is the tool's own, read while it ran, and its creation time is what the children are proven
 *   against (a recycler's entry cannot pass the bound, whatever `exited` says);
 * - a tool whose entry is NOT in the list (it ended before the list was read, or its pid is a stranger's now) has no creation time to prove
 *   children against, and none is ended. A child whose recorded parent pid is the tool's and that began between the spawn bound and the tool's
 *   exit would be sound only if no other process held the pid in that span; the span includes the lag between the tool's real exit and the
 *   exit event the caller sees, in which a recycler can hold it, so that proof is NOT used. `warn` says that the tool's own children may still run;
 * - a list that cannot be read says so through `warn` (the job log): the tool is ended alone and what it started may be left running.
 *
 * Also not covered: a descendant is found only through a recorded parent pid, so what the tool's child started after the child itself ended
 * (its own child's parent is gone from the list) is not proven, and `Get-WmiObject` is a Windows PowerShell 5.1 cmdlet at its fixed path: a machine
 * with no WMI service fails every list, which is the failed-list path above.
 *
 * What stays (R582, as on POSIX): a proven descendant that exits in the moment between the list and `taskkill` could be handed to
 * another process, and what the tool started after the list is missed (the job object ends it with AIM): one list and no second one
 * is the price of one PowerShell start per end.
 */
async function endWindowsTree(pid: number, opts: EndTreeOptions): Promise<void> {
  const env = opts.env ?? process.env;
  const file = taskkillPath(env);
  const say = opts.warn ?? console.error;
  // A sink that throws (a log that cannot be written) must never stop the tool from being ended.
  const warn = (message: string): void => {
    try {
      say(message);
    } catch {
      // The note is lost; the end goes on.
    }
  };
  const read = opts.listProcesses ?? runWindowsListing;
  const bound = ticksOf(opts.startedAt ?? Date.now()) + CLOCK_SLACK_TICKS;
  let list: ListedProcess[] | undefined;
  try {
    // A creation time that is not whole digits (the PowerShell reader gives none it cannot read) proves nothing: the entry is kept with an empty time, never thrown on.
    list = (await read(env, opts.listTimeoutMs ?? LIST_TIMEOUT_MS)).map((p) => (/^\d+$/.test(p.started) ? p : { ...p, started: '' }));
  } catch (e) {
    warn(`The process list could not be read (${(e as Error).message}): only the tool itself is ended, what it started may be left running.`);
  }
  const tool = list?.find((p) => p.pid === pid && hasTime(p) && BigInt(p.started) <= bound);
  if (list !== undefined && tool === undefined) {
    // Not knowing which of the causes it was (the tool ended, its pid is another program's now, or the clocks disagree about when it began), it names them all.
    warn('The tool could not be matched to an entry of the process list (it had ended, its pid is another program\'s now, or the clock moved): what it started may still be running, and none of it is ended by guesswork.');
  }
  const readable = list?.filter((p) => hasTime(p));
  const descendants = tool === undefined || readable === undefined ? [] : provenDescendants(readable, { pid, started: tool.started });
  const left = tool === undefined || list === undefined ? [] : unprovenBelow(list, { pid, started: tool.started });
  if (left.length > 0) {
    const named = left.map((p) => `${p.pid} (${p.name ? p.name : '?'})`).join(', ');
    warn(`Left running, because the creation time of the process or of its parent could not be read and nothing proves it is below the tool (pid ${pid}): ${named}`);
  }
  const alive = opts.exited?.() !== true;
  // By its handle the tool is always safe to end; by pid only when the list proves it is the tool or could not be asked.
  const byPid = alive && opts.fallback === undefined && (tool !== undefined || list === undefined);
  if (alive) opts.fallback?.('SIGKILL');
  await taskkillPids(file, [...(byPid ? [pid] : []), ...descendants], opts, warn);
}

/** One `taskkill /F` for `pids` (no `/T`); never thrown: the caller reports its own aborted or timeout error, and a tree that would not end is not worth replacing it. */
async function taskkillPids(file: string, pids: readonly number[], opts: EndTreeOptions, warn: (message: string) => void): Promise<void> {
  if (pids.length === 0) return;
  const args = ['/F', ...pids.flatMap((p) => ['/PID', String(p)])];
  let failure: string | undefined;
  try {
    const { code, stderr } = await (opts.taskkill ?? runTaskkill)(file, args);
    if (code !== 0 && code !== TASKKILL_NOT_FOUND) failure = `exited with code ${code}: ${stderr.trim()}`;
  } catch (e) {
    failure = (e as Error).message;
  }
  if (failure !== undefined) warn(`${file} ${args.join(' ')} ${failure}`);
}

/**
 * Signals the tool and everything it started. A tool such as Hugin's `hugin_executor` runs `nona` and `enblend` below it, and
 * killing only the process we spawned leaves them running (for minutes, at several GB, writing into a folder that is being
 * removed). On POSIX the tool may lead a group of its own (a streamed one does, `detached` below) and the group is signalled; that
 * is not enough alone, because `hugin_executor` (wxWidgets) starts its tools through a shell in a group of its own, so the
 * descendants found by parent pid (`known`, taken before the tool is signalled, since its children are re-parented once it dies) are
 * signalled too.
 *
 * Two limits of signalling by pid (R582). A process started after a snapshot is missed by the signal sent on it: the SIGKILL
 * therefore takes the snapshot again when the grace is up (the tool is usually alive then; `close` waits for the stdio pipes, so a
 * dead tool whose grandchild holds one still reaches that point, where `descendantsOf` finds nothing and the first snapshot stays in
 * the union) and signals the union, which catches what a surviving descendant started during the grace; what is started after that
 * second snapshot, or by a descendant that has already died (its child is re-parented and no longer found below the tool), is not
 * found. A pid in `known` whose process exits during the 2 s grace could be handed to an unrelated process before the SIGKILL reaches
 * it; the SIGKILL therefore signals an old pid only while it is still the same process. With `/proc` a process is its pid AND its start time
 * (field 22 of its `stat`, recorded with the snapshot): a pid is signalled again exactly when a fresh read gives the same start time, whoever
 * its parent is now, so an orphan adopted by a subreaper that is not pid 1 (a Linux user's `systemd --user`) is ended
 * and a stranger that reused the pid, or a process that is gone, is not signalled (design §6.2).
 * Limit, where there is no `/proc` (the `ps` fallback): a process is identified by its parent alone, so an orphan adopted by anything but pid 1
 * is not signalled at the SIGKILL.
 */
async function endPosixTree(pid: number, opts: EndTreeOptions): Promise<void> {
  const send = opts.signalProcess ?? ((target: number, signal: NodeJS.Signals): void => {
      process.kill(target, signal);
    });
  /** Whether the signal was delivered: false for a process or group that is already gone. */
  const quietly = (target: number, signal: NodeJS.Signals): boolean => {
    try {
      send(target, signal);
      return true;
    } catch {
      return false;
    }
  };
  const signalTree = (signal: NodeJS.Signals, known: readonly number[]): void => {
    if (!quietly(-pid, signal)) {
      // No such group (a tool of a `run` leads none, and one already gone leaves none): the process itself.
      if (opts.fallback) opts.fallback(signal);
      else quietly(pid, signal);
    }
    for (const other of known) quietly(other, signal);
  };
  const { parents: before, fromProc } = readTable();
  let known = descendantsIn(before, pid);
  if (!opts.grace) {
    signalTree('SIGKILL', known);
    return;
  }
  // With /proc each process of the snapshot is recorded as its pid AND its start time, read before anything is signalled (design §6.2).
  const startOf = fromProc ? processTable.startOf : undefined;
  const recorded = startOf ? new Map(known.map((other) => [other, startOf(other)] as const)) : undefined;
  signalTree('SIGTERM', known);
  await (opts.wait ?? graceTimer)(KILL_GRACE_MS, opts.cancel);
  if (opts.cancel?.aborted) return;
  // What a surviving descendant started during the grace joins the first snapshot (R582). A pid of the first snapshot is signalled again only
  // while it is still the same process: with /proc, a fresh read of its start time gives the one recorded, whoever its parent is now (an orphan
  // adopted by a user's `systemd --user` is ended; one that is gone, or whose pid a stranger took, has no such time and is left); without /proc,
  // while the fresh table still shows it under the parent it had or under init, which adopts the orphans of a tool that has gone.
  const fresh = parentsOfAll();
  const stillThere = (other: number): boolean => {
    if (!startOf || !recorded) return fresh.get(other) === before.get(other) || fresh.get(other) === 1;
    const was = recorded.get(other);
    return was !== undefined && startOf(other) === was;
  };
  known = unionOf(
    known.filter((other) => stillThere(other)),
    descendantsIn(fresh, pid),
  );
  signalTree('SIGKILL', known);
}

/**
 * The one tree killer (design 5.4): ends the process `pid` and everything it started. Every place that ends a tool goes through it.
 * On win32 that is `taskkill /F` at its fixed path for the tool and the descendants the process list proves, with no grace (see
 * `endWindowsTree`); elsewhere SIGTERM, 2 s, SIGKILL (see `endPosixTree`), or the SIGKILL alone without `grace`. Never rejects.
 */
export async function endTree(pid: number, opts: EndTreeOptions): Promise<void> {
  if (opts.platform === 'win32') await endWindowsTree(pid, opts);
  else await endPosixTree(pid, opts);
}

let treeEnd: typeof endTree = endTree;

/** Test seam: replace the tree killer `run` and `stream` end their tool with; null restores `endTree`. */
export function setTreeEnd(fn: typeof endTree | null): void {
  treeEnd = fn ?? endTree;
}

let platformOverride: Platform | null = null;

/** Test seam: the platform `run` and `stream` end their tool for, so both branches run on both machines; null restores the host's. */
export function setTreePlatform(platform: Platform | null): void {
  platformOverride = platform;
}

/** The platform `run` and `stream` end their tool for: the host's, unless a test said otherwise. */
function hostTreePlatform(): Platform {
  return platformOverride ?? currentPlatform();
}

let killNote: ((line: string) => void) | null = null;

/** The worker's log line for how a tool was ended (what was left running), given to every `treeKiller` besides its caller's own note; null removes it. */
export function setKillNote(fn: ((line: string) => void) | null): void {
  killNote = fn;
}

/** Whether the process has ended (its `close` may still wait for stdio that a grandchild holds). */
const hasExited = (child: ChildProcess): boolean => typeof child.exitCode === 'number' || typeof child.signalCode === 'string';

/**
 * Ends `child` and what it started on demand: `start()` ends it now (once) and says whether it found the tool already gone;
 * `stop()` cancels a SIGKILL still pending.
 */
export interface TreeKiller {
  start(): boolean;
  stop(): void;
}

/**
 * `stream` and an abortable or time-limited `run` both end their child this way (R576, R582); see `endTree`. `leadsGroup` is whether
 * the child was spawned `detached` and so leads a process group of its own (a stream does on POSIX; a `run` never does). Exported for
 * the tests, which hand it stand-in children.
 */
export function treeKiller(child: ChildProcess, leadsGroup: boolean, note?: (line: string) => void): TreeKiller {
  // Built right after the spawn, before any event can be seen: the tool was created before this instant (the bound `EndTreeOptions.startedAt` wants).
  const spawnedAt = Date.now();
  // The caller's note and the worker's own log (a caller that passes no `note`, a helper with no job, cannot make it vanish); a sink that throws
  // never keeps the tool from being ended.
  const sayEnd = (line: string): void => {
    console.error(line);
    for (const sink of [note, killNote]) {
      try {
        sink?.(line);
      } catch {
        // The note is lost; the end goes on.
      }
    }
  };
  const cancel = new AbortController();
  let started = false;
  return {
    start: () => {
      if (started) return false;
      started = true;
      const pid = child.pid;
      if (pid === undefined) {
        child.kill('SIGTERM');
        return false;
      }
      const platform = hostTreePlatform();
      if (hasExited(child) && (platform === 'win32' || !leadsGroup)) {
        // The tool is gone and its pid may have been handed to another process, which a signal or a `taskkill` would then reach.
        // Nothing is signalled: not on Windows (nothing finds the tree of a dead parent), and not for a POSIX `run` either, which leads
        // no group of its own (`-pid` would be ESRCH), whose `child.kill` is a no-op now, and whose orphaned descendants were
        // re-parented away from `pid`, so the parent-pid snapshot (taken by `endTree` when it is called, not earlier) finds none.
        // A grandchild that still holds the pipes is left running (Windows: the job object of Task 188 ends it with AIM); closing
        // our end of the pipes lets the caller's close fire so it settles as aborted or timed out instead of waiting for it.
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        sayEnd('The tool had already ended when it was to be stopped: what it started may still be running.');
        return true;
      }
      // A streamed tool that has exited is still handed to the killer on POSIX: it led a group, and the group id cannot be recycled while
      // a descendant holding the pipes lives, so the group kill ends that grandchild.
      treeEnd(pid, {
        platform,
        grace: true,
        cancel: cancel.signal,
        fallback: (signal) => child.kill(signal),
        exited: () => hasExited(child),
        startedAt: spawnedAt,
        warn: sayEnd,
      }).catch(() => undefined);
      return false;
    },
    stop: () => cancel.abort(),
  };
}

/** Cuts a text stream into lines as chunks arrive; `flush()` gives the unfinished last line. */
class LineSplitter {
  private rest = '';
  private readonly onLine: (line: string) => void;

  constructor(onLine: (line: string) => void) {
    this.onLine = onLine;
  }

  push(chunk: string): void {
    const parts = (this.rest + chunk).split(/\r\n|\r|\n/);
    this.rest = parts.pop() ?? '';
    for (const line of parts) this.onLine(line);
  }

  flush(): void {
    if (this.rest !== '') this.onLine(this.rest);
    this.rest = '';
  }
}

/**
 * Runs a command with spawn (never a shell) and hands its output over line by line as it arrives,
 * for the tools that report progress while they work (ffmpeg's `-progress pipe:1`). Resolves once
 * the child exited 0 (any code with `allowNonZero`); rejects with a SysError on a non-zero exit,
 * an abort or a timeout, and with a plain "<cmd> not found" when no tool of that name is found (the tools folder, the folders that ship with AIM, then PATH), or
 * "<cmd> was left out when AIM was installed" when the installer's record names it.
 */
async function realStream(cmd: string, args: string[], opts: StreamOptions = {}): Promise<StreamResult> {
  const base = `${cmd} ${args.join(' ')}`;
  if (opts.signal?.aborted) throw new SysError(cmd, args, null, '', `${base} aborted`, 'aborted');
  const located = await locateCommand(cmd);
  if ('refused' in located) throw new SysError(cmd, args, null, '', located.refused, 'failed');
  // A name that is nowhere, and a path that is no executable file, are not started (and keep the plain "not found").
  if (!('file' in located) || (located.file === cmd && !(await isFile(cmd)))) throw new Error(leftOutWords(cmd) ?? `${cmd} not found`);
  // The signal may have aborted while the lookup ran; a listener added now would never hear it.
  if (opts.signal?.aborted) throw new SysError(cmd, args, null, '', `${base} aborted`, 'aborted');
  return new Promise((resolve, reject) => {
    const tail: string[] = [];
    const keep = opts.stderrTailLines ?? DEFAULT_STDERR_TAIL;
    const child: ChildProcessByStdio<Writable | null, Readable, Readable> = spawn(located.file, args, {
      cwd: opts.cwd,
      env: spawnEnv(opts.env, located.run),
      stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: GROUPS,
    }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
    if (opts.stdin !== undefined) {
      // A child that exits without reading its input closes the pipe (EPIPE): that is its exit code's business, not an error here.
      child.stdin?.on('error', () => {});
      child.stdin?.end(opts.stdin);
    }
    const out = new LineSplitter((line) => opts.onStdoutLine?.(line));
    const err = new LineSplitter((line) => {
      if (line.trim() !== '') {
        tail.push(line);
        if (tail.length > keep) tail.shift();
      }
      opts.onStderrLine?.(line);
    });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => out.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => err.push(chunk));

    let why: 'aborted' | 'timeout' | undefined;
    const killer = treeKiller(child, GROUPS, opts.onNote);
    const kill = (reason: 'aborted' | 'timeout'): void => {
      why ??= reason;
      killer.start();
    };
    const onAbort = (): void => kill('aborted');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timeout = opts.timeoutMs === undefined ? undefined : setTimeout(() => kill('timeout'), opts.timeoutMs);
    const settle = (): void => {
      opts.signal?.removeEventListener('abort', onAbort);
      clearTimeout(timeout);
      killer.stop();
    };

    child.on('error', (e) => {
      settle();
      reject(new SysError(cmd, args, null, e.message, `${base} failed`, 'failed'));
    });
    child.on('close', (code) => {
      settle();
      out.flush();
      err.flush();
      const stderr = tail.join('\n');
      if (why === 'aborted') reject(new SysError(cmd, args, null, stderr, `${base} aborted`, 'aborted'));
      else if (why === 'timeout') reject(new SysError(cmd, args, null, stderr, `${base} timed out after ${opts.timeoutMs}ms`, 'timeout'));
      else if (code === 0 || (code !== null && opts.allowNonZero)) resolve({ code: code ?? 0, stderrTail: [...tail] });
      else reject(new SysError(cmd, args, code, stderr, code === null ? `${base} failed` : undefined, code === null ? 'failed' : 'exit'));
    });
  });
}

let streamRunner: StreamRunner | null = null;

/** Like `run`, but spawn-based and streaming: see `StreamOptions`. */
export async function stream(cmd: string, args: string[], opts?: StreamOptions): Promise<StreamResult> {
  return await (streamRunner ? streamRunner(cmd, args, opts) : realStream(cmd, args, opts));
}

export type StreamRunner = typeof stream;

/** Test seam: replace the streaming runner; null restores the real spawn. */
export function setStreamRunner(fn: StreamRunner | null): void {
  streamRunner = fn;
}

/** A regular file the process may run: `stat().isFile()`, plus `X_OK` off win32 (where PATHEXT decides). */
async function isFile(p: string): Promise<boolean> {
  try {
    if (!(await stat(p)).isFile()) return false;
    if (currentPlatform() !== 'win32') await access(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether something holds the block device `devPath` (R783): opened read-only and exclusive (`O_RDONLY | O_EXCL`, which on Linux
 * fails with EBUSY while any filesystem holds the device, in any mount namespace, a host's desktop mount included). The handle is
 * closed at once (`opener` is the test seam for the open). Resolves true on EBUSY, false when the open worked; any other error (no such device, no permission) rejects.
 */
export async function deviceHeld(
  devPath: string,
  opener: (devPath: string, flags: number) => Promise<{ close(): Promise<void> }> = open,
): Promise<boolean> {
  try {
    const handle = await opener(devPath, constants.O_RDONLY | constants.O_EXCL);
    await handle.close();
    return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EBUSY') return true;
    throw e;
  }
}

/**
 * True if `cmd` is an executable regular file: a path as written, a name through the tool resolver (the tools folder, then PATH, with
 * PATHEXT on Windows). A `.cmd` shim on Windows is found, and refused when it is run.
 */
export async function commandExists(cmd: string): Promise<boolean> {
  if (/[\\/]/.test(cmd)) return isFile(cmd);
  return (await resolveTool(cmd)) !== undefined;
}
