import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaFile, Transformer } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { endExiftool, getExiftool } from '../dates.ts';
import { PREVIEW_TAGS } from '../previews.ts';
import { setStreamRunner, SysError } from '../sys.ts';
import type { StreamOptions, StreamResult } from '../sys.ts';
import { dnglabArgs, DngConfigSchema, dngTransformer, isDngInput, unsupportedMessage } from './dng.ts';
import { ToolError } from './tools.ts';
import { derivedPath } from './paths.ts';

/** What dnglab 0.8.0 prints on stderr for a camera it has no decoder for (exit 7), colours and all. */
const NO_DECODER_STDERR = [
  '[\u001B[31mERROR \u001B[0m][dnglab_lib::jobs::raw2dng] Unsupported file: "DSC_0001.NEF"',
  "Error: No decoder found, model 'Z 9', make: 'NIKON CORPORATION', mode: ''",
  'Please see https://github.com/dnglab/dnglab/blob/main/CONTRIBUTE_SAMPLES.md how to contribute samples to get this camera supported. (bin/dnglab/dnglab-lib/src/jobs/raw2dng.rs:121)',
  'Converted 0/1 files, 1 failed:',
  '   /card/DSC_0001.NEF',
  'Total time: 0.05s',
  "Error: Unsupported file: Error: No decoder found, model 'Z 9', make: 'NIKON CORPORATION', mode: ''",
].join('\n');

describe('the arguments', () => {
  it('builds dnglab\'s command for the defaults: lossless, no embedded RAW, a preview', () => {
    expect(dnglabArgs('/card/A.ARW', '/work/A.dng', DngConfigSchema.parse({}))).toEqual([
      'convert',
      '--compression',
      'lossless',
      '--embed-raw',
      'false',
      '--dng-preview',
      'true',
      '/card/A.ARW',
      '/work/A.dng',
    ]);
  });

  it('says "uncompressed" for dnglab when the setting is "none"', () => {
    const args = dnglabArgs('/in.arw', '/out.dng', DngConfigSchema.parse({ compression: 'none' }));
    expect(args.slice(0, 3)).toEqual(['convert', '--compression', 'uncompressed']);
  });

  it('passes embed_original and preview as the words dnglab takes', () => {
    const args = dnglabArgs('/in.arw', '/out.dng', DngConfigSchema.parse({ embed_original: true, preview: false }));
    expect(args.slice(3, 7)).toEqual(['--embed-raw', 'true', '--dng-preview', 'false']);
  });

  it('ends with the source and the output, so a path is never taken for an option', () => {
    expect(dnglabArgs('/-odd/in.arw', '/-odd/out.dng', DngConfigSchema.parse({})).slice(-2)).toEqual(['/-odd/in.arw', '/-odd/out.dng']);
  });

  it('knows the camera RAW extensions in any case, and passes a DNG and everything else by', () => {
    expect(['a/A.ARW', 'a/b.cr3', 'a/c.Nef', 'x/y.RAF', 'a/z.gpr', 'a/p.IIQ'].map(isDngInput)).toEqual([true, true, true, true, true, true]);
    expect(['a/A.DNG', 'a/b.dng', 'a/c.jpg', 'a/d.heic', 'a/e.mp4', 'a/arw', 'a/f.arw.xmp'].map(isDngInput)).toEqual([false, false, false, false, false, false, false]);
  });

  it('finds dnglab\'s refusal only when it exited 7 and said "No decoder found"', () => {
    const failed = (code: number | null, stderr: string): Error =>
      new ToolError(`dnglab exited with code ${code}: ${stderr}`, { tool: 'dnglab', kind: code === null ? 'failed' : 'exit', code, stderr }, new SysError('dnglab', [], code, stderr));
    expect(unsupportedMessage(failed(7, NO_DECODER_STDERR))).toBe("No decoder found, model 'Z 9', make: 'NIKON CORPORATION', mode: ''");
    // dnglab's "Unsupported file:" wrapper fronts any conversion error, a damaged file of a known camera included.
    expect(unsupportedMessage(failed(7, 'Error: Unsupported file: Error: I/O error: unexpected end of file'))).toBeUndefined();
    expect(unsupportedMessage(failed(5, 'Error: Not found: /card/A.ARW'))).toBeUndefined();
    // The words without the exit code, a missing binary and a non-error are not refusals either.
    expect(unsupportedMessage(failed(1, NO_DECODER_STDERR))).toBeUndefined();
    expect(unsupportedMessage(failed(null, NO_DECODER_STDERR))).toBeUndefined();
    expect(unsupportedMessage(new Error('dnglab not found'))).toBeUndefined();
    expect(unsupportedMessage(new Error(`dnglab exited with code 7: ${NO_DECODER_STDERR}`))).toBeUndefined();
    expect(unsupportedMessage('No decoder found')).toBeUndefined();
  });

  it('reads the exit code and the stderr from the tool error\'s fields, not from its sentence or its cause (ledger 313)', () => {
    const fields = (code: number | null, stderr: string) => ({ tool: 'dnglab', kind: code === null ? ('failed' as const) : ('exit' as const), code, stderr });
    // A message that says nothing and no cause at all: the fields alone decide.
    expect(unsupportedMessage(new ToolError('dnglab exited with code 7', fields(7, NO_DECODER_STDERR), undefined))).toBe("No decoder found, model 'Z 9', make: 'NIKON CORPORATION', mode: ''");
    // A sentence and a cause that say it, fields that do not: not a refusal.
    const said = new ToolError(`dnglab exited with code 7: ${NO_DECODER_STDERR}`, fields(7, 'Error: I/O error'), new SysError('dnglab', [], 7, NO_DECODER_STDERR));
    expect(unsupportedMessage(said)).toBeUndefined();
  });
});

