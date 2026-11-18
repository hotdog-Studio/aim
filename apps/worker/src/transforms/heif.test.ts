import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MediaFile, Transformer } from '@aim/core/plugins';
import { TINY_JPEG } from '../../../../test/helpers/media.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { setStreamRunner, SysError } from '../sys.ts';
import type { StreamOptions, StreamResult } from '../sys.ts';
import { createHeifTransformer, exiftoolCopyArgs, HeifConfigSchema, heifTransformer, isHdrTransfer, isHeif } from './heif.ts';
import type { HeifDecoder } from './heif-decode.ts';
import { RESULT_PREFIX } from './heif-wasm.ts';
import { derivedPath } from './paths.ts';

describe('the arguments', () => {
  it('builds exiftool\'s copy: everything but the pixel size, and the ICC profile, from the source, then Orientation 1 (ledger 227)', () => {
    expect(exiftoolCopyArgs('/card/IMG_1.HEIC')).toEqual([
      '-TagsFromFile',
      '/card/IMG_1.HEIC',
      '-all:all',
      '-x', 'ExifImageWidth',
      '-x', 'ExifImageHeight',
      '-x', 'PixelXDimension',
      '-x', 'PixelYDimension',
      '-icc_profile',
      '-Orientation#=1',
      '-overwrite_original',
    ]);
  });

  it('sets Orientation after the copy, or the copy would bring the source\'s turn back', () => {
    const args = exiftoolCopyArgs('/in.heic');
    expect(args.indexOf('-Orientation#=1')).toBeGreaterThan(args.indexOf('-all:all'));
  });

  it('knows the HEIF extensions in any case and HDR\'s two transfer characteristics', () => {
    expect(['a/IMG.HEIC', 'a/b.heif', 'a/c.Hif', 'x/y.heic'].map(isHeif)).toEqual([true, true, true, true]);
    expect(['a/IMG.JPG', 'a/IMG.heics', 'a/heic', 'a/clip.mp4', 'a/x.avif'].map(isHeif)).toEqual([false, false, false, false, false]);
    expect([13, 1, 14, 16, 18, undefined].map(isHdrTransfer)).toEqual([false, false, false, true, true, false]);
  });
});

describe('the settings', () => {
  it('defaults to quality 90 and accepts 1 through 100', () => {
    expect(HeifConfigSchema.parse({})).toEqual({ quality: 90 });
    expect(HeifConfigSchema.safeParse({ quality: 1 }).success).toBe(true);
    expect(HeifConfigSchema.safeParse({ quality: 100 }).success).toBe(true);
  });

  it('refuses a quality outside 1 to 100 or one that is not a whole number', () => {
    for (const quality of [0, 101, -5, 90.5, '90']) expect(HeifConfigSchema.safeParse({ quality }).success).toBe(false);
  });

  it('is the built-in "heif" type, named for the settings page', () => {
    expect(heifTransformer).toMatchObject({ typeId: 'heif', displayName: 'HEIC/HEIF to JPEG', pluginKind: 'transformer' });
    expect(heifTransformer.validate).toBeUndefined();
  });
});

// --- The transformer, with a fake decoder child ----------------------------------------------------------------

interface Call {
  cmd: string;
  args: string[];
  opts: StreamOptions;
}

let dir: string;
let ctx: TestExportContext;
let calls: Call[];
/** exiftool's writes and reads, and what the fake decoder child answers. */
let writes: Array<{ file: string; args: string[] }>;
let answers: {
  child: (call: Call) => Promise<StreamResult>;
  transfer: number | undefined;
  write: (file: string) => Promise<void>;
};

const ok: StreamResult = { code: 0, stderrTail: [] };

/** A fake of the built-in decoder's child: writes the .part the way the real one does (its fourth argument) and says what it made. */
const childMaking =
  (images = 1, primary = 1) =>
  async (call: Call): Promise<StreamResult> => {
    await writeFile(call.args[3]!, TINY_JPEG);
    call.opts.onStdoutLine?.(`${RESULT_PREFIX}${JSON.stringify({ width: 4, height: 3, images, primary })}`);
    return ok;
  };

function install(): void {
  setStreamRunner(async (cmd, args, opts = {}) => {
    const call = { cmd, args, opts };
    calls.push(call);
    return answers.child(call);
  });
}

/** The runs of the decoder: AIM's own Node on the child, the only program the transform starts. */
const decodes = (): Call[] => calls.filter((c) => c.cmd === process.execPath);

