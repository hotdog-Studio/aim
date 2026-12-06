import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MediaFile, Transformer } from '@aim/core/plugins';
import { writeMpo } from '../../../../test/helpers/transform-media.ts';
import type { MadeMpo } from '../../../../test/helpers/transform-media.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { endExiftool, getExiftool, readDates } from '../dates.ts';
import { embeddedPreviews } from '../previews.ts';
import type { EmbeddedPreview, PreviewSource, PreviewTag } from '../previews.ts';
import {
  createPreviewJpegTransformer,
  eyeCopyArgs,
  isMpo,
  PreviewJpegConfigSchema,
  previewJpegTransformer,
  rawCopyArgs,
} from './preview-jpeg.ts';
import { isRaw } from './frames.ts';
import { derivedPath } from './paths.ts';

let dir: string;
let ctx: TestExportContext;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-preview-jpeg-'));
  ctx = makeTestContext();
});

afterEach(async () => {
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

afterAll(async () => {
  await endExiftool();
});

const solid = (width: number, height: number): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: '#2563eb' } }).jpeg().toBuffer();

/** 400x300, red in the top-left quadrant and blue elsewhere: every orientation looks different. */
async function quadrantJpeg(): Promise<Buffer> {
  const red = await sharp({ create: { width: 200, height: 150, channels: 3, background: '#ff0000' } }).png().toBuffer();
  return sharp({ create: { width: 400, height: 300, channels: 3, background: '#0000ff' } })
    .composite([{ input: red, left: 0, top: 0 }])
    .jpeg({ quality: 95 })
    .toBuffer();
}

/** Where the red quadrant of an image is, by looking at its four corners' colours. */
async function redCorner(image: Buffer): Promise<string> {
  const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number): boolean => {
    const i = (y * info.width + x) * info.channels;
    return data[i]! > 200 && data[i + 2]! < 80;
  };
  const [w, h] = [info.width - 3, info.height - 3];
  const corners = { 'top-left': at(2, 2), 'top-right': at(w, 2), 'bottom-left': at(2, h), 'bottom-right': at(w, h) };
  return Object.entries(corners).find(([, red]) => red)?.[0] ?? 'none';
}

// --- Fake previews ----------------------------------------------------------------------------------------

/** A source whose previews are the given JPEGs; the tags extracted are recorded. */
function fakeSource(images: Partial<Record<PreviewTag, Buffer>>): PreviewSource & { extracted: PreviewTag[] } {
  const extracted: PreviewTag[] = [];
  return {
    extracted,
    list: () =>
      Promise.resolve(
        Object.entries(images)
          .map(([tag, data]): EmbeddedPreview => ({ tag: tag as PreviewTag, bytes: data.length }))
          .sort((a, b) => b.bytes - a.bytes),
      ),
    async extract(tag, _src, dest) {
      extracted.push(tag);
      const data = images[tag];
      if (data === undefined) return false;
      await writeFile(dest, data);
      return true;
    },
  };
}

interface Fakes {
  orientation: number | undefined;
  writes: Array<{ file: string; args: string[] }>;
  writeError?: Error;
  onOrientation?: () => void;
}

/** A transformer over `images`; its exiftool write and orientation read are the fakes' (the sources are no real RAWs). */
function fakeTransformer(images: Partial<Record<PreviewTag, Buffer>>, fakes: Fakes, config: Record<string, unknown> = {}, instance = 'prev-1'): Transformer & { source: ReturnType<typeof fakeSource> } {
  const source = fakeSource(images);
  const type = createPreviewJpegTransformer({
    previews: source,
    orientationOf: () => {
      fakes.onOrientation?.();
      return Promise.resolve(fakes.orientation);
    },
    exiftoolWrite: (file, args) => {
      if (fakes.writeError !== undefined) return Promise.reject(fakes.writeError);
      fakes.writes.push({ file, args });
      return Promise.resolve();
    },
  });
  return Object.assign(type.create(instance, type.config.parse(config)), { source });
}

