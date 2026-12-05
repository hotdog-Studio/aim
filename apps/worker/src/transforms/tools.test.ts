import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setStreamRunner, SysError } from '../sys.ts';
import { setToolResolver } from '../tools.ts';
import type { StreamOptions, StreamResult } from '../sys.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { bytesReporter, ffmpegLines, ffmpegProgress, runTool, STDERR_TAIL_LINES, ToolError } from './tools.ts';
import type { CancelScheduler } from './tools.ts';

interface Call { cmd: string; args: string[]; opts: StreamOptions }

let ctx: TestExportContext;
let calls: Call[];

/** Replaces the streaming runner with `behave`, which gets the options the tool was started with. */
function fake(behave: (opts: StreamOptions, call: Call) => Promise<StreamResult>): void {
  setStreamRunner(async (cmd, args, opts = {}) => {
    const call = { cmd, args, opts };
    calls.push(call);
    return behave(opts, call);
  });
}

/** Resolves like a child that ran to the end, and rejects like one that was stopped when the signal aborts. */
const ok: StreamResult = { code: 0, stderrTail: [] };
function untilAborted(signal: AbortSignal | undefined): Promise<StreamResult> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new SysError('ffmpeg', [], null, '', 'ffmpeg aborted')), { once: true });
  });
}

/** A scheduler the test drives by hand: `tick()` is one poll. */
function manualScheduler(): { schedule: CancelScheduler; tick(): void; stopped: () => boolean; every: () => number | undefined } {
  let poll: (() => void) | undefined;
  let stopped = false;
  let every: number | undefined;
  return {
    schedule: (fn, ms) => {
      poll = fn;
      every = ms;
      return () => {
        stopped = true;
      };
    },
    tick: () => poll?.(),
    stopped: () => stopped,
    every: () => every,
  };
}

beforeEach(() => {
  ctx = makeTestContext();
  calls = [];
});

afterEach(async () => {
  setToolResolver(null);
  vi.unstubAllEnvs();
  setStreamRunner(null);
  await ctx.cleanup();
});

describe('ffmpegProgress', () => {
  it('reads the out time in milliseconds from either key, which ffmpeg writes in microseconds', () => {
    expect(ffmpegProgress('out_time_ms=1500000')).toEqual({ outTimeMs: 1500, done: false });
    expect(ffmpegProgress('out_time_us=2500000')).toEqual({ outTimeMs: 2500, done: false });
    expect(ffmpegProgress('out_time_us=0')).toEqual({ outTimeMs: 0, done: false });
  });

  it('reads the size so far and the end of the run', () => {
    expect(ffmpegProgress('total_size=1048576')).toEqual({ totalSize: 1_048_576, done: false });
    expect(ffmpegProgress('progress=continue')).toEqual({ done: false });
    expect(ffmpegProgress('progress=end')).toEqual({ done: true });
  });

  it('gives nothing for the other keys, for N/A values and for a negative time', () => {
    for (const line of ['frame=120', 'fps=25.0', 'speed=1.5x', 'out_time=00:00:01.500000', 'out_time_ms=N/A', 'total_size=N/A', 'out_time_us=-9223372036854775807', 'progress=weird', 'no equals sign', '=x', '']) {
      expect(ffmpegProgress(line)).toBeNull();
    }
  });
});