async function photo(relpath: string, content = 'heic-bytes'): Promise<MediaFile> {
  const file = path.join(dir, 'card', ...relpath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return { path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: 1 };
}

async function run(transformer: Transformer, file: MediaFile): Promise<Array<Partial<MediaFile>>> {
  const out: Array<Partial<MediaFile>> = [];
  for await (const made of transformer.transform([structuredClone(file)], ctx)) out.push(made);
  return out;
}

const type = (extra: Parameters<typeof createHeifTransformer>[0] = {}): ReturnType<typeof createHeifTransformer> =>
  createHeifTransformer({
    exiftoolWrite: async (file, args) => {
      writes.push({ file, args });
      await answers.write(file);
    },
    transferOf: async () => answers.transfer,
    ...extra,
  });

const make = (given: Record<string, unknown> = {}, instance = 'heif-1'): Transformer => {
  const heif = type();
  return heif.create(instance, heif.config.parse(given));
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-heif-'));
  ctx = makeTestContext();
  calls = [];
  writes = [];
  answers = { child: childMaking(), transfer: undefined, write: async () => undefined };
  install();
});

afterEach(async () => {
  setStreamRunner(null);
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

describe('heif transformer', () => {
  it('yields the original, then a JPEG named after the photo, in the work dir, with the jpeg variant', async () => {
    const file = await photo('DCIM/100APPLE/IMG_0001.HEIC');
    const [original, jpeg] = await run(make(), file);
    expect(original!.path).toBe(file.path);
    expect(jpeg).toMatchObject({ relpath: file.relpath, variant: 'jpeg' });
    expect(jpeg!.path).toBe(derivedPath(ctx, 'heif', 'heif-1', { relpath: 'DCIM/100APPLE/IMG_0001.HEIC' }, '.jpg'));
    expect((await stat(jpeg!.path!)).size).toBe(jpeg!.size);
    expect(await readFile(jpeg!.path!)).toEqual(TINY_JPEG);
  });

  it('puts the JPEG of a derived photo under its variant, apart from the original\'s (R564)', async () => {
    const file = await photo('DCIM/100APPLE/IMG_0001.HEIC');
    const [, fromDerived] = await run(make(), { ...file, variant: 'stamped' });
    expect(fromDerived!.path).toBe(derivedPath(ctx, 'heif', 'heif-1', { relpath: 'DCIM/100APPLE/IMG_0001.HEIC', variant: 'stamped' }, '.jpg'));
  });

  it('decodes with the built-in decoder at the configured quality, then copies the metadata with exiftool', async () => {
    const file = await photo('DCIM/100/IMG_1.heic');
    const [, jpeg] = await run(make({ quality: 75 }), file);
    expect(calls.map((c) => c.cmd)).toEqual([process.execPath]);
    expect(decodes()[0]!.args.slice(-5, -2)).toEqual([file.path, `${jpeg!.path}.part`, '75']);
    expect(writes).toEqual([{ file: jpeg!.path, args: exiftoolCopyArgs(file.path) }]);
  });

  it('uses quality 90 by default', async () => {
    const file = await photo('IMG_1.heic');
    await run(make(), file);
    expect(decodes()[0]!.args.slice(-3, -2)).toEqual(['90']);
  });

  it('converts .heif and .hif too, whatever the case', async () => {
    const transformer = make();
    const made = await Promise.all(['A/ONE.HEIF', 'A/TWO.hif', 'A/THREE.HIF'].map(async (rel) => (await run(transformer, await photo(rel)))[1]));
    expect(made.map((m) => path.basename(m!.path!))).toEqual(['ONE.jpg', 'TWO.jpg', 'THREE.jpg']);
  });

  it('leaves everything else alone: only the original comes back and nothing runs', async () => {
    for (const rel of ['DCIM/IMG_1.JPG', 'DCIM/C0001.MP4', 'DCIM/IMG_2.DNG', 'DCIM/IMG_3.AVIF']) {
      const out = await run(make(), await photo(rel));
      expect(out).toHaveLength(1);
    }
    expect(calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('keeps two photos with one name apart, two instances apart and two sources with one stem apart', async () => {
    const a = await photo('DCIM/100/IMG_1.HEIC');
    const b = await photo('DCIM/101/IMG_1.HEIC');
    const c = await photo('DCIM/100/IMG_1.HIF');
    const paths = [
      (await run(make(), a))[1]!.path,
      (await run(make(), b))[1]!.path,
      (await run(make({}, 'heif-2'), a))[1]!.path,
      (await run(make(), c))[1]!.path,
    ];
    expect(new Set(paths).size).toBe(4);
    expect(paths.every((p) => path.basename(p!) === 'IMG_1.jpg')).toBe(true);
  });

  it('overwrites its output on a second run instead of suffixing it', async () => {
    const file = await photo('DCIM/100/IMG_1.HEIC');
    const transformer = make();
    const first = (await run(transformer, file))[1]!.path;
    const second = (await run(transformer, file))[1]!.path;
    expect(second).toBe(first);
  });

  it('counts the photo\'s bytes once in the progress', async () => {
    const file = await photo('DCIM/100/IMG_1.HEIC', 'x'.repeat(40));
    await run(make(), file);
    expect(ctx.progressCalls).toEqual([[file.size, file.relpath]]);
  });

  it('leaves no .part and no scratch file behind', async () => {
    const [, jpeg] = await run(make(), await photo('DCIM/100/IMG_1.HEIC'));
    await expect(stat(`${jpeg!.path}.part`)).rejects.toThrow();
    await expect(stat(`${jpeg!.path}.work`)).rejects.toThrow();
  });
});

describe('heif transformer: failures', () => {
  const jpegPath = (): string => derivedPath(ctx, 'heif', 'heif-1', { relpath: 'DCIM/100/IMG_1.HEIC' }, '.jpg');

  it("keeps the original flowing and gives the decoder's own words when it fails, and leaves no partial output", async () => {
    answers.child = async (call) => {
      await writeFile(call.args[3]!, 'half');
      throw new SysError(process.execPath, call.args, 1, 'the file is not a HEIC/HEIF file libheif can read');
    };
    const file = await photo('DCIM/100/IMG_1.HEIC');
    const seen: Array<Partial<MediaFile>> = [];
    const attempt = async (): Promise<void> => {
      for await (const yielded of make().transform([structuredClone(file)], ctx)) seen.push(yielded);
    };
    await expect(attempt()).rejects.toThrow('the file is not a HEIC/HEIF file libheif can read');
    expect(seen.map((m) => m.path)).toEqual([file.path]);
    expect(writes).toEqual([]);
    await expect(stat(jpegPath())).rejects.toThrow();
    await expect(stat(`${jpegPath()}.part`)).rejects.toThrow();
  });

  it('says the decoder could not start when the system cannot start it, and makes nothing', async () => {
    answers.child = () => Promise.reject(new Error('spawn ENOMEM'));
    await expect(run(make(), await photo('DCIM/100/IMG_1.HEIC'))).rejects.toThrow('the built-in HEIC decoder could not start: spawn ENOMEM');
    expect(writes).toEqual([]);
    await expect(stat(jpegPath())).rejects.toThrow();
  });

  it('fails the photo, and removes the JPEG, when exiftool cannot copy the metadata', async () => {
    answers.write = () => Promise.reject(new Error('Error: Not a valid JPG'));
    const file = await photo('DCIM/100/IMG_1.HEIC');
    await expect(run(make(), file)).rejects.toThrow('Not a valid JPG');
    await expect(stat(jpegPath())).rejects.toThrow();
  });

  it('fails the photo when the decoder exits 0 but wrote no file', async () => {
    answers.child = async (call) => {
      call.opts.onStdoutLine?.(`${RESULT_PREFIX}${JSON.stringify({ width: 4, height: 3, images: 1, primary: 1 })}`);
      return ok;
    };
    await expect(run(make(), await photo('DCIM/100/IMG_1.HEIC'))).rejects.toThrow('the built-in HEIC decoder said it was done but wrote no file');
    expect(writes).toEqual([]);
  });

  it('stops the decoder on a cancel and removes what it wrote', async () => {
    let written = '';
    answers.child = async (call) => {
      written = call.args[3]!;
      await writeFile(written, 'half');
      ctx.cancel();
      throw new SysError(process.execPath, call.args, null, '', 'aborted');
    };
    const file = await photo('DCIM/100/IMG_1.HEIC');
    await expect(run(make(), file)).rejects.toThrow('the built-in HEIC decoder cancelled');
    expect(written).not.toBe('');
    await expect(stat(written)).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  it('starts nothing for a job already cancelled', async () => {
    const file = await photo('DCIM/100/IMG_1.HEIC');
    ctx.cancel();
    const out = await run(make(), file);
    expect(out).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it('gives the decoder a signal that the job\'s cancel ends', async () => {
    let seen: boolean[] = [];
    answers.child = async (call) => {
      seen = [call.opts.signal?.aborted ?? true];
      ctx.cancel();
      seen.push(call.opts.signal?.aborted ?? false);
      return childMaking()(call);
    };
    await run(make(), await photo('DCIM/100/IMG_1.HEIC'));
    expect(seen).toEqual([false, true]);
  });
});

describe('heif transformer: 10-bit HDR', () => {
  it.each([16, 18])('passes a file with transfer characteristic %i through, with one log line per job', async (transfer) => {
    answers.transfer = transfer;
    const transformer = make();
    const out = [...(await run(transformer, await photo('DCIM/100/ONE.HIF'))), ...(await run(transformer, await photo('DCIM/100/TWO.HIF')))];
    expect(out).toHaveLength(2);
    expect(calls).toEqual([]);
    expect(writes).toEqual([]);
    expect(ctx.logs.filter((l) => l.includes('HDR HEIF'))).toEqual([expect.stringContaining('info: 10-bit HDR HEIF (PQ or HLG) passes through unconverted')]);
    expect(ctx.logs[0]).toContain('DCIM/100/ONE.HIF');
  });

  it('counts a passed-through file in the progress', async () => {
    answers.transfer = 16;
    const file = await photo('DCIM/100/ONE.HIF');
    await run(make(), file);
    expect(ctx.progressCalls).toEqual([[file.size, file.relpath]]);
  });

  it.each([13, 1, 6])('converts a file whose transfer characteristic is %i (SDR) normally', async (transfer) => {
    answers.transfer = transfer;
    const out = await run(make(), await photo('DCIM/100/ONE.HIF'));
    expect(out).toHaveLength(2);
    expect(decodes()).toHaveLength(1);
    expect(ctx.logs).toEqual([]);
  });
});

describe('heif transformer: a file with several images', () => {
  it('says once per job, not once per file, that it took the primary image (ledger 228)', async () => {
    answers.child = childMaking(2, 2);
    const transformer = make();
    await run(transformer, await photo('DCIM/100/IMG_1.HEIC'));
    await run(transformer, await photo('DCIM/100/IMG_2.HEIC'));
    expect(ctx.logs).toEqual([expect.stringContaining('holds 2 images; converting the primary one (2)')]);
    expect(decodes()).toHaveLength(2);
  });

  it('says nothing for a file with one image', async () => {
    await run(make(), await photo('DCIM/100/IMG_1.HEIC'));
    expect(ctx.logs).toEqual([]);
  });
});

describe('heif transformer: one decoder on every platform (D114)', () => {
  /** Runs `body` with `process.platform` reading as `platform`: the transform must not ask. */
  const onPlatform = async (platform: NodeJS.Platform, body: () => Promise<void>): Promise<void> => {
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    try {
      await body();
    } finally {
      Object.defineProperty(process, 'platform', real);
    }
  };

  it.each<NodeJS.Platform>(['linux', 'win32', 'darwin'])("%s: AIM's own Node on the child, no libheif program started", async (platform) => {
    const file = await photo('DCIM/100/IMG_1.HEIC');
    await onPlatform(platform, async () => {
      const [original, jpeg] = await run(make({ quality: 80 }), file);
      expect(original!.path).toBe(file.path);
      expect(jpeg).toMatchObject({ relpath: file.relpath, variant: 'jpeg' });
      expect(await readFile(jpeg!.path!)).toEqual(TINY_JPEG);
      expect(writes).toEqual([{ file: jpeg!.path, args: exiftoolCopyArgs(file.path) }]);
    });
    expect(calls.map((c) => c.cmd)).toEqual([process.execPath]);
    expect(calls[0]!.args.slice(-5, -2)).toEqual([file.path, `${derivedPath(ctx, 'heif', 'heif-1', file, '.jpg')}.part`, '80']);
  });

  it.each<NodeJS.Platform>(['linux', 'win32', 'darwin'])('%s: still passes PQ and HLG files through, before any decoder starts', async (platform) => {
    answers.transfer = 16;
    const file = await photo('DCIM/100/ONE.HIF');
    await onPlatform(platform, async () => {
      expect(await run(make(), file)).toHaveLength(1);
    });
    expect(calls).toEqual([]);
  });

  it("takes a decoder given to it over the built-in one", async () => {
    const seen: string[] = [];
    const decoder: HeifDecoder = {
      toJpeg: async (file, out, _ctx, notes) => {
        seen.push(`${path.basename(file.path)} q${notes.quality}`);
        await writeFile(out, TINY_JPEG);
      },
    };
    const heif = type({ decoder });
    const [, jpeg] = await run(heif.create('heif-1', heif.config.parse({ quality: 80 })), await photo('DCIM/100/IMG_1.HEIC'));
    expect(seen).toEqual(['IMG_1.HEIC q80']);
    expect(calls).toEqual([]);
    expect(jpeg).toMatchObject({ variant: 'jpeg' });
  });
});
