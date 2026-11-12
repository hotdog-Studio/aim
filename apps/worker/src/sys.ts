import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcess, ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { constants, readdirSync, readFileSync } from 'node:fs';
import { access, open, stat } from 'node:fs/promises';
import path from 'node:path';

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface RunOptions {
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
   * Aborting it ends the command as `StreamOptions.signal` does (the child and, on POSIX, everything it started, found by parent pid:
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
    const head = reason ?? `${base} exited with code ${code}`;
    super(trimmed ? `${head}: ${trimmed}` : head);
    this.name = 'SysError';
    this.cmd = cmd;
    this.args = args;
    this.code = code;
    this.stderr = stderr;
    this.kind = kind ?? (code === null ? 'failed' : 'exit');
  }
}

/** Runs a command with execFile (never a shell). Throws SysError on non-zero unless allowNonZero. */
export function realRun(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const { signal } = opts;
  const aborted = (stderr: string): SysError => new SysError(cmd, args, null, stderr, `${cmd} ${args.join(' ')} aborted`, 'aborted');
  if (signal?.aborted) return Promise.reject(aborted(''));
  return new Promise((resolve, reject) => {
    let cancelled = false;
    let killer: TreeKiller | undefined;
    const onAbort = (): void => {
      cancelled = true;
      killer?.start();
    };
    const child = execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        timeout: opts.timeoutMs,
        maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
        encoding: opts.encoding ?? 'utf8',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort);
        killer?.stop();
        if (!error) {
          resolve({ stdout, stderr, code: 0 });
          return;
        }
        if (cancelled) {
          reject(aborted(stderr));
          return;
        }
        const exitCode = typeof error.code === 'number' ? error.code : null;
        if (exitCode !== null && opts.allowNonZero) {
          resolve({ stdout, stderr, code: exitCode });
          return;
        }
        const text = stderr || (exitCode === null ? error.message : '');
        let reason: string | undefined;
        let kind: SysErrorKind = 'exit';
        if (exitCode === null && error.killed && opts.timeoutMs !== undefined) {
          reason = `${cmd} ${args.join(' ')} timed out after ${opts.timeoutMs}ms`;
          kind = 'timeout';
        } else if (exitCode === null) {
          reason = `${cmd} ${args.join(' ')} failed`;
          kind = 'failed';
        }
        reject(new SysError(cmd, args, exitCode, text, reason, kind));
      },
    );
    if (signal !== undefined) {
      killer = treeKiller(child);
      signal.addEventListener('abort', onAbort, { once: true });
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
  /** Aborting it kills the child and, on POSIX, everything it started (SIGTERM, then SIGKILL after a short grace) and rejects with a SysError. */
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
const KILL_GRACE_MS = 2000;

/** Whether tools run in a process group of their own, which a kill can then signal as a whole (POSIX; Windows has no such groups). */
const GROUPS = process.platform !== 'win32';

/** Where the process table comes from: `/proc`, else `ps`. A seam, so tests cover the `ps` fallback and the neither case without either. */
export interface ProcessTable {
  /** The parent pid of every process from `/proc`, or undefined where there is none (macOS, BSD). */
  proc: () => Map<number, number> | undefined;
  /** The text of `ps -A -o pid=,ppid=` (one "pid ppid" line per process); throws when `ps` cannot run. */
  ps: () => string;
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

/** Every process that descends from `root` right now (children, their children, ...), found by parent pid. Exported for the tests. */
export function descendantsOf(root: number): number[] {
  const parents = parentsOfAll();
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

/** The pids of both lists, each once. */
const unionOf = (a: readonly number[], b: readonly number[]): number[] => [...new Set([...a, ...b])];

/**
 * Signals the tool and everything it started. A tool such as Hugin's `hugin_executor` runs `nona` and `enblend` below it, and
 * killing only the process we spawned leaves them running (for minutes, at several GB, writing into a folder that is being
 * removed). On POSIX the tool leads a group of its own (`detached` below) and the group is signalled; that is not enough alone,
 * because `hugin_executor` (wxWidgets) starts its tools through a shell in a group of its own, so the descendants found by parent
 * pid (`known`, taken before the tool is signalled, since its children are re-parented once it dies) are signalled too. On Windows
 * the child alone is.
 *
 * Two limits of signalling by pid (R582). A process started after a snapshot is missed by the signal sent on it: the SIGKILL timer
 * therefore takes the snapshot again when it fires (the tool is usually alive then; `close` waits for the stdio pipes, so a dead tool whose grandchild holds one still reaches the timer, where `descendantsOf` finds nothing and the first snapshot stays in the union) and
 * signals the union, which catches what a surviving descendant started during the grace; what is started after that second
 * snapshot, or by a descendant that has already died (its child is re-parented and no longer found below the tool), is not found.
 * And a pid in `known` whose process exits during the 2 s grace can be handed to an unrelated process before the SIGKILL reaches
 * it; the window is those two seconds, and the kernel only reuses a pid after the counter wraps, which one cancel does not do.
 */
function killTree(child: ChildProcess, signal: NodeJS.Signals, known: readonly number[]): void {
  if (!GROUPS || child.pid === undefined) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal); // No such group any more.
  }
  for (const pid of known) {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/** Ends `child` and what it started on demand: `start()` signals SIGTERM now and SIGKILL after the grace; `stop()` cancels the SIGKILL. */
interface TreeKiller {
  start(): void;
  stop(): void;
}

/** See `killTree` for what is signalled and the limits of doing it by pid (R576, R582); `stream` and an abortable `run` both end their child this way. */
function treeKiller(child: ChildProcess): TreeKiller {
  let known: number[] = [];
  let killTimer: NodeJS.Timeout | undefined;
  const snapshot = (): void => {
    known = unionOf(known, GROUPS && child.pid !== undefined ? descendantsOf(child.pid) : []);
  };
  return {
    start: () => {
      snapshot();
      killTree(child, 'SIGTERM', known);
      killTimer ??= setTimeout(() => {
        // What a surviving descendant started during the grace joins the first snapshot (R582).
        snapshot();
        killTree(child, 'SIGKILL', known);
      }, KILL_GRACE_MS);
    },
    stop: () => clearTimeout(killTimer),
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
 * an abort or a timeout, and with a plain "<cmd> not found" when no such command is on the PATH.
 */
async function realStream(cmd: string, args: string[], opts: StreamOptions = {}): Promise<StreamResult> {
  const base = `${cmd} ${args.join(' ')}`;
  if (opts.signal?.aborted) throw new SysError(cmd, args, null, '', `${base} aborted`, 'aborted');
  if (!(await commandExists(cmd))) throw new Error(`${cmd} not found`);
  // The signal may have aborted while the lookup ran; a listener added now would never hear it.
  if (opts.signal?.aborted) throw new SysError(cmd, args, null, '', `${base} aborted`, 'aborted');
  return new Promise((resolve, reject) => {
    const tail: string[] = [];
    const keep = opts.stderrTailLines ?? DEFAULT_STDERR_TAIL;
    const child: ChildProcessByStdio<Writable | null, Readable, Readable> = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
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
    const killer = treeKiller(child);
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
    if (process.platform !== 'win32') await access(p, constants.X_OK);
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

function extensionsFor(cmd: string, isPath: boolean): string[] {
  if (process.platform !== 'win32') return [''];
  const pathext = (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  const named = pathext.some((ext) => cmd.toLowerCase().endsWith(ext.toLowerCase()));
  return named || isPath ? ['', ...pathext] : pathext;
}

/**
 * True if `cmd` resolves to an executable regular file, directly or via PATH. On Windows PATHEXT decides: a bare name is tried with each
 * extension, and as written only when it already ends in one or is a path (an extensionless file such as npm's shell shim is no command).
 */
export async function commandExists(cmd: string): Promise<boolean> {
  const isPath = /[\\/]/.test(cmd);
  const exts = extensionsFor(cmd, isPath);
  const dirs = isPath ? [''] : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      if (await isFile(dir ? path.join(dir, cmd + ext) : cmd + ext)) return true;
    }
  }
  return false;
}