describe('the settings', () => {
  it('defaults to lossless, no embedded original and a preview', () => {
    expect(DngConfigSchema.parse({})).toEqual({ compression: 'lossless', embed_original: false, preview: true });
  });

  it('accepts none and refuses any other compression', () => {
    expect(DngConfigSchema.safeParse({ compression: 'none' }).success).toBe(true);
    for (const compression of ['uncompressed', 'LOSSLESS', 'lossy', 1, true]) expect(DngConfigSchema.safeParse({ compression }).success).toBe(false);
  });

  it('is the built-in "dng" type, named for the settings page', () => {
    expect(dngTransformer).toMatchObject({ typeId: 'dng', displayName: 'DNG conversion', pluginKind: 'transformer' });
    expect(dngTransformer.validate).toBeUndefined();
  });
});

// --- The transformer, with a fake dnglab ---------------------------------------------------------------------

interface Call {
  cmd: string;
  args: string[];
  opts: StreamOptions;
}

let dir: string;
let ctx: TestExportContext;
let calls: Call[];
let convert: (call: Call) => Promise<StreamResult>;

const ok: StreamResult = { code: 0, stderrTail: [] };

/** The default: dnglab writes a DNG where it is told to. */
async function writeDng(call: Call): Promise<StreamResult> {
  await writeFile(call.args.at(-1)!, 'II*\0 dng bytes');
  return ok;
}

async function photo(relpath: string, content: string | Uint8Array = 'raw-bytes'): Promise<MediaFile> {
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

const make = (given: Record<string, unknown> = {}, instance = 'dng-1'): Transformer => dngTransformer.create(instance, dngTransformer.config.parse(given));

const refuse = (call: Call): Promise<StreamResult> => Promise.reject(new SysError('dnglab', call.args, 7, NO_DECODER_STDERR));

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-dng-'));
  ctx = makeTestContext();
  calls = [];
  convert = writeDng;
  setStreamRunner(async (cmd, args, opts = {}) => {
    const call = { cmd, args, opts };
    calls.push(call);
    return convert(call);
  });
});

afterAll(async () => {
  await endExiftool();
});

