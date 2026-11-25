import type { ExportContext } from '@aim/core/plugins';
import { exitedWithCode } from '../exit-words.ts';
import { stream, SysError } from '../sys.ts';
import type { SysErrorKind } from '../sys.ts';

/**
 * What every built-in transform runs its tools through (ffmpeg, exiftool, dnglab, ...): `sys.ts`'s
 * streaming runner with the job's cancel wired to the child, the last stderr lines in the error, and
 * ffmpeg's `-progress pipe:1` output turned into the bytes the job's progress counts (R532).
 */

/** How many of a failed tool's last stderr lines the error carries. */
export const STDERR_TAIL_LINES = 20;
/** How often a context without a `signal` is asked whether the job was cancelled. */
export const CANCEL_POLL_MS = 250;

/** Calls `poll` every `everyMs` until the returned function is called. Tests drive their own. */
export type CancelScheduler = (poll: () => void, everyMs: number) => () => void;

const intervalScheduler: CancelScheduler = (poll, everyMs) => {
  const timer = setInterval(poll, everyMs);
  timer.unref();
  return () => clearInterval(timer);
};

export interface RunToolOptions {
  /** `signal` aborts the child when set (the worker's contexts always have it); else `cancelled()` is polled. `log` takes a note on how the tool was ended (what was left running). */
  ctx: Pick<ExportContext, 'cancelled'> & Partial<Pick<ExportContext, 'signal' | 'log'>>;
  timeoutMs?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Each line the tool writes to stdout (for ffmpeg, `-progress pipe:1`; see `ffmpegLines`). */
  onProgress?: (line: string) => void;
  /** Each line the tool writes to stderr, as it comes (a tool that says what it found there even when it exits 0, such as Hugin's `cpclean`). */
  onStderr?: (line: string) => void;
  /** The poll interval of the `cancelled()` fallback; `CANCEL_POLL_MS` by default. */
  pollEveryMs?: number;
  schedule?: CancelScheduler;
}

/**
 * Runs `tool` with `args` (never a shell) until it exits 0. A missing binary is "<tool> not found". Any
 * other failure throws an Error that names the tool, the exit code (or the timeout) and the tool's last
 * `STDERR_TAIL_LINES` stderr lines; the original SysError is its `cause`. A cancelled job throws
 * "<tool> cancelled" (the stage treats a throw after `cancelled()` as the cancel, not as a failure). A
 * half-written output file is the caller's to remove.
 */
export async function runTool(tool: string, args: string[], opts: RunToolOptions): Promise<void> {
  const { ctx } = opts;
  if (ctx.cancelled()) throw new Error(`${tool} cancelled`);
  const local = new AbortController();
  const signal = ctx.signal ?? local.signal;
  const stopPolling =
    ctx.signal === undefined
      ? (opts.schedule ?? intervalScheduler)(() => {
          if (ctx.cancelled()) local.abort();
        }, opts.pollEveryMs ?? CANCEL_POLL_MS)
      : undefined;
  try {
    await stream(tool, args, {
      signal,
      timeoutMs: opts.timeoutMs,
      cwd: opts.cwd,
      env: opts.env,
      onStdoutLine: opts.onProgress,
      onStderrLine: opts.onStderr,
      stderrTailLines: STDERR_TAIL_LINES,
      onNote: (line) => ctx.log?.('warn', line),
    });
  } catch (e) {
    throw ctx.cancelled() ? new Error(`${tool} cancelled`, { cause: e }) : failure(tool, e, opts.timeoutMs);
  } finally {
    stopPolling?.();
  }
}

/**
 * A tool that ran and failed, in its own words, with what a caller must not have to parse out of them (ledger 94, 313): why it
 * failed (`kind`: an exit, a timeout, ...), its exit `code` and the tail of its `stderr`. The original SysError is its `cause`.
 */
export class ToolError extends Error {
  tool: string;
  kind: SysErrorKind;
  code: number | null;
  stderr: string;

  constructor(message: string, fields: { tool: string; kind: SysErrorKind; code: number | null; stderr: string }, cause: unknown) {
    super(message, { cause });
    this.name = 'ToolError';
    this.tool = fields.tool;
    this.kind = fields.kind;
    this.code = fields.code;
    this.stderr = fields.stderr;
  }
}