async function fileAt(relpath: string, kind: MediaFile['kind'] = 'photo', extra: Partial<MediaFile> = {}): Promise<MediaFile> {
  const file = path.join(dir, 'card', ...relpath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'raw-bytes');
  return { path: file, relpath, size: (await stat(file)).size, mtime: 0, kind, fileRowId: 1, ...extra };
}

async function run(transformer: Transformer, file: MediaFile): Promise<Array<Partial<MediaFile>>> {
  const out: Array<Partial<MediaFile>> = [];
  for await (const made of transformer.transform([structuredClone(file)], ctx)) out.push(made);
  return out;
}

const sizeOf = async (file: string): Promise<{ width?: number; height?: number }> => {
  const { width, height } = await sharp(await readFile(file)).metadata();
  return { width, height };
};

/** The names of the files under `dir`, however deep (each upper-case stem has a folder of its own, R775). */
const filesUnder = async (dir: string): Promise<string[]> =>
  (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name).sort((a, b) => a.localeCompare(b));

describe('the arguments', () => {
  it('copies everything but the embedded images from the RAW, then sets Orientation 1 after the copy', () => {
    const args = rawCopyArgs('/card/DSC_1.ARW');
    expect(args).toEqual([
      '-TagsFromFile',
      '/card/DSC_1.ARW',
      '-all:all',
      '-x', 'JpgFromRaw',
      '-x', 'PreviewImage',
      '-x', 'OtherImage',
      '-x', 'ThumbnailImage',
      '-x', 'ExifImageWidth',
      '-x', 'ExifImageHeight',
      '-x', 'PixelXDimension',
      '-x', 'PixelYDimension',
      '-Orientation#=1',
      '-overwrite_original',
    ]);
    expect(args.indexOf('-Orientation#=1')).toBeGreaterThan(args.indexOf('-all:all'));
  });

  it('copies the left eye\'s metadata to the right and leaves Orientation alone', () => {
    const args = eyeCopyArgs('/work/L.jpg');
    expect(args.slice(0, 3)).toEqual(['-TagsFromFile', '/work/L.jpg', '-all:all']);
    expect(args.join(' ')).not.toContain('Orientation');
    expect(args).toEqual(expect.arrayContaining(['ExifImageWidth', 'PixelYDimension']));
  });

  it('knows the RAW extensions and .mpo in any case', () => {
    expect(['a/DSC.ARW', 'a/b.cr3', 'a/c.Nef', 'a/IMG.DNG', 'a/X.RAF', 'a/p.3fr'].map(isRaw)).toEqual([true, true, true, true, true, true]);
    expect(['a/IMG.JPG', 'a/C.MP4', 'a/x.heic', 'a/raw', 'a/ARW.txt'].map(isRaw)).toEqual([false, false, false, false, false]);
    expect(['a/DSCF.MPO', 'a/b.mpo', 'a/c.Mpo'].map(isMpo)).toEqual([true, true, true]);
    expect(['a/b.jpg', 'a/mpo', 'a/b.mpo.jpg'].map(isMpo)).toEqual([false, false, false]);
  });
});

describe('the settings', () => {
  it('defaults to a 1600 px long edge and one eye', () => {
    expect(PreviewJpegConfigSchema.parse({})).toEqual({ min_long_edge: 1600, both_eyes: false });
  });

  it('refuses a long edge under 1 or not a whole number, and a both_eyes that is not a boolean', () => {
    for (const min_long_edge of [0, -1, 1599.5, '1600']) expect(PreviewJpegConfigSchema.safeParse({ min_long_edge }).success).toBe(false);
    expect(PreviewJpegConfigSchema.safeParse({ min_long_edge: 1 }).success).toBe(true);
    expect(PreviewJpegConfigSchema.safeParse({ both_eyes: 'yes' }).success).toBe(false);
  });

  it('is the built-in "preview-jpeg" type, named for the settings page', () => {
    expect(previewJpegTransformer).toMatchObject({ typeId: 'preview-jpeg', displayName: 'RAW/MPO to JPEG', pluginKind: 'transformer' });
    expect(previewJpegTransformer.validate).toBeUndefined();
  });
});