afterEach(async () => {
  setStreamRunner(null);
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

describe('dng transformer', () => {
  it('yields the original, then a DNG named after the RAW, in the work dir, with the dng variant', async () => {
    const file = await photo('DCIM/100MSDCF/DSC00001.ARW');
    const [original, dng] = await run(make(), file);
    expect(original!.path).toBe(file.path);
    expect(dng).toMatchObject({ relpath: file.relpath, variant: 'dng' });
    expect(dng!.path).toBe(derivedPath(ctx, 'dng', 'dng-1', { relpath: 'DCIM/100MSDCF/DSC00001.ARW' }, '.dng'));
    expect((await stat(dng!.path!)).size).toBe(dng!.size);
  }, 15_000); // a real exiftool under the lane's load (1.0 s measured)

  it('runs dnglab convert with the instance\'s options, the source and the output last', async () => {
    const file = await photo('DCIM/100/IMG_1.CR3');
    const [, dng] = await run(make({ compression: 'none', embed_original: true, preview: false }), file);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe('dnglab');
    expect(calls[0]!.args).toEqual(dnglabArgs(file.path, dng!.path!, DngConfigSchema.parse({ compression: 'none', embed_original: true, preview: false })));
  });

  it('uses lossless compression, no embedded RAW and a preview by default', async () => {
    await run(make(), await photo('IMG_1.NEF'));
    expect(calls[0]!.args.slice(1, 7)).toEqual(['--compression', 'lossless', '--embed-raw', 'false', '--dng-preview', 'true']);
  });

  it('converts every camera format, whatever the case', async () => {
    const transformer = make();
    const made = await Promise.all(['A/ONE.ARW', 'A/two.cr2', 'A/THREE.Raf', 'A/four.RW2'].map(async (rel) => (await run(transformer, await photo(rel)))[1]));
    expect(made.map((m) => path.basename(m!.path!))).toEqual(['ONE.dng', 'two.dng', 'THREE.dng', 'four.dng']);
  });

  it('leaves a DNG and everything else alone: only the original comes back and no tool runs', async () => {
    for (const rel of ['DCIM/IMG_1.JPG', 'DCIM/C0001.MP4', 'DCIM/IMG_2.DNG', 'DCIM/IMG_3.dng', 'DCIM/IMG_4.HEIC']) {
      expect(await run(make(), await photo(rel))).toHaveLength(1);
    }
    expect(calls).toEqual([]);
    expect(ctx.logs).toEqual([]);
  });

  it('keeps two RAWs with one name apart, two instances apart and two sources with one stem apart', async () => {
    const a = await photo('DCIM/100/IMG_1.CR3');
    const b = await photo('DCIM/101/IMG_1.CR3');
    const c = await photo('DCIM/100/IMG_1.NEF');
    const paths = [
      (await run(make(), a))[1]!.path,
      (await run(make(), b))[1]!.path,
      (await run(make({}, 'dng-2'), a))[1]!.path,
      (await run(make(), c))[1]!.path,
    ];
    expect(new Set(paths).size).toBe(4);
    expect(paths.every((p) => path.basename(p!) === 'IMG_1.dng')).toBe(true);
  });

  it('keeps a derived copy of a RAW apart from the original: one relpath, two inputs, two outputs', async () => {
    const original = await photo('DCIM/100/IMG_1.ARW', 'original bytes');
    const stamped = { ...(await photo('DCIM/100/stamped-IMG_1.ARW', 'stamped bytes')), relpath: original.relpath, variant: 'stamped' };
    const out: Array<Partial<MediaFile>> = [];
    for await (const made of make().transform([structuredClone(original), structuredClone(stamped)], ctx)) out.push(made);
    const dngs = out.filter((m) => m.variant === 'dng');
    expect(dngs).toHaveLength(2);
    expect(dngs.map((m) => m.path)).toEqual([
      derivedPath(ctx, 'dng', 'dng-1', { relpath: original.relpath }, '.dng'),
      derivedPath(ctx, 'dng', 'dng-1', { relpath: original.relpath, variant: 'stamped' }, '.dng'),
    ]);
    expect(new Set(dngs.map((m) => m.path)).size).toBe(2);
    expect(await Promise.all(dngs.map((m) => stat(m.path!).then((st) => st.isFile())))).toEqual([true, true]);
  });

  it('overwrites its output on a second run instead of suffixing it', async () => {
    const file = await photo('DCIM/100/IMG_1.ARW');
    const transformer = make();
    const first = (await run(transformer, file))[1]!.path;
    const second = (await run(transformer, file))[1]!.path;
    expect(second).toBe(first);
  });

  it('clears an old output before dnglab runs, so a stale file is never taken for the new one', async () => {
    const file = await photo('DCIM/100/IMG_1.ARW');
    const target = derivedPath(ctx, 'dng', 'dng-1', { relpath: 'DCIM/100/IMG_1.ARW' }, '.dng');
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'old');
    convert = (call) => {
      expect(call.args.at(-1)).toBe(target);
      return stat(target).then(
        () => Promise.reject(new Error('the old DNG was still there')),
        () => writeDng(call),
      );
    };
    const [, dng] = await run(make(), file);
    expect(dng!.path).toBe(target);
  });

  it('counts the RAW\'s bytes once in the progress', async () => {
    const file = await photo('DCIM/100/IMG_1.ARW', 'x'.repeat(40));
    await run(make(), file);
    expect(ctx.progressCalls).toEqual([[file.size, file.relpath]]);
  });

  it('passes the cancel signal to the tool', async () => {
    await run(make(), await photo('DCIM/100/IMG_1.ARW'));
    expect(calls[0]!.opts.signal).toBe(ctx.signal);
  });
});

describe('dng transformer: a camera dnglab does not support', () => {
  it('passes the original through with dnglab\'s message in the log, not as a failure', async () => {
    convert = refuse;
    const file = await photo('DCIM/100NIKON/DSC_0001.NEF');
    const out = await run(make(), file);
    expect(out).toHaveLength(1);
    expect(out[0]!.path).toBe(file.path);
    expect(ctx.logs).toEqual([
      "info: dnglab cannot convert DCIM/100NIKON/DSC_0001.NEF, the original goes on unconverted: No decoder found, model 'Z 9', make: 'NIKON CORPORATION', mode: ''",
    ]);
  });

  it('says it once per job and instance, and still counts every file in the progress', async () => {
    convert = refuse;
    const transformer = make();
    const one = await photo('DCIM/100NIKON/DSC_0001.NEF');
    const two = await photo('DCIM/100NIKON/DSC_0002.NEF');
    await run(transformer, one);
    await run(transformer, two);
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.progressCalls).toEqual([
      [one.size, one.relpath],
      [two.size, two.relpath],
    ]);
  });

  it('says each refused camera once, keyed by dnglab\'s model message (ledger 309)', async () => {
    const other = NO_DECODER_STDERR.replaceAll("model 'Z 9', make: 'NIKON CORPORATION'", "model 'GFX100', make: 'FUJIFILM'");
    convert = (call) => Promise.reject(new SysError('dnglab', call.args, 7, path.basename(call.args.at(-2)!).startsWith('FUJI') ? other : NO_DECODER_STDERR));
    const transformer = make();
    for (const relpath of ['DCIM/100NIKON/DSC_0001.NEF', 'DCIM/100NIKON/DSC_0002.NEF', 'DCIM/100FUJI/FUJI0001.RAF', 'DCIM/100FUJI/FUJI0002.RAF']) {
      await run(transformer, await photo(relpath));
    }
    expect(ctx.logs).toHaveLength(2);
    expect(ctx.logs[0]).toContain("model 'Z 9'");
    expect(ctx.logs[1]).toContain("model 'GFX100'");
  });

  it('leaves no output behind, even one dnglab started', async () => {
    convert = async (call) => {
      await writeFile(call.args.at(-1)!, 'half');
      return refuse(call);
    };
    const file = await photo('DCIM/100NIKON/DSC_0001.NEF');
    await run(make(), file);
    await expect(stat(derivedPath(ctx, 'dng', 'dng-1', { relpath: 'DCIM/100NIKON/DSC_0001.NEF' }, '.dng'))).rejects.toThrow();
  });

  it('goes on converting the next file of a camera it does know', async () => {
    convert = (call) => (call.args.at(-2)!.endsWith('.NEF') ? refuse(call) : writeDng(call));
    const transformer = make();
    expect(await run(transformer, await photo('A/ONE.NEF'))).toHaveLength(1);
    expect(await run(transformer, await photo('A/TWO.ARW'))).toHaveLength(2);
  });
});

