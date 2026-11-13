import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { makeWicHeics } from '../../../../test/helpers/heic-fixtures.ts';
import type { WicHeicName } from '../../../../test/helpers/heic-fixtures.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { pictureOf, UPRIGHT_QUARTERS } from '../../test/helpers/heic-picture.ts';
import { setStreamRunner, SysError } from '../sys.ts';
import type { StreamOptions, StreamResult } from '../sys.ts';
import { childEntryOf, createWasmDecoder, DECODE_TIMEOUT_MS, decoderKindFor } from './heif-decode.ts';
import type { BoundTimer, DecodeNotes } from './heif-decode.ts';
import { MAX_FILE_BYTES, MAX_PIXELS, RESULT_PREFIX } from './heif-wasm.ts';

/** Which decoder a platform gets, and how the built-in one runs: in a process of its own, bounded, cancellable, writing a `.part`. */
let dir: string;
let ctx: TestExportContext;
let said: Array<[string, string]>;
const notes = (quality = 90): DecodeNotes => ({ quality, say: (key, line) => said.push([key, line]) });

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-heif-decode-'));
  ctx = makeTestContext();
  said = [];
});

afterEach(async () => {
  setStreamRunner(null);
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

describe('which decoder a platform gets', () => {
  it.each([
    ['linux', 'tools'],
    ['win32', 'wasm'],
    ['darwin', 'wasm'],
  ] as const)('%s uses the %s decoder', (platform, kind) => {
    expect(decoderKindFor(platform)).toBe(kind);
  });

  it('starts the child from its own source in development and from the bundle\'s sibling in production', () => {
    expect(childEntryOf(pathToFileURL('/repo/apps/worker/src/transforms/heif-decode.ts').href)).toBe(path.resolve('/repo/apps/worker/src/transforms/heif-wasm-child.ts'));
    expect(childEntryOf(pathToFileURL('/app/worker/dist/main.mjs').href)).toBe(path.resolve('/app/worker/dist/heif-wasm-child.mjs'));
  });

  it('bounds one decode at three minutes, 64 megapixels and 256 MiB', () => {
    expect([DECODE_TIMEOUT_MS, MAX_PIXELS, MAX_FILE_BYTES]).toEqual([180_000, 64_000_000, 256 * 1024 * 1024]);
  });
});

// --- With a fake process ---------------------------------------------------------------------------------

interface Call {
  cmd: string;
  args: string[];
  opts: StreamOptions;
}
let calls: Call[];
type Answer = (call: Call) => Promise<StreamResult>;
const ok: StreamResult = { code: 0, stderrTail: [] };

function install(answer: Answer): void {
  calls = [];
  setStreamRunner(async (cmd, args, opts = {}) => {
    const call = { cmd, args, opts };
    calls.push(call);
    return answer(call);
  });
}

/** A child that writes its `.part` and says what it made, as the real one does. */
const makes =
  (result: { width: number; height: number; images: number; primary: number }): Answer =>
  async (call) => {
    await writeFile(call.args[3]!, 'jpeg-bytes');
    call.opts.onStdoutLine?.(`${RESULT_PREFIX}${JSON.stringify(result)}`);
    return ok;
  };
const one = { width: 320, height: 240, images: 1, primary: 1 };

/** A clock the test advances: it records each wait asked for and how often one was cancelled, and `fire()` makes the latest wait run out. */
function fakeClock(): { timer: BoundTimer; waits: number[]; cancelled: () => number; fire: () => void } {
  const waits: number[] = [];
  const fires: Array<() => void> = [];
  let cancelled = 0;
  const timer: BoundTimer = (fire, ms) => {
    waits.push(ms);
    fires.push(fire);
    return () => {
      cancelled += 1;
    };
  };
  return { timer, waits, cancelled: () => cancelled, fire: () => fires.at(-1)?.() };
}

const decoder = (extra: Parameters<typeof createWasmDecoder>[0] = {}): ReturnType<typeof createWasmDecoder> =>
  createWasmDecoder({ execPath: '/aim/node', childPath: '/aim/heif-wasm-child.mjs', timeoutMs: 5000, maxPixels: 1000, maxFileBytes: 2000, ...extra });

async function source(name = 'IMG_0001.HEIC', relpath = `DCIM/100APPLE/${name}`): Promise<MediaFile> {
  const file = path.join(dir, 'card', name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'heic-bytes');
  return { path: file, relpath, size: 10, mtime: 0, kind: 'photo', fileRowId: 1 };
}

const outOf = (): string => path.join(dir, 'work', 'IMG_0001.jpg');
const gone = async (file: string): Promise<boolean> => stat(file).then(() => false, () => true);

describe('the built-in decoder, in a process of its own', () => {
  it('starts AIM\'s Node on the child with the file, a .part name, the quality and the caps, never a shell', async () => {
    install(makes(one));
    const file = await source();
    await mkdir(path.dirname(outOf()), { recursive: true });
    await decoder().toJpeg(file, outOf(), ctx, notes(85));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe('/aim/node');
    expect(calls[0]!.args).toEqual(['--no-warnings', '/aim/heif-wasm-child.mjs', file.path, `${outOf()}.part`, '85', '1000', '2000']);
  });

  it('puts the result where the transform asked: the .part is renamed into place and no .part is left', async () => {
    install(makes(one));
    await mkdir(path.dirname(outOf()), { recursive: true });
    await decoder().toJpeg(await source(), outOf(), ctx, notes());
    expect(await readFile(outOf(), 'utf8')).toBe('jpeg-bytes');
    expect(await gone(`${outOf()}.part`)).toBe(true);
  });

  it("gives the child a signal that the job's cancel ends, and starts the time bound on its own clock", async () => {
    const clock = fakeClock();
    install(async (call) => {
      expect(call.opts.signal?.aborted).toBe(false);
      ctx.cancel();
      expect(call.opts.signal?.aborted).toBe(true);
      return makes(one)(call);
    });
    await mkdir(path.dirname(outOf()), { recursive: true });
    await decoder({ timer: clock.timer }).toJpeg(await source(), outOf(), ctx, notes());
    expect(clock.waits).toEqual([5000]);
    expect(clock.cancelled()).toBe(1);
    expect(calls[0]!.opts.timeoutMs).toBeUndefined();
  });

  it('uses the limits it states when none are given', async () => {
    install(makes(one));
    await mkdir(path.dirname(outOf()), { recursive: true });
    const clock = fakeClock();
    await createWasmDecoder({ execPath: '/aim/node', childPath: '/aim/c.mjs', timer: clock.timer }).toJpeg(await source(), outOf(), ctx, notes());
    expect(calls[0]!.args.slice(-2)).toEqual([String(MAX_PIXELS), String(MAX_FILE_BYTES)]);
    expect(clock.waits).toEqual([DECODE_TIMEOUT_MS]);
  });

  it('says once, with its key, that a file holds several images and which one it took', async () => {
    install(makes({ width: 320, height: 240, images: 3, primary: 2 }));
    await mkdir(path.dirname(outOf()), { recursive: true });
    const file = await source();
    await decoder().toJpeg(file, outOf(), ctx, notes());
    expect(said).toEqual([['images', `${file.relpath} holds 3 images; converting the primary one (2), as for every such file of the job`]]);
  });

  it('says nothing for a file with one image', async () => {
    install(makes(one));
    await mkdir(path.dirname(outOf()), { recursive: true });
    await decoder().toJpeg(await source(), outOf(), ctx, notes());
    expect(said).toEqual([]);
  });

  it('replaces an output that is already there', async () => {
    install(makes(one));
    await mkdir(path.dirname(outOf()), { recursive: true });
    await writeFile(outOf(), 'old');
    await decoder().toJpeg(await source(), outOf(), ctx, notes());
    expect(await readFile(outOf(), 'utf8')).toBe('jpeg-bytes');
  });
});

describe('the built-in decoder: what goes wrong', () => {
  const failing = (code: number, ...stderr: string[]): Answer => async (call) => {
    await writeFile(call.args[3]!, 'half');
    throw new SysError('/aim/node', call.args, code, stderr.join('\n'));
  };
  const attempt = async (answer: Answer): Promise<Error> => {
    install(answer);
    await mkdir(path.dirname(outOf()), { recursive: true });
    return decoder()
      .toJpeg(await source(), outOf(), ctx, notes())
      .then(
        () => new Error('it did not fail'),
        (e: unknown) => e as Error,
      );
  };

  it('reports the child\'s own last line when it refuses a file, and leaves no .part and no output', async () => {
    const e = await attempt(failing(1, 'a warning', 'the picture is 70.0 megapixels (10000x7000); the built-in HEIC decoder takes up to 64.0 megapixels'));
    expect(e.message).toBe('the picture is 70.0 megapixels (10000x7000); the built-in HEIC decoder takes up to 64.0 megapixels');
    expect(await gone(`${outOf()}.part`)).toBe(true);
    expect(await gone(outOf())).toBe(true);
  });

  it('ends a child that outlives the bound when the clock reaches it, says so, and removes the .part (no real wait: the test advances the clock)', async () => {
    const clock = fakeClock();
    install((call) =>
      new Promise((_resolve, reject) => {
        void writeFile(call.args[3]!, 'half').then(() => clock.fire());
        call.opts.signal?.addEventListener('abort', () => reject(new SysError('/aim/node', call.args, null, '', 'aborted', 'aborted')));
      }),
    );
    await mkdir(path.dirname(outOf()), { recursive: true });
    const e = await decoder({ timer: clock.timer })
      .toJpeg(await source(), outOf(), ctx, notes())
      .then(
        () => new Error('it did not fail'),
        (error: unknown) => error as Error,
      );
    expect(e.message).toBe('the built-in HEIC decoder timed out after 5 s');
    expect(await gone(`${outOf()}.part`)).toBe(true);
    expect(await gone(outOf())).toBe(true);
    expect(clock.cancelled()).toBe(1);
  });

  it('says it could not start when the process cannot be made', async () => {
    const e = await attempt(async (call) => {
      throw new SysError('/aim/node', call.args, null, 'spawn /aim/node ENOENT', 'could not run', 'failed');
    });
    expect(e.message).toMatch(/^the built-in HEIC decoder could not start: /);
  });

  it('says the system ended it when it was killed with no word and no exit code', async () => {
    const e = await attempt(async (call) => {
      throw new SysError('/aim/node', call.args, null, '', 'failed', 'failed');
    });
    expect(e.message).toBe('the built-in HEIC decoder was ended by the system (out of memory?)');
  });

  it('says it could not start when the runner finds no such program', async () => {
    const e = await attempt(async () => {
      throw new Error('/aim/node not found');
    });
    expect(e.message).toBe('the built-in HEIC decoder could not start: /aim/node not found');
  });

  it('says what a crash looked like when the child died with no word (out of memory ends a process with no message)', async () => {
    const e = await attempt(failing(134));
    expect(e.message).toBe('the built-in HEIC decoder stopped with code 134 and no message (out of memory?)');
  });

  it('turns a stop by the job\'s cancel into "cancelled" and removes the .part', async () => {
    const e = await attempt(async (call) => {
      await writeFile(call.args[3]!, 'half');
      ctx.cancel();
      throw new SysError('/aim/node', call.args, null, '', 'aborted', 'aborted');
    });
    expect(e.message).toBe('the built-in HEIC decoder cancelled');
    expect(await gone(`${outOf()}.part`)).toBe(true);
  });

  it('starts nothing for a job that is already cancelled', async () => {
    install(makes(one));
    ctx.cancel();
    await mkdir(path.dirname(outOf()), { recursive: true });
    await expect(decoder().toJpeg(await source(), outOf(), ctx, notes())).rejects.toThrow('cancelled');
    expect(calls).toEqual([]);
  });

  it('fails the file when the child exits 0 but reports no result', async () => {
    const e = await attempt(async () => ok);
    expect(e.message).toBe('the built-in HEIC decoder finished without saying what it made');
    expect(await gone(outOf())).toBe(true);
  });

  it('fails the file when the child reports a result but wrote no file', async () => {
    const e = await attempt(async (call) => {
      call.opts.onStdoutLine?.(`${RESULT_PREFIX}${JSON.stringify(one)}`);
      return ok;
    });
    expect(e.message).toMatch(/wrote no file/);
  });

  it('ignores stdout lines that are not its result and a result it cannot read', async () => {
    const e = await attempt(async (call) => {
      call.opts.onStdoutLine?.('noise');
      call.opts.onStdoutLine?.(`${RESULT_PREFIX}{not json`);
      call.opts.onStdoutLine?.(`${RESULT_PREFIX}${JSON.stringify({ images: 'two' })}`);
      return ok;
    });
    expect(e.message).toBe('the built-in HEIC decoder finished without saying what it made');
  });
});

// --- With the real process, on this machine ----------------------------------------------------------------------

describe('the built-in decoder with its real child process', () => {
  let heics: Record<WicHeicName, string>;
  const real = async (name: WicHeicName, quality = 90): Promise<{ out: string; error?: Error }> => {
    setStreamRunner(null);
    const out = path.join(dir, 'work', `${name}.jpg`);
    await mkdir(path.dirname(out), { recursive: true });
    const file: MediaFile = { path: heics[name], relpath: `DCIM/${name}.heic`, size: 1, mtime: 0, kind: 'photo', fileRowId: 1 };
    try {
      await createWasmDecoder().toJpeg(file, out, ctx, notes(quality));
      return { out };
    } catch (e) {
      return { out, error: e as Error };
    }
  };

  beforeEach(async () => {
    heics = await makeWicHeics(path.join(dir, 'card'));
  });

  it('converts a real HEIC through a real Node child: upright, at its size, and no .part left', async () => {
    const { out, error } = await real('plain');
    expect(error).toBeUndefined();
    expect(await pictureOf(out)).toEqual({ width: 320, height: 240, quarters: UPRIGHT_QUARTERS });
    expect(await gone(`${out}.part`)).toBe(true);
  }, 30_000);

  it('says what is wrong with a file it cannot read, in the child\'s own words', async () => {
    await writeFile(heics.plain, 'this is not a HEIC');
    const { out, error } = await real('plain');
    expect(error?.message).toMatch(/^the file is not a HEIC\/HEIF file libheif can read/);
    expect(await gone(out)).toBe(true);
    expect(await gone(`${out}.part`)).toBe(true);
  }, 30_000);

  it('says which of two images it took, from the child\'s report', async () => {
    const { error } = await real('collection');
    expect(error).toBeUndefined();
    expect(said).toEqual([['images', expect.stringContaining('holds 2 images; converting the primary one (1)')]]);
  }, 30_000);

  it('ends a real child that never returns when the bound runs out, with the file failed cleanly and the child gone by identity', async () => {
    // A stand-in decode: it says it is running (its ready file holds its pid) and then never returns.
    const hang = path.join(dir, 'hang-child.mjs');
    await writeFile(hang, ["import { writeFileSync } from 'node:fs';", "writeFileSync(process.argv[3] + '.ready', String(process.pid));", 'setInterval(() => {}, 1000);', ''].join('\n'));
    const processes = (await import(pathToFileURL(fileURLToPath(new URL('../../../../scripts/test-processes.mjs', import.meta.url))).href)) as {
      knownAliveWhenWritten(pids: number[], file: string): Map<number, number>;
      stillOurs(known: Map<number, number>): Promise<number[]>;
    };
    setStreamRunner(null);
    const clock = fakeClock();
    const out = path.join(dir, 'work', 'hang.jpg');
    await mkdir(path.dirname(out), { recursive: true });
    const file: MediaFile = { path: heics.plain, relpath: 'DCIM/hang.heic', size: 1, mtime: 0, kind: 'photo', fileRowId: 1 };
    const attempt = createWasmDecoder({ childPath: hang, timer: clock.timer }).toJpeg(file, out, ctx, notes()).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    const ready = `${out}.part.ready`;
    await vi.waitFor(async () => stat(ready), { timeout: 20_000, interval: 50 });
    const known = processes.knownAliveWhenWritten([Number(await readFile(ready, 'utf8'))], ready);
    expect(await processes.stillOurs(known)).toHaveLength(1);
    clock.fire();
    expect((await attempt)?.message).toBe('the built-in HEIC decoder timed out after 180 s');
    await vi.waitFor(async () => expect(await processes.stillOurs(known)).toEqual([]), { timeout: 20_000, interval: 100 });
    expect(await gone(out)).toBe(true);
    expect(await gone(`${out}.part`)).toBe(true);
  }, 60_000);
});