describe('bytesReporter', () => {
  it('reports byte deltas proportional to the out time, in source-size terms', () => {
    const report = bytesReporter(ctx, 1000, 10_000, 'DCIM/A.MP4');
    report({ outTimeMs: 2500, done: false });
    report({ outTimeMs: 5000, done: false });
    report({ totalSize: 99, done: false });
    expect(ctx.progressCalls).toEqual([[250, 'DCIM/A.MP4'], [250, 'DCIM/A.MP4']]);
  });

  it('never reports a backwards or repeated time, and never more than the source size in all', () => {
    const report = bytesReporter(ctx, 1000, 10_000);
    report({ outTimeMs: 6000, done: false });
    report({ outTimeMs: 4000, done: false });
    report({ outTimeMs: 6000, done: false });
    report({ outTimeMs: 90_000, done: false });
    report({ done: true });
    report({ outTimeMs: 99_999, done: false });
    const total = ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0);
    expect(total).toBe(1000);
    expect(ctx.progressCalls.map(([bytes]) => bytes)).toEqual([600, 400]);
  });

  it('counts the rest of the source when ffmpeg says it is done, and has no times to go by without a duration', () => {
    const report = bytesReporter(ctx, 800, 0);
    report({ outTimeMs: 100, done: false });
    expect(ctx.progressCalls).toEqual([]);
    report({ done: true });
    expect(ctx.progressCalls).toEqual([[800, undefined]]);
  });

  it('goes by the output size so far when the clip has no duration, never past the source size (ledger 190)', () => {
    const report = bytesReporter(ctx, 800, 0, 'A.MTS');
    report({ outTimeMs: 100, done: false });
    report({ totalSize: 300, done: false });
    report({ totalSize: 300, done: false });
    report({ totalSize: 500, done: false });
    report({ totalSize: 5000, done: false });
    report({ done: true });
    expect(ctx.progressCalls).toEqual([[300, 'A.MTS'], [200, 'A.MTS'], [300, 'A.MTS']]);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(800);
  });

  it('keeps going by the out time, not the output size, when the clip has a duration', () => {
    const report = bytesReporter(ctx, 1000, 10_000);
    report({ totalSize: 900, done: false });
    expect(ctx.progressCalls).toEqual([]);
  });

  it('reports nothing for an empty source', () => {
    const report = bytesReporter(ctx, 0, 1000);
    report({ outTimeMs: 500, done: false });
    report({ done: true });
    expect(ctx.progressCalls).toEqual([]);
  });
});

describe('ffmpegLines', () => {
  it('feeds the parsed progress lines to the reporter and ignores the rest', () => {
    const seen: unknown[] = [];
    const onLine = ffmpegLines((p) => seen.push(p));
    for (const line of ['frame=3', 'out_time_us=1000000', 'speed=2x', 'progress=end']) onLine(line);
    expect(seen).toEqual([{ outTimeMs: 1000, done: false }, { done: true }]);
  });
});

