import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Materialized } from '@aim/core/plugins';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { ScriptedWpd, deviceOf, listOf } from '../../../test/helpers/scripted-wpd.ts';
import type { OpenCopy } from '../../../test/helpers/scripted-wpd.ts';
import { cameraLocalPath } from './transport.ts';
import type { CameraFile, CameraPort } from './transport.ts';
import { NO_ANSWER_MESSAGE, SIZE_UNKNOWN, STAGING_SUFFIX, WPD_CANCEL_WAIT_MS, WPD_STALL_WINDOW_MS, WpdTransport } from './wpd-transport.ts';

/**
 * Copy bounds of the camera transport: a copy is bounded by PROGRESS, not by a guess at its size. While a file is in flight a stall window on the injected clock
 * runs out and the file's `<name>.part` (the staging name of the helper's contract) is looked at: if it grew, or the finished file now exists, the
 * window is armed again; if not, the copy is cancelled in the helper. The final reply is bounded too, and a copy that never answers its cancel asks for a
 * restart of the DEVICE helper, so the next copy is not refused as busy for ever.
 */

const ID = String.raw`\\?\usb#vid_04a9&pid_32b4#0000a1b2c3d4#{6ac27878-a6fa-4155-ba85-f98f491d4f33}`;
const GIB4 = 4_294_967_297;

let helper: ScriptedWpd;
let timers: ManualTimers;
let work: string;
let transport: WpdTransport;
let tags: number;
let said: string[];