describe('a RAW, with fake previews', () => {
  let fakes: Fakes;
  beforeEach(() => {
    fakes = { orientation: undefined, writes: [] };
  });

  it('yields the original, then the largest preview as a JPEG named after the RAW, in the work dir, variant jpeg', async () => {
    const big = await solid(2400, 1600);
    const file = await fileAt('DCIM/100MSDCF/DSC00001.ARW');
    const transformer = fakeTransformer({ ThumbnailImage: await solid(160, 120), PreviewImage: await solid(1620, 1080), JpgFromRaw: big }, fakes);
    const [original, jpeg] = await run(transformer, file);
    expect(original!.path).toBe(file.path);
    expect(jpeg).toMatchObject({ relpath: file.relpath, variant: 'jpeg' });
    expect(jpeg!.path).toBe(derivedPath(ctx, 'preview-jpeg', 'prev-1', { relpath: 'DCIM/100MSDCF/DSC00001.ARW' }, '.jpg'));
    expect(transformer.source.extracted).toEqual(['JpgFromRaw']);
    expect(await readFile(jpeg!.path!)).toEqual(big); // an upright preview is copied byte for byte
    expect((await stat(jpeg!.path!)).size).toBe(jpeg!.size);
    expect(fakes.writes).toEqual([{ file: jpeg!.path, args: rawCopyArgs(file.path) }]);
  });

  it('puts the JPEG of a derived RAW under its variant, apart from the original\'s (R564)', async () => {
    const file = await fileAt('DCIM/100MSDCF/DSC00001.ARW', 'photo', { variant: 'stamped' });
    const [, jpeg] = await run(fakeTransformer({ JpgFromRaw: await solid(2400, 1600) }, fakes), file);
    expect(jpeg!.path).toBe(derivedPath(ctx, 'preview-jpeg', 'prev-1', { relpath: 'DCIM/100MSDCF/DSC00001.ARW', variant: 'stamped' }, '.jpg'));
  });

  it('falls back to the PreviewImage, then a ThumbnailImage, when the bigger tags are absent', async () => {
    const file = await fileAt('DCIM/IMG_1.CR2');
    const [, fromPreview] = await run(fakeTransformer({ PreviewImage: await solid(1800, 1200), ThumbnailImage: await solid(160, 120) }, fakes), file);
    expect(await sizeOf(fromPreview!.path!)).toEqual({ width: 1800, height: 1200 });
    const [, fromThumb] = await run(fakeTransformer({ ThumbnailImage: await solid(160, 120) }, fakes, { min_long_edge: 100 }), file);
    expect(await sizeOf(fromThumb!.path!)).toEqual({ width: 160, height: 120 });
  });

  it('passes a RAW through when its largest preview is under min_long_edge: the original only, one line naming the camera per job', async () => {
    const small = await solid(1280, 720);
    const transformer = fakeTransformer({ PreviewImage: small }, fakes);
    const a = await fileAt('DCIM/DSC00001.ARW', 'photo', { camera: 'ILCE-7M3' });
    const b = await fileAt('DCIM/DSC00002.ARW', 'photo', { camera: 'ILCE-7M3' });
    expect(await run(transformer, a)).toHaveLength(1);
    expect(await run(transformer, b)).toHaveLength(1);
    expect(fakes.writes).toEqual([]);
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toContain('ILCE-7M3');
    expect(ctx.logs[0]).toContain('1280x720');
    expect(ctx.logs[0]).toContain('1600');
    expect(ctx.progressCalls).toEqual([[a.size, a.relpath], [b.size, b.relpath]]);
  });

  it('says each camera\'s line once: a second camera is not silenced by the first (ledger 254)', async () => {
    const small = await solid(1280, 720);
    const transformer = fakeTransformer({ PreviewImage: small }, fakes);
    for (const [name, camera] of [['A', 'ILCE-7M3'], ['B', 'ILCE-7M3'], ['C', 'ILCE-9'], ['D', 'ILCE-9']] as const) {
      await run(transformer, await fileAt(`DCIM/DSC0000${name}.ARW`, 'photo', { camera }));
    }
    expect(ctx.logs).toHaveLength(2);
    expect(ctx.logs[0]).toContain('ILCE-7M3');
    expect(ctx.logs[1]).toContain('ILCE-9');
  });

  it('names the make when the camera is unknown, and says so when both are', async () => {
    const small = await solid(800, 600);
    await run(fakeTransformer({ PreviewImage: small }, fakes), await fileAt('A/ONE.ARW', 'photo', { make: 'SONY' }));
    expect(ctx.logs[0]).toContain('SONY');
    await run(fakeTransformer({ PreviewImage: small }, fakes), await fileAt('A/TWO.ARW'));
    expect(ctx.logs[1]).toContain('an unknown camera');
  });

  it('converts at exactly the long edge and passes through one pixel under it', async () => {
    const file = await fileAt('A/ONE.NEF');
    expect(await run(fakeTransformer({ PreviewImage: await solid(1600, 900) }, fakes), file)).toHaveLength(2);
    expect(await run(fakeTransformer({ PreviewImage: await solid(1599, 900) }, fakes), file)).toHaveLength(1);
    expect(await run(fakeTransformer({ PreviewImage: await solid(900, 1600) }, fakes), file)).toHaveLength(2); // the long edge, either way
  });

  it('converts a small preview when min_long_edge is lowered to 1', async () => {
    const file = await fileAt('A/ONE.ORF');
    const [, jpeg] = await run(fakeTransformer({ PreviewImage: await solid(320, 240) }, fakes, { min_long_edge: 1 }), file);
    expect(await sizeOf(jpeg!.path!)).toEqual({ width: 320, height: 240 });
    expect(ctx.logs).toEqual([]);
  });

  it('passes a RAW without a JPEG preview through, with one line', async () => {
    const transformer = fakeTransformer({}, fakes);
    expect(await run(transformer, await fileAt('A/ONE.RW2', 'photo', { camera: 'DC-S5' }))).toHaveLength(1);
    expect(await run(transformer, await fileAt('A/TWO.RW2', 'photo', { camera: 'DC-S5' }))).toHaveLength(1);
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toContain('DC-S5');
    expect(ctx.logs[0]).toContain('no embedded JPEG preview');
  });

  it('turns the preview upright by the RAW\'s orientation, as libvips does for the same tag, and leaves nothing else behind', async () => {
    const preview = await quadrantJpeg();
    for (let orientation = 1; orientation <= 8; orientation++) {
      const file = await fileAt(`O/O${orientation}.ARW`);
      const [, jpeg] = await run(fakeTransformer({ PreviewImage: preview }, { ...fakes, orientation }, { min_long_edge: 1 }), file);
      const tagged = await sharp(preview).withMetadata({ orientation }).jpeg({ quality: 95 }).toBuffer();
      const expected = await sharp(tagged).rotate().png().toBuffer();
      const got = await readFile(jpeg!.path!);
      const [gotMeta, wantMeta] = await Promise.all([sharp(got).metadata(), sharp(expected).metadata()]);
      expect({ orientation, width: gotMeta.width, height: gotMeta.height, red: await redCorner(got) }).toEqual({
        orientation,
        width: wantMeta.width,
        height: wantMeta.height,
        red: await redCorner(expected),
      });
    }
    expect(await filesUnder(ctx.workDir)).toHaveLength(8); // no .preview temp files
  }, 15_000); // real exiftool and libvips under the lane's load (0.7 s measured)

  it("applies a preview's own Orientation when the RAW has none, and writes Orientation 1", async () => {
    const plain = await quadrantJpeg();
    const preview = await sharp(plain).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer();
    const file = await fileAt('A/ONE.ARW');
    const [, jpeg] = await run(fakeTransformer({ PreviewImage: preview }, { ...fakes, orientation: undefined }, { min_long_edge: 1 }), file);
    const expected = await sharp(preview).rotate().png().toBuffer();
    const got = await readFile(jpeg!.path!);
    expect(await sizeOf(jpeg!.path!)).toEqual({ width: 300, height: 400 });
    expect(await redCorner(got)).toBe(await redCorner(expected));
    expect(fakes.writes[0]!.args).toContain('-Orientation#=1');
  });

  it("lets the RAW's Orientation win over the preview's own: a RAW saying 1 copies the preview as it is", async () => {
    const plain = await quadrantJpeg();
    const preview = await sharp(plain).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer();
    const file = await fileAt('A/ONE.ARW');
    const [, jpeg] = await run(fakeTransformer({ PreviewImage: preview }, { ...fakes, orientation: 1 }, { min_long_edge: 1 }), file);
    expect(await readFile(jpeg!.path!)).toEqual(preview);
    const [, turned] = await run(fakeTransformer({ PreviewImage: preview }, { ...fakes, orientation: 3 }, { min_long_edge: 1 }), file);
    expect(await sizeOf(turned!.path!)).toEqual({ width: 400, height: 300 });
    expect(await redCorner(await readFile(turned!.path!))).toBe('bottom-right'); // 180 degrees by the RAW's 3, not 90 by the preview's 6
  });

  it('copies an upright preview as it is and encodes a turned one again', async () => {
    const preview = await quadrantJpeg();
    const file = await fileAt('A/ONE.ARW');
    const [, upright] = await run(fakeTransformer({ PreviewImage: preview }, { ...fakes, orientation: 1 }, { min_long_edge: 1 }), file);
    expect(await readFile(upright!.path!)).toEqual(preview);
    const [, turned] = await run(fakeTransformer({ PreviewImage: preview }, { ...fakes, orientation: 6 }, { min_long_edge: 1 }), file);
    expect(await readFile(turned!.path!)).not.toEqual(preview);
    expect(await sizeOf(turned!.path!)).toEqual({ width: 300, height: 400 });
  });

  it('leaves everything else alone: only the original comes back, no tool runs and nothing is said', async () => {
    const transformer = fakeTransformer({ PreviewImage: await solid(2000, 1500) }, fakes);
    for (const rel of ['DCIM/IMG_1.JPG', 'DCIM/C0001.MP4', 'DCIM/IMG_2.HEIC', 'DCIM/IMG_3.PNG']) {
      expect(await run(transformer, await fileAt(rel))).toHaveLength(1);
    }
    expect(transformer.source.extracted).toEqual([]);
    expect(fakes.writes).toEqual([]);
    expect(ctx.logs).toEqual([]);
  });

  it('keeps two photos with one name apart, two instances apart and two sources with one stem apart', async () => {
    const preview = await solid(2000, 1500);
    const [a, b, c] = [await fileAt('DCIM/100/IMG_1.ARW'), await fileAt('DCIM/101/IMG_1.ARW'), await fileAt('DCIM/100/IMG_1.DNG')];
    const paths = [
      (await run(fakeTransformer({ PreviewImage: preview }, fakes), a))[1]!.path,
      (await run(fakeTransformer({ PreviewImage: preview }, fakes), b))[1]!.path,
      (await run(fakeTransformer({ PreviewImage: preview }, fakes, {}, 'prev-2'), a))[1]!.path,
      (await run(fakeTransformer({ PreviewImage: preview }, fakes), c))[1]!.path,
    ];
    expect(new Set(paths).size).toBe(4);
    expect(paths.every((p) => path.basename(p!) === 'IMG_1.jpg')).toBe(true);
  });

  it('overwrites the output of an earlier run: the same path, never a suffixed one', async () => {
    const file = await fileAt('A/ONE.ARW');
    const transformer = fakeTransformer({ PreviewImage: await solid(2000, 1500) }, fakes);
    const first = (await run(transformer, file))[1]!.path;
    const second = (await run(transformer, file))[1]!.path;
    expect(second).toBe(first);
    expect(await readdir(path.dirname(first!))).toEqual(['ONE.jpg']);
  });

  it('reports the RAW\'s size once on success', async () => {
    const file = await fileAt('A/ONE.ARW');
    await run(fakeTransformer({ PreviewImage: await solid(2000, 1500) }, fakes), file);
    expect(ctx.progressCalls).toEqual([[file.size, file.relpath]]);
  });

  it('fails that file when exiftool fails, with no JPEG and no temp file left', async () => {
    const file = await fileAt('A/ONE.ARW');
    const failing = fakeTransformer({ PreviewImage: await solid(2000, 1500) }, { ...fakes, writeError: new Error('exiftool exploded') });
    await expect(run(failing, file)).rejects.toThrow('exiftool exploded');
    expect(await filesUnder(ctx.workDir)).toEqual([]);
  });

  it('starts nothing for a job already cancelled, and removes a JPEG whose job is cancelled before the metadata copy', async () => {
    const preview = await solid(2000, 1500);
    const file = await fileAt('A/ONE.ARW');
    ctx.cancel();
    const idle = fakeTransformer({ PreviewImage: preview }, fakes);
    expect(await run(idle, file)).toHaveLength(1);
    expect(idle.source.extracted).toEqual([]);

    const later = makeTestContext();
    const cancelling = fakeTransformer({ PreviewImage: preview }, { ...fakes, onOrientation: () => later.cancel() });
    const seen: Array<Partial<MediaFile>> = [];
    await expect(
      (async () => {
        for await (const made of cancelling.transform([structuredClone(file)], later)) seen.push(made);
      })(),
    ).rejects.toThrow('cancelled');
    expect(seen).toHaveLength(1);
    expect(fakes.writes).toEqual([]);
    expect(await filesUnder(later.workDir)).toEqual([]);
    await later.cleanup();
  });
});