describe('runTool', () => {
  it('gives the stream a note that lands in the job log as a warning: how the tool was ended, what was left running (final review I2 (1))', async () => {
    fake(async (opts) => {
      opts.onNote?.('The process list could not be read: what it started may be left running.');
      return ok;
    });
    await runTool('ffmpeg', ['-i', 'x'], { ctx });
    expect(ctx.logs).toContain('warn: The process list could not be read: what it started may be left running.');
  });

  it('runs the tool with the arguments as given and hands every stdout line to onProgress', async () => {
    fake(async (opts) => {
      opts.onStdoutLine?.('out_time_ms=1000');
      opts.onStdoutLine?.('progress=end');
      return ok;
    });
    const lines: string[] = [];
    await runTool('ffmpeg', ['-i', 'in.mp4', '-progress', 'pipe:1', 'out.mp4'], { ctx, onProgress: (l) => lines.push(l), timeoutMs: 5000 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ cmd: 'ffmpeg', args: ['-i', 'in.mp4', '-progress', 'pipe:1', 'out.mp4'], opts: { timeoutMs: 5000, stderrTailLines: STDERR_TAIL_LINES } });
    expect(lines).toEqual(['out_time_ms=1000', 'progress=end']);
  });

  it('turns ffmpeg progress into byte deltas through the reporter', async () => {
    fake(async (opts) => {
      for (const line of ['out_time_us=2000000', 'progress=continue', 'out_time_us=4000000', 'progress=end']) opts.onStdoutLine?.(line);
      return ok;
    });
    await runTool('ffmpeg', [], { ctx, onProgress: ffmpegLines(bytesReporter(ctx, 400, 4000, 'A.MP4')) });
    expect(ctx.progressCalls).toEqual([[200, 'A.MP4'], [200, 'A.MP4']]);
  });

  it('hands every stderr line to onStderr as the tool writes it (ledger 111)', async () => {
    fake(async (opts) => {
      opts.onStderrLine?.('Panorama should contain at least 3 control point');
      opts.onStderrLine?.('second');
      return ok;
    });
    const lines: string[] = [];
    await runTool('cpclean', [], { ctx, onStderr: (l) => lines.push(l) });
    expect(lines).toEqual(['Panorama should contain at least 3 control point', 'second']);
  });

  it('fails with the tool, its exit code and the last stderr lines', async () => {
    const tail = Array.from({ length: STDERR_TAIL_LINES }, (_, i) => `err ${i}`);
    fake(async () => {
      throw new SysError('ffmpeg', ['-i', '/a/b.mp4'], 1, tail.join('\n'));
    });
    const error = (await runTool('ffmpeg', ['-i', '/a/b.mp4'], { ctx }).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message.startsWith('ffmpeg exited with code 1')).toBe(true);
    for (const line of tail) expect(error.message).toContain(line);
    // The arguments (paths) stay out of the message; the cause keeps the whole SysError.
    expect(error.message).not.toContain('/a/b.mp4');
    expect(error.cause).toBeInstanceOf(SysError);
  });

  it('says in words what the job log shows when Windows could not start a bundled tool (0xC0000135), keeping the number and the tool\'s own last lines', async () => {
    fake(async () => {
      throw new SysError('align_image_stack', ['a.tif'], 3221225781, 'nothing else');
    });
    const error = (await runTool('align_image_stack', ['a.tif'], { ctx }).catch((e: unknown) => e)) as ToolError;
    expect(error.message).toBe('align_image_stack exited with code 3221225781: Windows could not start it: a DLL it needs is missing (0xC0000135): nothing else');
    expect(error).toMatchObject({ tool: 'align_image_stack', kind: 'exit', code: 3221225781 });
    fake(async () => {
      throw new SysError('enfuse', [], 3221225781, '');
    });
    expect(((await runTool('enfuse', [], { ctx }).catch((e: unknown) => e)) as Error).message).toBe('enfuse exited with code 3221225781: Windows could not start it: a DLL it needs is missing (0xC0000135)');
  });

  it('says a timeout in the tool\'s words', async () => {
    fake(async () => {
      throw new SysError('exiftool', ['x'], null, 'partial', 'exiftool x timed out after 50ms', 'timeout');
    });
    const error = (await runTool('exiftool', ['x'], { ctx, timeoutMs: 50 }).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe('exiftool timed out after 50ms: partial');
  });

  it('knows a timeout by the SysError\'s kind, not by its words (ledger 94)', async () => {
    fake(async () => {
      throw new SysError('exiftool', ['x'], null, '', 'exiftool x timed out after 50ms but this one only says so', 'failed');
    });
    const error = (await runTool('exiftool', ['x'], { ctx, timeoutMs: 50 }).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe('exiftool could not run');
  });

  it('carries the reason, the exit code and the stderr tail as fields, so a caller reads them instead of the sentence (ledger 94, 313)', async () => {
    fake(async () => {
      throw new SysError('dnglab', ['convert'], 7, 'first\nNo decoder found, model \'X\'');
    });
    const exited = (await runTool('dnglab', ['convert'], { ctx }).catch((e: unknown) => e)) as ToolError;
    expect(exited).toBeInstanceOf(ToolError);
    expect(exited).toMatchObject({ tool: 'dnglab', kind: 'exit', code: 7, stderr: 'first\nNo decoder found, model \'X\'' });
    expect(exited.cause).toBeInstanceOf(SysError);

    fake(async () => {
      throw new SysError('dnglab', ['convert'], null, '', 'dnglab convert timed out after 9ms', 'timeout');
    });
    const slow = (await runTool('dnglab', ['convert'], { ctx, timeoutMs: 9 }).catch((e: unknown) => e)) as ToolError;
    expect(slow).toMatchObject({ kind: 'timeout', code: null, message: 'dnglab timed out after 9ms' });
  });

  it('passes a "not found" error through as it is', async () => {
    fake(async () => {
      throw new Error('dnglab not found');
    });
    await expect(runTool('dnglab', [], { ctx })).rejects.toThrow('dnglab not found');
  });

  it('says "<tool> not found" for a binary that is not installed (the real runner)', async () => {
    setStreamRunner(null);
    // The lookup walks PATH one stat at a time (and PATHEXT on top of it on Windows): an empty PATH keeps the case off the host's directories, which a loaded box reads slowly.
    const empty = await mkdtemp(path.join(tmpdir(), 'aim-path-'));
    try {
      vi.stubEnv('PATH', empty);
      await expect(runTool('definitely-not-installed-tool', ['-x'], { ctx })).rejects.toThrow('definitely-not-installed-tool not found');
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it('says "<tool> was left out when AIM was installed" for a tool the installer left out (the real runner), the words every transform shows for its file', async () => {
    setStreamRunner(null);
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['ffmpeg', 'align_image_stack']) });
    await expect(runTool('ffmpeg', ['-i', 'a'], { ctx })).rejects.toThrow('ffmpeg was left out when AIM was installed');
    await expect(runTool('align_image_stack', [], { ctx })).rejects.toThrow('align_image_stack was left out when AIM was installed (part of Hugin)');
    await expect(runTool('dnglab', [], { ctx })).rejects.toThrow('dnglab not found');
  });

  describe('cancel', () => {
    it('aborts the child when the context\'s signal aborts, and throws', async () => {
      fake((opts) => untilAborted(opts.signal));
      const running = runTool('ffmpeg', ['-i', 'a'], { ctx }).catch((e: unknown) => e);
      ctx.cancel();
      const error = (await running) as Error;
      expect(calls[0]!.opts.signal).toBe(ctx.signal);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('ffmpeg cancelled');
    });

    it('does not start the tool for a job that is already cancelled', async () => {
      ctx.cancel();
      fake(async () => ok);
      await expect(runTool('ffmpeg', [], { ctx })).rejects.toThrow('ffmpeg cancelled');
      expect(calls).toEqual([]);
    });

    it('polls ctx.cancelled() when the context has no signal, and stops polling when the tool ends', async () => {
      const noSignal = { cancelled: ctx.cancelled, signal: undefined };
      const timer = manualScheduler();
      fake((opts) => untilAborted(opts.signal));
      const running = runTool('ffmpeg', [], { ctx: noSignal, schedule: timer.schedule }).catch((e: unknown) => e);
      expect(timer.every()).toBe(250);
      timer.tick();
      expect(calls[0]!.opts.signal?.aborted).toBe(false);
      expect(timer.stopped()).toBe(false);
      ctx.cancel();
      timer.tick();
      expect(calls[0]!.opts.signal?.aborted).toBe(true);
      expect(((await running) as Error).message).toBe('ffmpeg cancelled');
      expect(timer.stopped()).toBe(true);
    });

    it('polls at the interval it is given', async () => {
      const timer = manualScheduler();
      fake(async () => ok);
      await runTool('ffmpeg', [], { ctx: { cancelled: () => false }, schedule: timer.schedule, pollEveryMs: 40 });
      expect(timer.every()).toBe(40);
      expect(timer.stopped()).toBe(true);
    });

    it('does not poll when the context has a signal', async () => {
      const timer = manualScheduler();
      fake(async () => ok);
      await runTool('ffmpeg', [], { ctx, schedule: timer.schedule });
      expect(timer.every()).toBeUndefined();
    });

    it('reports a failure after a cancel as the cancel, whatever the child said', async () => {
      fake(async (opts) => {
        ctx.cancel();
        expect(opts.signal?.aborted).toBe(true);
        throw new SysError('ffmpeg', [], 255, 'Exiting normally, received signal 15.');
      });
      await expect(runTool('ffmpeg', [], { ctx })).rejects.toThrow('ffmpeg cancelled');
    });
  });
});