beforeEach(async () => {
  helper = new ScriptedWpd();
  timers = new ManualTimers();
  tags = 0;
  said = [];
  work = await mkdtemp(path.join(tmpdir(), 'aim-wpd-round2-'));
  helper.list = () => Promise.resolve(listOf([deviceOf(ID)]));
  transport = new WpdTransport({ helper: () => helper, timers, newTag: () => `tag-${++tags}`, log: (line) => said.push(line) });
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

const camera = async (): Promise<CameraPort> => {
  const [port] = await transport.detect();
  return port!;
};

const file = (relpath: string, over: Partial<CameraFile> = {}): CameraFile => {
  const parts = relpath.split('/');
  const name = parts.pop()!;
  return { relpath, size: 11, mtime: 0, handle: `h-${relpath}`, folder: `/${parts.join('/')}`, name, ...over };
};

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

/** Where the helper stages a file while it copies it: the file's computed path and the staging suffix of its contract. */
const partOf = (f: CameraFile, root = work): string => `${cameraLocalPath(root, f)}${STAGING_SUFFIX}`;

/** The helper has written `bytes` of the file so far (its staging file grows; nothing else of it exists yet). */
async function grow(f: CameraFile, bytes: number, root = work): Promise<void> {
  await mkdir(path.dirname(partOf(f, root)), { recursive: true });
  await writeFile(partOf(f, root), 'x'.repeat(bytes));
}

/** The file is whole: written at its path and its event sent (what the real helper does at the end of a file). */
async function land(copy: OpenCopy, f: CameraFile, root = work): Promise<void> {
  const target = cameraLocalPath(root, f);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, 'x'.repeat(f.size));
  copy.event({ handle: f.handle, path: target, size: f.size });
}

/** A copy of these files: what it yielded and the error it ended in. */
async function started(files: CameraFile[], signal?: AbortSignal, root = work): Promise<{ done: Promise<{ got: Materialized[]; error?: Error }> }> {
  const port = await camera();
  const got: Materialized[] = [];
  const done = (async (): Promise<{ got: Materialized[]; error?: Error }> => {
    try {
      for await (const r of transport.fetch(port, files, root, signal)) got.push(r);
    } catch (e) {
      return { got, error: e as Error };
    }
    return { got };
  })();
  await helper.whenCopies(helper.copies.length + 1);
  return { done };
}

/** Fires the stall window and waits until the transport has looked at the disk and either armed it again (`rearmed` more windows in all) or cancelled. */
async function expire(armedBefore: number): Promise<void> {
  timers.fire(WPD_STALL_WINDOW_MS);
  await vi.waitFor(() => {
    const rearmed = timers.delays.filter((d) => d === WPD_STALL_WINDOW_MS).length > armedBefore;
    const cancelled = helper.sent.some((s) => s.cmd === 'wpd.cancel');
    expect(rearmed || cancelled).toBe(true);
  });
}

const windows = (): number => timers.delays.filter((d) => d === WPD_STALL_WINDOW_MS).length;

describe('the window is the same for every file: it does not depend on a size', () => {
  it('is two minutes: long enough for a slow link to deliver one 1 MiB buffer of the helper (about 10 KiB/s), short enough to notice a wedged driver', () => {
    expect(WPD_STALL_WINDOW_MS).toBe(120_000);
  });

  it.each([11, GIB4, SIZE_UNKNOWN])('arms exactly one window of that length for a file listed with size %s', async (size) => {
    const { done } = await started([file('DCIM/A.MP4', { size })]);
    expect(timers.pending).toEqual([WPD_STALL_WINDOW_MS]);
    helper.copies[0]!.done(0);
    await done;
  });
});

describe('a copy that makes progress is never cut short', () => {
  it('re-arms the window when the file’s .part grew since the last look, however long the copy takes, and completes', async () => {
    const a = file('DCIM/A.MP4', { size: SIZE_UNKNOWN });
    const { done } = await started([a]);
    for (let look = 1; look <= 5; look++) {
      await grow(a, look * 1000); // NOSONAR S9382: each look is one window later
      await expire(windows()); // NOSONAR S9382: each look is one window later
    }
    expect(helper.sent.some((s) => s.cmd === 'wpd.cancel')).toBe(false);
    // The file turns out to be 11 bytes: the copied size is the truth, whatever size the listing stood in with.
    await land(helper.copies[0]!, { ...a, size: 11 });
    helper.copies[0]!.done(1);
    const { got, error } = await done;
    expect(error).toBeUndefined();
    expect(got).toEqual([{ file: a, path: cameraLocalPath(work, a) }]);
    expect(timers.pending).toEqual([]);
  });

  it('keeps a copy of a file of 4 GiB and one byte alive past any time a size would allow, as long as bytes keep arriving', async () => {
    const big = file('DCIM/BIG.MP4', { size: GIB4 });
    const { done } = await started([big]);
    for (let look = 1; look <= 40; look++) {
      await grow(big, look); // NOSONAR S9382: each look is one window later
      await expire(windows()); // NOSONAR S9382: each look is one window later
    }
    expect(helper.sent.some((s) => s.cmd === 'wpd.cancel')).toBe(false);
    helper.copies[0]!.done(0);
    await done;
  }, 30_000); // forty real file writes: 2.5 s alone, past the 5 s default when the whole worker project runs at once

  it('counts the finished file appearing (its .part already renamed, its event not yet read) as progress', async () => {
    const a = file('DCIM/A.JPG');
    const { done } = await started([a]);
    const target = cameraLocalPath(work, a);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'x'.repeat(11));
    await expire(windows());
    expect(helper.sent.some((s) => s.cmd === 'wpd.cancel')).toBe(false);
    helper.copies[0]!.event({ handle: a.handle, path: target, size: 11 });
    helper.copies[0]!.done(1);
    await done;
  });

  it('watches the next file after the last event, and if the helper works in another order, any .part of the batch that grew', async () => {
    const [a, b, c] = [file('DCIM/A.JPG'), file('DCIM/B.JPG'), file('DCIM/C.JPG')];
    const { done } = await started([a, b, c]);
    // The helper is copying C, not A: A is the next in order and shows nothing, C's .part grows.
    await grow(c, 10);
    await expire(windows());
    expect(helper.sent.some((s) => s.cmd === 'wpd.cancel')).toBe(false);
    await grow(c, 20);
    await expire(windows());
    expect(helper.sent.some((s) => s.cmd === 'wpd.cancel')).toBe(false);
    helper.copies[0]!.done(0);
    await done;
  });

  it('a .part of a file that was already answered is not progress: only files still in flight are watched', async () => {
    const [a, b] = [file('DCIM/A.JPG'), file('DCIM/B.JPG')];
    const { done } = await started([a, b]);
    await land(helper.copies[0]!, a);
    await vi.waitFor(() => expect(windows()).toBe(2));
    await grow(a, 99);
    await expire(windows());
    expect(helper.sent.at(-1)).toEqual({ cmd: 'wpd.cancel', args: { tag: 'tag-1' } });
    const { got, error } = await done;
    expect(got).toHaveLength(1);
    expect(error?.message).toBe(NO_ANSWER_MESSAGE);
  });
});