/** The phrase for each way a command fails, after the tool's name. A cancel never gets here (the caller says "cancelled"). */
function reasonOf(error: SysError, timeoutMs: number | undefined): string {
  if (error.kind === 'exit') return exitedWithCode(error.code); // the words of 0xC0000135 too: this text, not the SysError's, is what the job log shows
  return error.kind === 'timeout' ? `timed out after ${timeoutMs}ms` : 'could not run';
}

/** A failed run in the tool's own words; anything but a SysError (a missing binary) is as it came. */
function failure(tool: string, error: unknown, timeoutMs: number | undefined): unknown {
  if (!(error instanceof SysError)) return error;
  const reason = reasonOf(error, timeoutMs);
  const tail = error.stderr.trim();
  const message = tail === '' ? `${tool} ${reason}` : `${tool} ${reason}: ${tail}`;
  return new ToolError(message, { tool, kind: error.kind, code: error.code, stderr: error.stderr }, error);
}

/** What `-progress pipe:1` says in one line. */
export interface FfmpegProgress {
  /** How far into the output ffmpeg is, in milliseconds of media time. */
  outTimeMs?: number;
  /** Bytes of output written so far. */
  totalSize?: number;
  /** The `progress=end` line. */
  done: boolean;
}

/** A non-negative integer from a `key=value` value, or undefined for `N/A`, a negative sentinel or text. */
function countOf(value: string): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && value !== '' ? n : undefined;
}

/**
 * One line of ffmpeg's `-progress pipe:1` output (`key=value`, a block ending in `progress=continue|end`).
 * `out_time_ms` and `out_time_us` both carry microseconds (`out_time_ms` is a long-standing misnomer, and
 * ffmpeg 5 prints both), so either gives `outTimeMs` after dividing by 1000. A line that says nothing
 * about progress, or `N/A`, gives null.
 */
export function ffmpegProgress(line: string): FfmpegProgress | null {
  const at = line.indexOf('=');
  if (at <= 0) return null;
  const key = line.slice(0, at).trim();
  const value = line.slice(at + 1).trim();
  if (key === 'out_time_ms' || key === 'out_time_us') {
    const micros = countOf(value);
    return micros === undefined ? null : { outTimeMs: micros / 1000, done: false };
  }
  if (key === 'total_size') {
    const totalSize = countOf(value);
    return totalSize === undefined ? null : { totalSize, done: false };
  }
  if (key === 'progress' && (value === 'continue' || value === 'end')) return { done: value === 'end' };
  return null;
}

/** An `onProgress` for `runTool` that parses ffmpeg's `-progress` lines and hands the useful ones to `report`. */
export function ffmpegLines(report: (progress: FfmpegProgress) => void): (line: string) => void {
  return (line) => {
    const progress = ffmpegProgress(line);
    if (progress !== null) report(progress);
  };
}

/**
 * Turns ffmpeg's out-time into `ctx.progress(delta, current)` calls (R532): the share of the source's
 * `sourceSize` that `outTimeMs` is of `durationMs`, reported as bytes as it grows. A time that goes
 * back or repeats reports nothing, `progress=end` counts what is left, and the total never passes
 * `sourceSize`. Without a duration (a clip ffprobe gave none for) the bytes ffmpeg has written so far (`total_size`) stand in:
 * not the source's share, but it moves, and `progress=end` still counts what is left (ledger 190).
 */
export function bytesReporter(
  ctx: Pick<ExportContext, 'progress'>,
  sourceSize: number,
  durationMs: number,
  current?: string,
): (progress: FfmpegProgress) => void {
  const total = Math.max(0, sourceSize);
  let reported = 0;
  return (progress) => {
    let target = reported;
    if (progress.done) target = total;
    else if (durationMs > 0 && progress.outTimeMs !== undefined) target = Math.round(total * Math.min(1, progress.outTimeMs / durationMs));
    else if (durationMs <= 0 && progress.totalSize !== undefined) target = progress.totalSize;
    target = Math.min(total, target);
    if (target <= reported) return;
    ctx.progress(target - reported, current);
    reported = target;
  };
}