describe('an MPO', () => {
  let fakes: Fakes;
  let mpo: MadeMpo;
  let file: MediaFile;
  beforeEach(async () => {
    fakes = { orientation: undefined, writes: [] };
    const at = path.join(dir, 'card', 'DCIM', '100_FUJI', 'DSCF0001.MPO');
    mpo = await writeMpo(at);
    file = { path: at, relpath: 'DCIM/100_FUJI/DSCF0001.MPO', size: mpo.file.length, mtime: 0, kind: 'photo', fileRowId: 1 };
  });

  it('yields the original, then the left eye exactly as it lies in the file, variant jpeg', async () => {
    const [original, left, ...rest] = await run(fakeTransformer({}, fakes), file);
    expect(original!.path).toBe(file.path);
    expect(rest).toEqual([]);
    expect(left).toMatchObject({ relpath: file.relpath, variant: 'jpeg', size: mpo.left.length });
    expect(left!.path).toBe(derivedPath(ctx, 'preview-jpeg', 'prev-1', { relpath: 'DCIM/100_FUJI/DSCF0001.MPO' }, '.jpg'));
    expect(await readFile(left!.path!)).toEqual(mpo.left);
    expect(fakes.writes).toEqual([]); // nothing to copy: the bytes are the camera's
    expect(ctx.progressCalls).toEqual([[file.size, file.relpath]]);
  });

  it('adds the right eye as jpeg-right named <stem>.right.jpg with both_eyes, after the left, with the left\'s metadata copied', async () => {
    const [, left, right] = await run(fakeTransformer({}, fakes, { both_eyes: true }), file);
    expect(left).toMatchObject({ variant: 'jpeg' });
    expect(right).toMatchObject({ relpath: 'DCIM/100_FUJI/DSCF0001.right.jpg', variant: 'jpeg-right' });
    expect(right!.path).toBe(derivedPath(ctx, 'preview-jpeg', 'prev-1', { relpath: 'DCIM/100_FUJI/DSCF0001.MPO' }, '.right.jpg'));
    expect(await readFile(right!.path!)).toEqual(mpo.right);
    expect(fakes.writes).toEqual([{ file: right!.path, args: eyeCopyArgs(left!.path!) }]);
  });

  it('gives one JPEG without both_eyes, and says nothing', async () => {
    expect(await run(fakeTransformer({}, fakes), file)).toHaveLength(2);
    expect(ctx.logs).toEqual([]);
  });

  it('gives the left eye only, with one line, when the file holds a single image', async () => {
    await writeFile(file.path, mpo.left);
    const transformer = fakeTransformer({}, fakes, { both_eyes: true });
    expect(await run(transformer, file)).toHaveLength(2);
    expect(await run(transformer, file)).toHaveLength(2);
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toContain('one image');
  });

  it('passes a file with no whole JPEG in it through, with one line', async () => {
    await writeFile(file.path, Buffer.from('this is not a picture'));
    expect(await run(fakeTransformer({}, fakes, { both_eyes: true }), file)).toHaveLength(1);
    expect(ctx.logs[0]).toContain('no whole JPEG');
  });

  it('keeps the left eye when the right eye\'s metadata copy fails, and leaves no right file', async () => {
    const transformer = fakeTransformer({}, { ...fakes, writeError: new Error('exiftool exploded') }, { both_eyes: true });
    const seen: Array<Partial<MediaFile>> = [];
    await expect(
      (async () => {
        for await (const made of transformer.transform([structuredClone(file)], ctx)) seen.push(made);
      })(),
    ).rejects.toThrow('exiftool exploded');
    expect(seen.map((m) => m.variant)).toEqual([undefined, 'jpeg']);
    expect(await filesUnder(ctx.workDir)).toEqual(['DSCF0001.jpg']);
  });

  it('writes no left eye for a job cancelled before it is written', async () => {
    let asked = 0;
    const later = { ...ctx, cancelled: () => ++asked > 1 }; // the transform's first check passes, the left eye's does not
    const transformer = fakeTransformer({}, fakes);
    const seen: Array<Partial<MediaFile>> = [];
    await expect(
      (async () => {
        for await (const made of transformer.transform([structuredClone(file)], later)) seen.push(made);
      })(),
    ).rejects.toThrow('cancelled');
    expect(seen).toHaveLength(1);
    await expect(stat(derivedPath(ctx, 'preview-jpeg', 'prev-1', { relpath: 'DCIM/100_FUJI/DSCF0001.MPO' }, '.jpg'))).rejects.toThrow();
  });

  it('takes no min_long_edge into account: an MPO is already a JPEG', async () => {
    expect(await run(fakeTransformer({}, fakes, { min_long_edge: 5000 }), file)).toHaveLength(2);
  });
});