describe('a copy that stops making progress is cancelled after one window', () => {
  it('cancels when the .part has stopped growing since the last look: wpd.cancel by the copy’s tag, the copy’s reply awaited, the no-answer failure for what did not land', async () => {
    const a = file('DCIM/A.MP4', { size: SIZE_UNKNOWN });
    const { done } = await started([a]);
    await grow(a, 5000);
    await expire(windows());
    expect(helper.sent.some((s) => s.cmd === 'wpd.cancel')).toBe(false);
    // No more bytes for a whole window.
    await expire(windows());
    expect(helper.sent.at(-1)).toEqual({ cmd: 'wpd.cancel', args: { tag: 'tag-1' } });
    const { got, error } = await done;
    expect(got).toEqual([]);
    expect(error?.message).toBe(NO_ANSWER_MESSAGE);
  });

  it('cancels at the first window when nothing of the file exists at all', async () => {
    const { done } = await started([file('DCIM/A.JPG')]);
    await expire(windows());
    expect(helper.sent.at(-1)).toMatchObject({ cmd: 'wpd.cancel' });
    expect((await done).error?.message).toBe(NO_ANSWER_MESSAGE);
  });

  it('keeps the files that arrived before the stall valid, and gives the next file its own window from its own event', async () => {
    const [a, b] = [file('DCIM/A.JPG'), file('DCIM/B.JPG')];
    const { done } = await started([a, b]);
    await land(helper.copies[0]!, a);
    await vi.waitFor(() => expect(windows()).toBe(2));
    await expire(windows());
    const { got, error } = await done;
    expect(got).toEqual([{ file: a, path: cameraLocalPath(work, a) }]);
    expect(error?.message).toBe(NO_ANSWER_MESSAGE);
  });
});

describe('the stat is a read of a path under the work folder only', () => {
  it('looks at the .part through the work folder as it was spelled (a link stands for an 8.3 spelling): a growing .part keeps the copy alive', async () => {
    const real = path.join(work, 'real');
    const alias = path.join(work, 'alias');
    await mkdir(real);
    await symlink(real, alias, 'junction');
    const a = file('DCIM/A.MP4', { size: SIZE_UNKNOWN });
    const { done } = await started([a], undefined, alias);
    await grow(a, 100, real);
    await expire(windows());
    expect(helper.sent.some((s) => s.cmd === 'wpd.cancel')).toBe(false);
    helper.copies[0]!.done(0);
    await done;
  });

  it('looks at the .part through a work folder spelled in 8.3 form (Windows only, where the volume gives short names: skipped with that reason where it does not): a growing .part keeps the copy alive', async (ctx) => {
    const long = path.join(work, 'a work folder with a long name');
    await mkdir(long);
    const short = process.platform === 'win32' ? await shortNameOf(long) : long;
    if (process.platform !== 'win32' || short.toLowerCase() === long.toLowerCase()) ctx.skip();
    const a = file('DCIM/A.MP4', { size: SIZE_UNKNOWN });
    const { done } = await started([a], undefined, short);
    await grow(a, 100, long);
    await expire(windows());
    expect(helper.sent.some((s) => s.cmd === 'wpd.cancel')).toBe(false);
    helper.copies[0]!.done(0);
    await done;
  }, 15_000); // one PowerShell start for the short name under the lane's load (measured 0.6 s at most)

  it('asks the disk about the .part and the finished file of the files in flight, and nothing outside the work folder', async () => {
    const asked: string[] = [];
    const mine = new WpdTransport({
      helper: () => helper,
      timers,
      newTag: () => 'x',
      log: () => undefined,
      stat: (p) => {
        asked.push(p);
        return Promise.reject(new Error('ENOENT'));
      },
    });
    const [port] = await mine.detect();
    const [a, b] = [file('DCIM/A.JPG'), file('DCIM/B.JPG')];
    const running = collect(mine.fetch(port!, [a, b], work));
    await helper.whenCopies(1);
    timers.fire(WPD_STALL_WINDOW_MS);
    await running.catch(() => undefined);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((p) => path.relative(work, p).split(path.sep)[0] !== '..')).toBe(true);
    expect(asked).toContain(partOf(a));
    expect(asked).toContain(cameraLocalPath(work, a));
  });
});