describe('dng transformer: failures', () => {
  it('says "dnglab not found" when the binary is missing, and makes nothing', async () => {
    convert = () => Promise.reject(new Error('dnglab not found'));
    const file = await photo('DCIM/100/IMG_1.ARW');
    await expect(run(make(), file)).rejects.toThrow('dnglab not found');
    await expect(stat(derivedPath(ctx, 'dng', 'dng-1', { relpath: 'DCIM/100/IMG_1.ARW' }, '.dng'))).rejects.toThrow();
    expect(ctx.logs).toEqual([]);
  });

  it('fails the file for any other dnglab failure, naming the tool, and removes what it wrote', async () => {
    convert = async (call) => {
      await writeFile(call.args.at(-1)!, 'half');
      throw new SysError('dnglab', call.args, 1, 'Error: I/O error: unexpected end of file');
    };
    const file = await photo('DCIM/100/IMG_1.ARW');
    await expect(run(make(), file)).rejects.toThrow('dnglab exited with code 1: Error: I/O error: unexpected end of file');
    await expect(stat(derivedPath(ctx, 'dng', 'dng-1', { relpath: 'DCIM/100/IMG_1.ARW' }, '.dng'))).rejects.toThrow();
    expect(ctx.logs).toEqual([]);
  });

  it('fails a damaged file of a camera dnglab knows: exit 7 with the "Unsupported file" wrapper but no "No decoder found"', async () => {
    convert = (call) => Promise.reject(new SysError('dnglab', call.args, 7, 'Error: Unsupported file: Error: I/O error: unexpected end of file'));
    const file = await photo('DCIM/100/IMG_1.ARW');
    await expect(run(make(), file)).rejects.toThrow('dnglab exited with code 7: Error: Unsupported file: Error: I/O error: unexpected end of file');
    expect(ctx.logs).toEqual([]);
    await expect(stat(derivedPath(ctx, 'dng', 'dng-1', { relpath: 'DCIM/100/IMG_1.ARW' }, '.dng'))).rejects.toThrow();
  });

  it('fails a file dnglab could not read (exit 5) rather than passing it through as unsupported', async () => {
    convert = (call) => Promise.reject(new SysError('dnglab', call.args, 5, 'Error: Not found: /card/IMG_1.ARW'));
    await expect(run(make(), await photo('DCIM/100/IMG_1.ARW'))).rejects.toThrow('dnglab exited with code 5');
  });

  it('fails the file when dnglab exits 0 but wrote no DNG', async () => {
    convert = () => Promise.resolve(ok);
    await expect(run(make(), await photo('DCIM/100/IMG_1.ARW'))).rejects.toThrow('dnglab wrote no DNG');
  });

  it('stops dnglab on a cancel and removes what it wrote', async () => {
    let written = '';
    convert = async (call) => {
      written = call.args.at(-1)!;
      await writeFile(written, 'half');
      ctx.cancel();
      throw new SysError('dnglab', call.args, null, '', 'dnglab aborted');
    };
    const file = await photo('DCIM/100/IMG_1.ARW');
    await expect(run(make(), file)).rejects.toThrow('dnglab cancelled');
    expect(written).not.toBe('');
    await expect(stat(written)).rejects.toThrow();
  });

  it('is a cancel, not a pass-through, when a refusal arrives after the job was cancelled', async () => {
    convert = (call) => {
      ctx.cancel();
      return refuse(call);
    };
    await expect(run(make(), await photo('DCIM/100/IMG_1.NEF'))).rejects.toThrow('dnglab cancelled');
    expect(ctx.logs).toEqual([]);
  });

  it('starts nothing for a job already cancelled', async () => {
    const file = await photo('DCIM/100/IMG_1.ARW');
    ctx.cancel();
    expect(await run(make(), file)).toHaveLength(1);
    expect(calls).toEqual([]);
  });
});

