import { execFile, spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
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
}

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

/** A failed system command. `code` is null when killed by a signal, a timeout, or never spawned. */
export class SysError extends Error {
  cmd: string;
  args: string[];
  code: number | null;
  stderr: string;

  constructor(cmd: string, args: string[], code: number | null, stderr: string, reason?: string) {
    const base = `${cmd} ${args.join(' ')}`;
    const trimmed = stderr.trim();
    const head = reason ?? `${base} exited with code ${code}`;
    super(trimmed ? `${head}: ${trimmed}` : head);
    this.name = 'SysError';
    this.cmd = cmd;
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

/** Runs a command with execFile (never a shell). Throws SysError on non-zero unless allowNonZero. */
async function realRun(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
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
        if (!error) {
          resolve({ stdout, stderr, code: 0 });
          return;
        }
        const exitCode = typeof error.code === 'number' ? error.code : null;
        if (exitCode !== null && opts.allowNonZero) {
          resolve({ stdout, stderr, code: exitCode });
          return;
        }
        const text = stderr || (exitCode === null ? error.message : '');
        let reason: string | undefined;
        if (exitCode === null && error.killed && opts.timeoutMs !== undefined) {
          reason = `${cmd} ${args.join(' ')} timed out after ${opts.timeoutMs}ms`;
        } else if (exitCode === null) {
          reason = `${cmd} ${args.join(' ')} failed`;
        }
        reject(new SysError(cmd, args, exitCode, text, reason));
      },
    );
  });
}

let runner: Runner | null = null;

export async function run(cmd: string, args: string[], opts?: RunOptions): Promise<RunResult> {
  return runner ? runner(cmd, args, opts) : realRun(cmd, args, opts);
}

export type Runner = typeof run;

/** Test seam: replace the runner; null restores the real execFile. */
export function setRunner(fn: Runner | null): void {
  runner = fn;
}

export interface StreamOptions {
  /** Aborting it kills the child (SIGTERM, then SIGKILL after a short grace) and rejects with a SysError. */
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
}

export interface StreamResult {
  code: number;
  /** The last `stderrTailLines` non-empty lines of stderr, oldest first. */
  stderrTail: string[];
}

const DEFAULT_STDERR_TAIL = 20;
/** After SIGTERM, how long a child may take to exit before SIGKILL. */
const KILL_GRACE_MS = 2000;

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
  if (opts.signal?.aborted) throw new SysError(cmd, args, null, '', `${base} aborted`);
  if (!(await commandExists(cmd))) throw new Error(`${cmd} not found`);
  // The signal may have aborted while the lookup ran; a listener added now would never hear it.
  if (opts.signal?.aborted) throw new SysError(cmd, args, null, '', `${base} aborted`);
  return new Promise((resolve, reject) => {
    const tail: string[] = [];
    const keep = opts.stderrTailLines ?? DEFAULT_STDERR_TAIL;
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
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
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (reason: 'aborted' | 'timeout'): void => {
      why ??= reason;
      child.kill('SIGTERM');
      killTimer ??= setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
    };
    const onAbort = (): void => kill('aborted');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timeout = opts.timeoutMs === undefined ? undefined : setTimeout(() => kill('timeout'), opts.timeoutMs);
    const settle = (): void => {
      opts.signal?.removeEventListener('abort', onAbort);
      clearTimeout(timeout);
      clearTimeout(killTimer);
    };

    child.on('error', (e) => {
      settle();
      reject(new SysError(cmd, args, null, e.message, `${base} failed`));
    });
    child.on('close', (code) => {
      settle();
      out.flush();
      err.flush();
      const stderr = tail.join('\n');
      if (why === 'aborted') reject(new SysError(cmd, args, null, stderr, `${base} aborted`));
      else if (why === 'timeout') reject(new SysError(cmd, args, null, stderr, `${base} timed out after ${opts.timeoutMs}ms`));
      else if (code === 0 || (code !== null && opts.allowNonZero)) resolve({ code: code ?? 0, stderrTail: [...tail] });
      else reject(new SysError(cmd, args, code, stderr, code === null ? `${base} failed` : undefined));
    });
  });
}

let streamRunner: StreamRunner | null = null;

/** Like `run`, but spawn-based and streaming: see `StreamOptions`. */
export async function stream(cmd: string, args: string[], opts?: StreamOptions): Promise<StreamResult> {
  return streamRunner ? streamRunner(cmd, args, opts) : realStream(cmd, args, opts);
}

export type StreamRunner = typeof stream;

/** Test seam: replace the streaming runner; null restores the real spawn. */
export function setStreamRunner(fn: StreamRunner | null): void {
  streamRunner = fn;
}

async function isFile(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** True if `cmd` resolves to an existing file, directly or via PATH (and PATHEXT on Windows). */
export async function commandExists(cmd: string): Promise<boolean> {
  const exts =
    process.platform === 'win32'
      ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
      : [''];
  const dirs = /[\\/]/.test(cmd)
    ? ['']
    : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      if (await isFile(dir ? path.join(dir, cmd + ext) : cmd + ext)) return true;
    }
  }
  return false;
}