describe('the final reply is bounded too (the helper closes the device after the last file)', () => {
  it('ends the batch by its events when no final reply comes within the short wait after the last event: the files done stay done, nothing fails, the helper is told to cancel and asked to restart', async () => {
    const restarts: number[] = [];
    helper.restart = () => {
      restarts.push(1);
      return Promise.resolve(true);
    };
    helper.cancelsAnswerAtOnce = false;
    const [a, b] = [file('DCIM/A.JPG'), file('DCIM/B.JPG')];
    const { done } = await started([a, b]);
    await land(helper.copies[0]!, a);
    await land(helper.copies[0]!, b);
    await timers.whenArmed(WPD_CANCEL_WAIT_MS);
    expect(timers.pending).toEqual([WPD_CANCEL_WAIT_MS]);
    timers.fire(WPD_CANCEL_WAIT_MS);
    const { got, error } = await done;
    expect(error).toBeUndefined();
    expect(got.map((r) => ('path' in r ? 'landed' : r.error))).toEqual(['landed', 'landed']);
    expect(helper.sent.at(-1)).toEqual({ cmd: 'wpd.cancel', args: { tag: 'tag-1' } });
    expect(restarts).toHaveLength(1);
  });

  it('a final reply that comes in time ends the batch as before, with no cancel, no restart and no timer left', async () => {
    helper.restart = () => Promise.reject(new Error('must not be asked'));
    const a = file('DCIM/A.JPG');
    const { done } = await started([a]);
    await land(helper.copies[0]!, a);
    helper.copies[0]!.done(1);
    expect((await done).error).toBeUndefined();
    expect(helper.sent.some((s) => s.cmd === 'wpd.cancel')).toBe(false);
    expect(timers.pending).toEqual([]);
  });

  it('the line is free again after the bounded wait: the next copy starts', async () => {
    helper.cancelsAnswerAtOnce = false;
    const a = file('DCIM/A.JPG');
    const { done } = await started([a]);
    const port = await camera();
    const next = collect(transport.fetch(port, [file('DCIM/N.JPG')], work));
    await land(helper.copies[0]!, a);
    await timers.whenArmed(WPD_CANCEL_WAIT_MS);
    timers.fire(WPD_CANCEL_WAIT_MS);
    await done;
    await helper.whenCopies(2);
    helper.copies[1]!.done(0);
    expect(await next).toEqual([]);
  });
});

describe('a copy that never answers its cancel asks for a restart of the device helper', () => {
  it('asks once, when the cancelled copy’s reply is overdue, and the next copy waits for the restart before it starts', async () => {
    let finish: (ok: boolean) => void = () => undefined;
    const asked: number[] = [];
    helper.restart = () => {
      asked.push(1);
      return new Promise<boolean>((resolve) => {
        finish = resolve;
      });
    };
    helper.cancelsAnswerAtOnce = false;
    const { done } = await started([file('DCIM/A.JPG')]);
    const port = await camera();
    const next = collect(transport.fetch(port, [file('DCIM/N.JPG')], work));
    await expire(windows());
    await timers.whenArmed(WPD_CANCEL_WAIT_MS);
    expect(asked).toHaveLength(0);
    timers.fire(WPD_CANCEL_WAIT_MS);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    // The restart is under way: the line is held, so the next copy has not been sent to the helper.
    await Promise.resolve();
    expect(helper.copies).toHaveLength(1);
    finish(true);
    expect((await done).error?.message).toBe(NO_ANSWER_MESSAGE);
    await helper.whenCopies(2);
    helper.copies[1]!.done(0);
    expect(await next).toEqual([]);
    expect(asked).toHaveLength(1);
  });

  it('does not ask when the copy answers its cancel, in the stall case and in the job’s cancel case', async () => {
    helper.restart = () => Promise.reject(new Error('must not be asked'));
    const { done } = await started([file('DCIM/A.JPG')]);
    await expire(windows());
    expect((await done).error?.message).toBe(NO_ANSWER_MESSAGE);
    const abort = new AbortController();
    const second = await started([file('DCIM/B.JPG')], abort.signal);
    abort.abort();
    expect((await second.done).error).toBeUndefined();
  });

  it('goes on when the restart is refused, fails, or the helper cannot be restarted on request: the batch still fails as no-answer and the line is freed', async () => {
    for (const restart of [() => Promise.resolve(false), () => Promise.reject(new Error('could not')), undefined] as const) {
      helper.restart = restart;
      helper.cancelsAnswerAtOnce = false;
      const round = helper.copies.length + 1;
      const { done } = await started([file(`DCIM/R${round}.JPG`)]);
      await expire(windows()); // NOSONAR S9382: one case after another
      await timers.whenArmed(WPD_CANCEL_WAIT_MS); // NOSONAR S9382: one case after another
      timers.fire(WPD_CANCEL_WAIT_MS);
      expect((await done).error?.message).toBe(NO_ANSWER_MESSAGE); // NOSONAR S9382: one case after another
    }
  });
});

/** The 8.3 short spelling of an existing folder, by the system's own file-system object (a read; nothing is changed); the folder goes in the environment, so no quoting is needed. */
async function shortNameOf(folder: string): Promise<string> {
  const windows = process.env.SystemRoot ?? String.raw`C:\Windows`;
  const powershell = path.win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:AIM_SHORT_OF).ShortPath';
  const { stdout } = await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, env: { ...process.env, AIM_SHORT_OF: folder } });
  return stdout.trim();
}
