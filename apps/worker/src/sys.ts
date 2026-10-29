import { execFile } from 'node:child_process';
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