// --- The camera's name, written by the real exiftool -----------------------------------------------------------

/** A one-pixel TIFF: the stand-in for a RAW (exiftool reads and writes it under an `.ARW` name) and for the DNG dnglab writes. */
const tiny = (): Promise<Buffer> => sharp({ create: { width: 1, height: 1, channels: 3, background: '#000' } }).tiff().toBuffer();

/** A RAW stand-in named `relpath` whose Make and Model are what the camera wrote (none when `tags` is empty). */
async function rawOf(relpath: string, tags: Record<string, string>): Promise<MediaFile> {
  const file = await photo(relpath, await tiny());
  if (Object.keys(tags).length > 0) await getExiftool().write(file.path, tags, { writeArgs: ['-overwrite_original'] });
  return { ...file, size: (await stat(file.path)).size };
}

/** dnglab as it behaves on a Sony: a real TIFF under the DNG name carrying dnglab's own make, model and UniqueCameraModel. */
async function dnglabOfSony(call: Call): Promise<StreamResult> {
  const out = call.args.at(-1)!;
  await writeFile(out, await tiny());
  await getExiftool().write(out, { Make: 'Sony', Model: 'ZV-E10', UniqueCameraModel: 'Sony ZV-E10' }, { writeArgs: ['-overwrite_original'] });
  return ok;
}