// --- With the real exiftool --------------------------------------------------------------------------------

/**
 * A TIFF-based file named `name` with JPEG-compressed image data (exiftool replaces that data with a PreviewImage in a `.dng`, `.cr2` or `.tif`, not in the other RAW
 * names) holding `preview` as its PreviewImage, with the camera `tags` written into it.
 */
async function writeRawWithPreview(name: string, preview: Buffer, tags: Record<string, string | number> = {}): Promise<string> {
  const file = path.join(dir, 'card', 'DCIM', name);
  const jpeg = path.join(dir, `${name}.preview.jpg`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, await sharp({ create: { width: 64, height: 48, channels: 3, background: '#00ff00' } }).tiff({ compression: 'jpeg' }).toBuffer());
  await writeFile(jpeg, preview);
  await getExiftool().write(file, tags, { writeArgs: [`-PreviewImage<=${jpeg}`, '-overwrite_original'] });
  return file;
}

const RAW_TAGS = { Make: 'SONY', Model: 'ILCE-7M3', DateTimeOriginal: '2026:10:23 14:05:06', Copyright: 'AIM test' } as const;

describe('a RAW and an MPO, with the real exiftool', () => {
  const datesOf = async (file: string) => (await readDates([{ path: file, mtime: 0 }], { clockOffsetMs: 0 }))[0]!;
  const tagsOf = async (file: string): Promise<Record<string, unknown>> => (await getExiftool().read(file)) as unknown as Record<string, unknown>;

  async function deriveFrom(file: string, config: Record<string, unknown> = {}): Promise<Array<Partial<MediaFile>>> {
    const type = previewJpegTransformer;
    const media: MediaFile = { path: file, relpath: `DCIM/${path.basename(file)}`, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: 1 };
    return run(type.create('real', type.config.parse(config)), media);
  }

  it('gives a DNG\'s PreviewImage as a JPEG with its capture time, camera and copyright, and none of the RAW\'s embedded images', async () => {
    const preview = await solid(2000, 1200);
    const file = await writeRawWithPreview('IMG_0001.dng', preview, RAW_TAGS);
    const [, jpeg] = await deriveFrom(file);
    expect(jpeg).toMatchObject({ variant: 'jpeg', relpath: 'DCIM/IMG_0001.dng' });
    expect(await sizeOf(jpeg!.path!)).toEqual({ width: 2000, height: 1200 });
    expect(await datesOf(jpeg!.path!)).toEqual(await datesOf(file));
    const tags = await tagsOf(jpeg!.path!);
    expect(tags).toMatchObject({ Make: 'SONY', Model: 'ILCE-7M3', Copyright: 'AIM test' });
    expect(await embeddedPreviews(jpeg!.path!)).toEqual([]);
  }, 20_000); // real exiftool and libvips under the lane's load (1.9 s measured)

  it('turns the pixels upright by the RAW\'s Orientation and writes Orientation 1', async () => {
    const preview = await quadrantJpeg();
    const file = await writeRawWithPreview('IMG_0002.dng', preview, { ...RAW_TAGS, 'Orientation#': 6 });
    const [, jpeg] = await deriveFrom(file, { min_long_edge: 1 });
    expect(await sizeOf(jpeg!.path!)).toEqual({ width: 300, height: 400 }); // 400x300 turned a quarter
    expect(await redCorner(await readFile(jpeg!.path!))).toBe('top-right'); // red top-left, turned 90 degrees clockwise
    expect((await tagsOf(jpeg!.path!)).Orientation).toBe(1);
    expect(await datesOf(jpeg!.path!)).toEqual(await datesOf(file));
  });

  it('passes a RAW through whose preview is under the long edge, and converts it once min_long_edge allows', async () => {
    const file = await writeRawWithPreview('IMG_0003.cr2', await solid(1280, 720), RAW_TAGS);
    expect(await deriveFrom(file)).toHaveLength(1);
    const [, jpeg] = await deriveFrom(file, { min_long_edge: 1280 });
    expect(await sizeOf(jpeg!.path!)).toEqual({ width: 1280, height: 720 });
  });

  it('passes a RAW through that has no embedded preview', async () => {
    const file = path.join(dir, 'card', 'DCIM', 'IMG_0004.dng');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, await sharp({ create: { width: 64, height: 48, channels: 3, background: '#00ff00' } }).tiff({ compression: 'none' }).toBuffer());
    expect(await deriveFrom(file, { min_long_edge: 1 })).toHaveLength(1);
  });

  it('fails the file, original first, when the RAW cannot be opened', async () => {
    const file = path.join(dir, 'card', 'DCIM', 'GONE.dng');
    const media: MediaFile = { path: file, relpath: 'DCIM/GONE.dng', size: 10, mtime: 0, kind: 'photo', fileRowId: 1 };
    const seen: Array<Partial<MediaFile>> = [];
    const transformer = previewJpegTransformer.create('real', previewJpegTransformer.config.parse({}));
    await expect(
      (async () => {
        for await (const made of transformer.transform([media], ctx)) seen.push(made);
      })(),
    ).rejects.toThrow();
    expect(seen.map((m) => m.path)).toEqual([file]);
  });

  it('gives an MPO\'s left eye with its EXIF and, with both_eyes, a right eye that has the left\'s camera tags', async () => {
    const at = path.join(dir, 'card', 'DCIM', 'DSCF0002.MPO');
    const made = await writeMpo(at);
    const [, left, right] = await deriveFrom(at, { both_eyes: true });
    expect(await readFile(left!.path!)).toEqual(made.left);
    expect(await tagsOf(left!.path!)).toMatchObject({ Make: 'AIM Corp', Model: '3D-1' });
    expect(await embeddedPreviews(left!.path!)).toHaveLength(1); // the left eye's own EXIF thumbnail, found past the first SOI
    expect(await sizeOf(right!.path!)).toEqual({ width: 1, height: 1 });
    expect(await tagsOf(right!.path!)).toMatchObject({ Make: 'AIM Corp', Model: '3D-1' });
    expect(await embeddedPreviews(right!.path!)).toEqual([]); // the thumbnail shows the left eye: it is not copied
  });
}, 20_000); // real exiftool processes: a loaded gate machine took longer than the default 5 s