const cameraOf = async (file: string) => {
  const tags = (await getExiftool().read(file)) as unknown as Record<string, unknown>;
  return { Make: tags.Make, Model: tags.Model, UniqueCameraModel: tags.UniqueCameraModel };
};

describe('dng transformer: the original\'s metadata', () => {
  it('writes the original\'s Make and Model into the DNG, so SONY stays SONY, and leaves dnglab\'s UniqueCameraModel', async () => {
    convert = dnglabOfSony;
    const file = await rawOf('DCIM/100MSDCF/DSC00001.ARW', { Make: 'SONY', Model: 'ZV-E10' });
    const [, dng] = await run(make(), file);
    expect(await cameraOf(dng!.path!)).toEqual({ Make: 'SONY', Model: 'ZV-E10', UniqueCameraModel: 'Sony ZV-E10' });
    expect(await cameraOf(file.path)).toMatchObject({ Make: 'SONY', Model: 'ZV-E10' });
    expect(dng!.size).toBe((await stat(dng!.path!)).size);
    expect(ctx.logs).toEqual([]);
  }, 15_000); // a real exiftool under the lane's load (0.7 s measured)

  it('takes the original\'s metadata but not its embedded preview images: the DNG keeps its own preview setting (R685)', async () => {
    convert = dnglabOfSony;
    const jpeg = path.join(dir, 'embedded.jpg');
    await writeFile(jpeg, await sharp({ create: { width: 160, height: 120, channels: 3, background: '#ff0000' } }).jpeg().toBuffer());
    const file = await rawOf('DCIM/100/IMG_1.CR2', { Make: 'Canon', LensModel: 'RF24-70mm F2.8 L IS USM' });
    // A TIFF stand-in can carry a PreviewImage (under a .CR2/.dng name) but no ThumbnailImage, JpgFromRaw or OtherImage:
    // those three are pinned by the argument list in the next case.
    await getExiftool().write(file.path, {}, { writeArgs: [`-PreviewImage<=${jpeg}`, '-overwrite_original'] });
    const original = (await getExiftool().read(file.path)) as unknown as Record<string, unknown>;
    expect(original.PreviewImage).toBeDefined();
    const [, dng] = await run(make(), file);
    const tags = (await getExiftool().read(dng!.path!)) as unknown as Record<string, unknown>;
    expect(tags).toMatchObject({ Make: 'Canon', LensModel: 'RF24-70mm F2.8 L IS USM' });
    // The DNG stand-in's own image data reads as a small PreviewImage under the .dng name; the original's embedded JPEG is not it.
    const bytesOf = (tag: unknown): number | undefined => (tag as { bytes?: number } | undefined)?.bytes;
    expect(bytesOf(original.PreviewImage)).toBeGreaterThan(300);
    expect(bytesOf(tags.PreviewImage)).not.toBe(bytesOf(original.PreviewImage));
    expect(ctx.logs).toEqual([]);
  }, 15_000); // a real exiftool under the lane's load (0.5 s measured)

  it('asks exiftool for all the original\'s tags except its four embedded image tags', async () => {
    convert = dnglabOfSony;
    const file = await rawOf('DCIM/100/IMG_1.ARW', { Make: 'SONY' });
    const write = vi.spyOn(getExiftool(), 'write');
    try {
      const [, dng] = await run(make(), file);
      const copy = write.mock.calls.find((call) => call[0] === dng!.path && JSON.stringify(call[2]).includes('-TagsFromFile'));
      // The four embedded-image tags, spelt out here so a change to the shared list is a visible change to this copy.
      expect([...PREVIEW_TAGS].sort()).toEqual(['JpgFromRaw', 'OtherImage', 'PreviewImage', 'ThumbnailImage']);
      expect(copy?.[2]).toMatchObject({
        writeArgs: ['-TagsFromFile', file.path, '-all:all', '-x', 'JpgFromRaw', '-x', 'PreviewImage', '-x', 'OtherImage', '-x', 'ThumbnailImage', '-overwrite_original'],
      });
    } finally {
      write.mockRestore();
    }
  });

  it('carries every tag of the original, not only the camera\'s name: the lens, the exposure, the capture time, the artist', async () => {
    convert = dnglabOfSony;
    const given = { Make: 'SONY', Model: 'ZV-E10', LensModel: 'E 18-135mm F3.5-5.6 OSS', ExposureTime: '1/250', ISO: '800', DateTimeOriginal: '2026:11:09 14:30:00', Artist: 'Ada' };
    const file = await rawOf('DCIM/100MSDCF/DSC00002.ARW', given);
    const [, dng] = await run(make(), file);
    const tags = (await getExiftool().read(dng!.path!)) as unknown as Record<string, unknown>;
    expect(tags).toMatchObject({ Make: 'SONY', Model: 'ZV-E10', LensModel: 'E 18-135mm F3.5-5.6 OSS', ISO: 800, Artist: 'Ada', UniqueCameraModel: 'Sony ZV-E10' });
    expect(String(tags.ExposureTime)).toBe('1/250');
    expect(String(tags.DateTimeOriginal)).toContain('2026-11-09T14:30:00');
    expect(ctx.logs).toEqual([]);
  });

  it('copies the strings as they are: a make with a space and a model with punctuation', async () => {
    convert = dnglabOfSony;
    const file = await rawOf('DCIM/100/IMG_1.CR2', { Make: 'Canon Inc.', Model: 'Canon EOS R5 (mark II)' });
    const [, dng] = await run(make(), file);
    expect(await cameraOf(dng!.path!)).toMatchObject({ Make: 'Canon Inc.', Model: 'Canon EOS R5 (mark II)' });
  });

  it('writes nothing when the original has no Make and no Model: dnglab\'s stay', async () => {
    convert = dnglabOfSony;
    const [, dng] = await run(make(), await rawOf('DCIM/100/IMG_1.ARW', {}));
    expect(await cameraOf(dng!.path!)).toMatchObject({ Make: 'Sony', Model: 'ZV-E10' });
    expect(ctx.logs).toEqual([]);
  });

  it('leaves the DNG as dnglab wrote it, without a warning, when exiftool cannot read the original', async () => {
    convert = dnglabOfSony;
    const [, dng] = await run(make(), await photo('DCIM/100/IMG_1.ARW', 'not a RAW at all'));
    expect(await cameraOf(dng!.path!)).toEqual({ Make: 'Sony', Model: 'ZV-E10', UniqueCameraModel: 'Sony ZV-E10' });
    expect(ctx.logs).toEqual([]);
  });

  it('copies the one tag the original has, and only that one', async () => {
    convert = dnglabOfSony;
    const [, dng] = await run(make(), await rawOf('DCIM/100/IMG_1.ARW', { Make: 'SONY' }));
    expect(await cameraOf(dng!.path!)).toMatchObject({ Make: 'SONY', Model: 'ZV-E10' });
  });

  it('warns once, naming the file and the reason, and still offers the DNG when the write fails', async () => {
    // The default fake dnglab writes bytes that are not a TIFF, so exiftool cannot rewrite them.
    const file = await rawOf('DCIM/100/IMG_1.ARW', { Make: 'SONY', Model: 'ZV-E10' });
    const [original, dng] = await run(make(), file);
    expect(original!.path).toBe(file.path);
    expect(dng).toMatchObject({ variant: 'dng', relpath: file.relpath });
    expect((await stat(dng!.path!)).size).toBe(dng!.size);
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toMatch(/^warn: .*DCIM\/100\/IMG_1\.ARW.*keeps dnglab's tags.*Format error/);
  });

  it('warns once per file, not once per job', async () => {
    const transformer = make();
    await run(transformer, await rawOf('A/ONE.ARW', { Make: 'SONY' }));
    await run(transformer, await rawOf('A/TWO.ARW', { Make: 'SONY' }));
    expect(ctx.logs.filter((line) => line.startsWith('warn:'))).toHaveLength(2);
  });

  it('is a cancel when the job was cancelled after dnglab ran: nothing is offered and nothing is left', async () => {
    convert = async (call) => {
      await dnglabOfSony(call);
      ctx.cancel();
      return ok;
    };
    const file = await rawOf('DCIM/100/IMG_1.ARW', { Make: 'SONY', Model: 'ZV-E10' });
    await expect(run(make(), file)).rejects.toThrow('dng cancelled');
    await expect(stat(derivedPath(ctx, 'dng', 'dng-1', { relpath: 'DCIM/100/IMG_1.ARW' }, '.dng'))).rejects.toThrow();
    expect(ctx.logs).toEqual([]);
  });
});
