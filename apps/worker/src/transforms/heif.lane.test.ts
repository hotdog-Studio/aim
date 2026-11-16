import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { HEIC_FIXTURE_DIR, makeWicHeic, makeWicHeics } from '../../../../test/helpers/heic-fixtures.ts';
import type { WicHeicName } from '../../../../test/helpers/heic-fixtures.ts';
import { imirProperty, nclxProperty, withProperty } from '../../../../test/helpers/heic-patch.ts';
import { HLG_COLOUR, LANE_PLACE_SIGNED, makeHeics, PQ_COLOUR } from '../../../../test/helpers/transform-media.ts';
import type { HeicName } from '../../../../test/helpers/transform-media.ts';
import { realToolFile } from '../../../../test/helpers/real-tool.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { pixelDifference, writeSceneSource } from '../../test/helpers/heic-picture.ts';
import type { PixelDifference } from '../../test/helpers/heic-picture.ts';
import { endExiftool, getExiftool, readDates } from '../dates.ts';
import { commandExists } from '../sys.ts';
import { createHeifTransformer, toolsDecoder } from './heif.ts';
import { createWasmDecoder } from './heif-decode.ts';

/**
 * The HEIC/HEIF transform. First the built-in decoder (libheif as WebAssembly), over real HEVC files that are committed
 * (test/fixtures/heic), on every machine with no libheif tool: this is what Windows runs. Then against the real heif-convert and
 * heif-enc (libheif-examples), over files the lane makes (R534, R535): it runs where the tools are (preflight:linux installs them
 * and fails loudly without them) and is skipped on a box without them, and there too the built-in decoder is held against
 * heif-convert's own pictures.
 */
const HAS_HEIF = (await commandExists('heif-convert')) && (await commandExists('heif-enc'));

const execFileAsync = promisify(execFile);
/** The owner's own files, when they have put them in test/fixtures/media (its README says which). */
const OWNER_DIR = fileURLToPath(new URL('../../../../test/fixtures/media/', import.meta.url));
const OWNER_FILES = ['phone.heic', 'camera.hif'] as const;

type Colour = 'red' | 'blue' | 'green' | 'other';
interface Picture {
  width: number;
  height: number;
  /** The colour at the middle of each quarter: top left, top right, bottom left, bottom right. */
  quarters: [Colour, Colour, Colour, Colour];
}

/** The nearest of the scene's three colours (decoding is lossy and 10-bit files go through another matrix). */
function colourOf(r: number, g: number, b: number): Colour {
  if (r > 150 && g < 110 && b < 110) return 'red';
  if (b > 150 && r < 110 && g < 110) return 'blue';
  if (g > 150 && r < 110 && b < 110) return 'green';
  return 'other';
}

/** The picture as a viewer shows it: EXIF `Orientation` applied (a turn left in the JPEG would show here). */
async function pictureOf(file: string): Promise<Picture> {
  const { data, info } = await sharp(file).rotate().raw().toBuffer({ resolveWithObject: true });
  const at = (fx: number, fy: number): Colour => {
    const i = (Math.floor(info.height * fy) * info.width + Math.floor(info.width * fx)) * info.channels;
    return colourOf(data[i]!, data[i + 1]!, data[i + 2]!);
  };
  return { width: info.width, height: info.height, quarters: [at(0.25, 0.25), at(0.75, 0.25), at(0.25, 0.75), at(0.75, 0.75)] };
}

/** What the scene looks like upright: red on the left, blue top right, green bottom right. */
const UPRIGHT: Picture = { width: 320, height: 240, quarters: ['red', 'blue', 'red', 'green'] };
/** The same scene turned a quarter anticlockwise, as the `rotated` file's rotation property says to show it. */
const TURNED: Picture = { width: 240, height: 320, quarters: ['blue', 'green', 'red', 'red'] };

/** Generating takes a few seconds; the default 5 s would flake. */
const SLOW = 180_000;

/**
 * The transform as Windows makes it (the platform is a parameter, so Linux runs these too): the built-in decoder in a child of AIM's
 * own Node, over files the Windows HEIF encoder wrote, with the real exiftool. The cases are the real-libheif ones below, restated for
 * the files that need no encoder; what only a 10-bit encoder can make is held against heif-convert further down.
 */
describe('the HEIC/HEIF transform with the built-in decoder, over real HEVC files', { timeout: SLOW }, () => {
  let dir: string;
  let heics: Record<WicHeicName, string>;
  let ctx: TestExportContext;
  const builtIn = createHeifTransformer({}, 'win32');

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-heif-wasm-lane-'));
    heics = await makeWicHeics(path.join(dir, 'card'));
    ctx = makeTestContext();
  }, SLOW);

  afterAll(async () => {
    await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    await endExiftool();
  });

  /** Runs the transform over one file and returns what it yielded after the original. */
  async function derive(source: string, config: Record<string, unknown> = {}): Promise<Array<Partial<MediaFile>>> {
    const file: MediaFile = { path: source, relpath: `DCIM/100/${path.basename(source)}`, size: (await stat(source)).size, mtime: 0, kind: 'photo', fileRowId: 1 };
    const transformer = builtIn.create(`wasm-${path.basename(source)}`, builtIn.config.parse(config));
    const out: Array<Partial<MediaFile>> = [];
    for await (const made of transformer.transform([structuredClone(file)], ctx)) out.push(made);
    expect(out[0]!.path).toBe(source);
    return out.slice(1);
  }

  const deriveOne = async (name: WicHeicName, config: Record<string, unknown> = {}): Promise<string> => {
    const made = await derive(heics[name], config);
    expect(made).toHaveLength(1);
    return made[0]!.path!;
  };

  const datesOf = async (file: string) => (await readDates([{ path: file, mtime: 0 }], { clockOffsetMs: 0 }))[0]!;
  const tagsOf = async (file: string, ...args: string[]): Promise<Record<string, unknown>> =>
    (await getExiftool().read(file, { readArgs: ['-n', ...args] })) as unknown as Record<string, unknown>;

  /** A copy of the committed 320x240 file with a colour description of `colour` added (what a camera writes for HDR). */
  async function withColour(name: string, colour: typeof PQ_COLOUR): Promise<string> {
    const file = path.join(dir, name);
    await writeFile(file, withProperty(await readFile(path.join(HEIC_FIXTURE_DIR, 'scene-320.heic')), nclxProperty(colour), false));
    return file;
  }

  describe('what the JPEG keeps', () => {
    it.each<WicHeicName>(['plain', 'exifRotated', 'rotated', 'icc', 'collection', 'grid'])('gives %s one JPEG, named after the photo, with the jpeg variant', async (name) => {
      const made = await derive(heics[name]);
      expect(made).toHaveLength(1);
      expect(path.extname(made[0]!.path!)).toBe('.jpg');
      expect(made[0]!.variant).toBe('jpeg');
      expect(path.basename(made[0]!.path!)).toBe(`${path.parse(heics[name]).name}.jpg`);
    });

    it('keeps the capture time, the camera, the position (south and west), the exposure, the UTC offset, the copyright and the XMP', async () => {
      const jpeg = await deriveOne('exifRotated');
      const [source, copy] = [await tagsOf(heics.exifRotated), await tagsOf(jpeg)];
      expect(await datesOf(jpeg)).toEqual(await datesOf(heics.exifRotated));
      expect(source).toMatchObject({ Make: 'Canon', Model: 'EOS R5', ExposureTime: 0.004, FNumber: 2.8, ISO: 400, GPSLatitudeRef: 'S', GPSLongitudeRef: 'W' });
      expect(copy).toMatchObject({
        Make: 'Canon',
        Model: 'EOS R5',
        ExposureTime: 0.004,
        FNumber: 2.8,
        ISO: 400,
        GPSLatitudeRef: 'S',
        GPSLongitudeRef: 'W',
        OffsetTimeOriginal: '+02:00',
        OffsetTime: '+02:00',
        Copyright: 'AIM lane',
        Title: 'Lane scene',
      });
      expect(copy.GPSLatitude).toBeCloseTo(LANE_PLACE_SIGNED.latitude, 3);
      expect(copy.GPSLongitude).toBeCloseTo(LANE_PLACE_SIGNED.longitude, 3);
    });

    it('keeps the ICC profile', async () => {
      expect(await tagsOf(await deriveOne('icc'))).toMatchObject({ ProfileClass: 'mntr', ProfileCopyright: 'AIM' });
    });

    it('makes a JPEG with no camera tags from a file that has none', async () => {
      const jpeg = await deriveOne('bare');
      expect(await datesOf(jpeg)).toMatchObject({ source: 'mtime' });
      expect((await tagsOf(jpeg)).Make).toBeUndefined();
      expect(await pictureOf(jpeg)).toEqual(UPRIGHT);
    });

    it('leaves no .part and no scratch file beside the JPEG', async () => {
      const jpeg = await deriveOne('collection');
      expect(await readdir(path.dirname(jpeg))).toEqual(['collection.jpg']);
    });
  });

  describe('orientation, applied once', () => {
    it('shows a rotation property turned once, and says the pixels are upright', async () => {
      const jpeg = await deriveOne('rotated');
      expect((await tagsOf(jpeg)).Orientation).toBe(1);
      expect(await pictureOf(jpeg)).toEqual(TURNED);
    });

    it('shows a file with only an EXIF turn as the HEIF standard does, which ignores it', async () => {
      const jpeg = await deriveOne('exifRotated');
      expect((await tagsOf(heics.exifRotated)).Orientation).toBe(6);
      expect((await tagsOf(jpeg)).Orientation).toBe(1);
      expect(await pictureOf(jpeg)).toEqual(UPRIGHT);
    });

    it('leaves an upright file upright, a grid of tiles too', async () => {
      expect(await pictureOf(await deriveOne('plain'))).toEqual(UPRIGHT);
      expect(await pictureOf(await deriveOne('grid'))).toEqual({ width: 2048, height: 1536, quarters: UPRIGHT.quarters });
    });
  });

  describe('files with other parts', () => {
    it('converts the primary image of a file with two images, and logs it once', async () => {
      const before = ctx.logs.length;
      expect(await pictureOf(await deriveOne('collection'))).toEqual(UPRIGHT);
      expect(ctx.logs.slice(before)).toEqual([expect.stringContaining('holds 2 images; converting the primary one (1)')]);
    });

    it('accepts the lowest and the highest quality', async () => {
      for (const quality of [1, 100]) expect((await pictureOf(await deriveOne('plain', { quality }))).width).toBe(320);
    });
  });

  describe('files it must not convert wrongly', () => {
    it.each([
      ['PQ', PQ_COLOUR],
      ['HLG', HLG_COLOUR],
    ])('passes a %s file through: the original only, one log line', async (label, colour) => {
      const before = ctx.logs.length;
      expect(await derive(await withColour(`${label}.hif`, colour))).toEqual([]);
      expect(ctx.logs.slice(before)).toEqual([expect.stringContaining('10-bit HDR HEIF (PQ or HLG) passes through unconverted')]);
    });

    it('fails a file that was cut short, with libheif\'s words, and leaves neither a JPEG nor a .part (the original still flows)', async () => {
      const whole = await readFile(heics.grid);
      const cut = path.join(dir, 'card', 'cut-grid.heic');
      await writeFile(cut, whole.subarray(0, Math.floor(whole.length / 2)));
      const file: MediaFile = { path: cut, relpath: 'DCIM/100/cut-grid.heic', size: 1, mtime: 0, kind: 'photo', fileRowId: 2 };
      const seen: string[] = [];
      const attempt = async (): Promise<void> => {
        for await (const made of builtIn.create('wasm-cut', builtIn.config.parse({})).transform([structuredClone(file)], ctx)) seen.push(made.path!);
      };
      await expect(attempt()).rejects.toThrow(/outside of file bounds|Unexpected end of file/);
      expect(seen).toEqual([cut]);
    });

    it('fails a file that is no picture, in the decoder\'s words', async () => {
      const junk = path.join(dir, 'card', 'junk.heic');
      await writeFile(junk, 'not a picture');
      await expect(derive(junk)).rejects.toThrow('the file is not a HEIC/HEIF file libheif can read');
    });
  });
});

describe.skipIf(!HAS_HEIF)('the HEIC/HEIF transform against the real libheif', { timeout: SLOW }, () => {
  let dir: string;
  let heics: Record<HeicName, string>;
  let ctx: TestExportContext;
  /** The transform as Linux makes it, whatever machine this runs on: these cases are about heif-convert. */
  const withTools = createHeifTransformer({}, 'linux');

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-heif-lane-'));
    heics = await makeHeics(path.join(dir, 'card'));
    ctx = makeTestContext();
  }, SLOW);

  afterAll(async () => {
    await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    await endExiftool();
  });

  /** Runs the transform over one file and returns what it yielded after the original. */
  async function derive(source: string, config: Record<string, unknown> = {}): Promise<Array<Partial<MediaFile>>> {
    const file: MediaFile = { path: source, relpath: `DCIM/100/${path.basename(source)}`, size: (await stat(source)).size, mtime: 0, kind: 'photo', fileRowId: 1 };
    const transformer = withTools.create(`lane-${path.basename(source)}`, withTools.config.parse(config));
    const out: Array<Partial<MediaFile>> = [];
    for await (const made of transformer.transform([structuredClone(file)], ctx)) out.push(made);
    expect(out[0]!.path).toBe(source);
    return out.slice(1);
  }

  const deriveOne = async (name: HeicName, config: Record<string, unknown> = {}): Promise<string> => {
    const made = await derive(heics[name], config);
    expect(made).toHaveLength(1);
    return made[0]!.path!;
  };

  const datesOf = async (file: string) => (await readDates([{ path: file, mtime: 0 }], { clockOffsetMs: 0 }))[0]!;
  const tagsOf = async (file: string, ...args: string[]): Promise<Record<string, unknown>> =>
    (await getExiftool().read(file, { readArgs: ['-n', ...args] })) as unknown as Record<string, unknown>;

  describe('what the JPEG keeps', () => {
    it.each<HeicName>(['plain', 'exifRotated', 'rotated', 'preview', 'icc', 'tenBit', 'collection'])(
      'gives %s one JPEG with the source\'s capture time and camera',
      async (name) => {
        const jpeg = await deriveOne(name);
        expect(path.extname(jpeg)).toBe('.jpg');
        const [source, copy] = [await datesOf(heics[name]), await datesOf(jpeg)];
        expect(source).toMatchObject({ source: 'exif', camera: 'EOS R5', make: 'Canon', taken: { year: 2026, month: 10, day: 23, hour: 14, minute: 5, second: 6 } });
        expect(copy).toEqual(source);
      },
    );

    it('copies the GPS position (south and west, with its Ref letters) and the exposure across', async () => {
      const [source, copy] = [await tagsOf(heics.plain), await tagsOf(await deriveOne('plain'))];
      expect(source).toMatchObject({ ExposureTime: 0.004, FNumber: 2.8, ISO: 400, GPSLatitudeRef: 'S', GPSLongitudeRef: 'W' });
      expect(source.GPSLatitude).toBeCloseTo(LANE_PLACE_SIGNED.latitude, 3);
      expect(copy).toMatchObject({ ExposureTime: 0.004, FNumber: 2.8, ISO: 400, GPSLatitudeRef: 'S', GPSLongitudeRef: 'W' });
      expect(copy.GPSLatitude).toBeCloseTo(LANE_PLACE_SIGNED.latitude, 3);
      expect(copy.GPSLongitude).toBeCloseTo(LANE_PLACE_SIGNED.longitude, 3);
    });

    it('copies the UTC offset, the copyright and the XMP across', async () => {
      const tags = await tagsOf(await deriveOne('plain'));
      expect(tags).toMatchObject({ OffsetTimeOriginal: '+02:00', OffsetTime: '+02:00', Copyright: 'AIM lane', Title: 'Lane scene' });
    });

    it('keeps the ICC profile', async () => {
      const tags = await tagsOf(await deriveOne('icc'));
      expect(tags).toMatchObject({ ProfileClass: 'mntr', ProfileCopyright: 'AIM' });
    });

    it('makes a JPEG with no camera tags from a file that has none', async () => {
      const jpeg = await deriveOne('bare');
      expect(await datesOf(jpeg)).toMatchObject({ source: 'mtime' });
      expect((await tagsOf(jpeg)).Make).toBeUndefined();
      expect(await pictureOf(jpeg)).toEqual(UPRIGHT);
    });

    it('names the derived file after the photo and gives it the jpeg variant', async () => {
      const [made] = await derive(heics.exifRotated);
      expect(path.basename(made!.path!)).toBe('exif-rotated.jpg');
      expect(made!.variant).toBe('jpeg');
    });
  });

  describe('orientation, applied once', () => {
    it('shows a phone portrait (a rotation property and the same turn in EXIF) turned once', async () => {
      const jpeg = await deriveOne('rotated');
      expect((await tagsOf(jpeg)).Orientation).toBe(1);
      expect(await pictureOf(jpeg)).toEqual(TURNED);
    });

    it('is why Orientation is reset: heif-convert turns the pixels and leaves the EXIF turn in, which would turn them again', async () => {
      const direct = path.join(dir, 'direct-rotated.jpg');
      await execFileAsync(await realToolFile('heif-convert'), [heics.rotated, direct]);
      expect((await tagsOf(direct)).Orientation).toBe(8);
      // Turned by the property, then by the EXIF: a half turn from upright, not a quarter.
      expect(await pictureOf(direct)).toEqual({ width: 320, height: 240, quarters: ['green', 'red', 'blue', 'red'] });
    });

    it('shows a file with only an EXIF turn as the HEIF standard does, which ignores it', async () => {
      const jpeg = await deriveOne('exifRotated');
      expect((await tagsOf(jpeg)).Orientation).toBe(1);
      expect(await pictureOf(jpeg)).toEqual(UPRIGHT);
    });

    it('leaves an upright file upright', async () => {
      const jpeg = await deriveOne('plain');
      expect(await pictureOf(jpeg)).toEqual(UPRIGHT);
    });
  });

  describe('files with other parts', () => {
    it('converts the primary image of a file whose preview image is HEVC too', async () => {
      const { stdout } = await execFileAsync(await realToolFile('heif-info'), [heics.preview]);
      expect(stdout).toContain('thumbnail: 128x96');
      expect(await pictureOf(await deriveOne('preview'))).toEqual(UPRIGHT);
    });

    it('makes one JPEG of a file with two images', async () => {
      const { stdout } = await execFileAsync(await realToolFile('heif-info'), [heics.collection]);
      expect(stdout.match(/^image: /gm)).toHaveLength(2);
      const [made] = await derive(heics.collection);
      expect(await pictureOf(made!.path!)).toEqual(UPRIGHT);
      expect(await readdir(path.dirname(made!.path!))).toEqual(['collection.jpg']);
    });

    it('accepts the lowest and the highest quality', async () => {
      for (const quality of [1, 100]) {
        const jpeg = await deriveOne('plain', { quality });
        expect((await pictureOf(jpeg)).width).toBe(320);
      }
    });
  });

  describe('10-bit files', () => {
    it('makes the fixtures 10-bit and tags them', async () => {
      const tags = await Promise.all((['tenBit', 'pq', 'hlg'] as const).map((name) => tagsOf(heics[name], '-BitDepthLuma', '-TransferCharacteristics')));
      expect(tags.map((t) => [t.BitDepthLuma, t.TransferCharacteristics])).toEqual([
        [10, 13],
        [10, 16],
        [10, 18],
      ]);
    });

    it('converts a 10-bit SDR file to an 8-bit JPEG', async () => {
      const jpeg = await deriveOne('tenBit');
      expect(await pictureOf(jpeg)).toEqual(UPRIGHT);
      expect((await tagsOf(jpeg, '-BitsPerSample')).BitsPerSample).toBe(8);
    });

    it('is why PQ and HLG pass through: heif-convert gives both the same pixels, with no tone curve applied', async () => {
      const [pq, hlg] = [path.join(dir, 'direct-pq.jpg'), path.join(dir, 'direct-hlg.jpg')];
      await Promise.all([execFileAsync(await realToolFile('heif-convert'), [heics.pq, pq]), execFileAsync(await realToolFile('heif-convert'), [heics.hlg, hlg])]);
      const raw = async (file: string) => (await sharp(file).raw().toBuffer()).toString('base64');
      expect(await raw(pq)).toBe(await raw(hlg));
    });

    it.each<HeicName>(['pq', 'hlg'])('passes the %s file through: the original only, one log line', async (name) => {
      const before = ctx.logs.length;
      expect(await derive(heics[name])).toEqual([]);
      expect(ctx.logs.slice(before)).toEqual([expect.stringContaining('10-bit HDR HEIF (PQ or HLG) passes through unconverted')]);
    });
  });

  describe('the owner\'s own files', () => {
    it.skipIf(!existsSync(path.join(OWNER_DIR, OWNER_FILES[0])))('converts the phone HEIC with its capture time and camera', async () => {
      const source = path.join(OWNER_DIR, OWNER_FILES[0]);
      const made = await derive(source);
      expect(made).toHaveLength(1);
      expect(await datesOf(made[0]!.path!)).toEqual(await datesOf(source));
      expect((await tagsOf(made[0]!.path!)).Orientation).not.toBe(6);
    });

    it.skipIf(!existsSync(path.join(OWNER_DIR, OWNER_FILES[1])))('converts or passes through the camera HIF, with its capture time when converted', async () => {
      const source = path.join(OWNER_DIR, OWNER_FILES[1]);
      const made = await derive(source);
      expect(made.length).toBeLessThanOrEqual(1);
      for (const jpeg of made) expect(await datesOf(jpeg.path!)).toEqual(await datesOf(source));
    });
  });
});

/**
 * The built-in decoder against libheif's own tools, over the files heif-enc makes (the only place a 10-bit file exists): the same
 * pixels, to a tolerance. Both are libheif (the tools are the image's Debian package, which is what the Linux product runs: `toolsDecoder`
 * in heif.ts; the built-in one the `libheif-js` build), both write a JPEG at quality 90, so what differs is the libjpeg encoder and the
 * libheif and libde265 versions. For the files heif-enc makes (and the 10-bit one) the mean absolute difference over a 320x240 scene of
 * flat colours stays under 2 of 255, and the middle of each quarter within 8 per channel. The grid cases below hold the built-in decoder
 * to the SOURCE picture with their own limits (a mean under 1.5 and a quarter under 2) and record how far the tools are from it.
 */
describe.skipIf(!HAS_HEIF)('the built-in decoder against heif-convert, picture for picture', { timeout: SLOW }, () => {
  let dir: string;
  let heics: Record<HeicName, string>;
  let ctx: TestExportContext;
  const MEAN_LIMIT = 2;
  const QUARTER_LIMIT = 8;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-heif-cross-'));
    heics = await makeHeics(path.join(dir, 'card'));
    ctx = makeTestContext();
  }, SLOW);

  afterAll(async () => {
    await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    await endExiftool();
  });

  /** Both decoders over `source`: the paths of the two JPEGs. */
  async function decodeBoth(label: string, source: string): Promise<{ viaTools: string; viaWasm: string }> {
    const file: MediaFile = { path: source, relpath: `DCIM/100/${path.basename(source)}`, size: (await stat(source)).size, mtime: 0, kind: 'photo', fileRowId: 1 };
    const [viaTools, viaWasm] = [path.join(dir, `${label}-tools.jpg`), path.join(dir, `${label}-wasm.jpg`)];
    const notes = { quality: 90, say: () => undefined };
    await Promise.all([toolsDecoder.toJpeg(file, viaTools, ctx, notes), createWasmDecoder().toJpeg(file, viaWasm, ctx, notes)]);
    return { viaTools, viaWasm };
  }

  /** The largest difference, over the three channels, between the mean colours of the middle of each quarter. */
  const worstQuarterOf = (difference: PixelDifference): number =>
    Math.max(...difference.quarters.a.flatMap((q, i) => q.map((v, c) => Math.abs(v - difference.quarters.b[i]![c]!))));

  /** Both decoders over `source`; the two JPEGs' difference. */
  async function compare(label: string, source: string): Promise<void> {
    const { viaTools, viaWasm } = await decodeBoth(label, source);
    const difference = await pixelDifference(viaTools, viaWasm);
    const worstQuarter = worstQuarterOf(difference);
    console.info(`built-in decoder vs heif-convert, ${label}: ${difference.width}x${difference.height}, mean difference ${difference.mean.toFixed(2)}, worst quarter difference ${worstQuarter.toFixed(1)}`);
    expect(difference.mean, `${label}: mean difference`).toBeLessThan(MEAN_LIMIT);
    expect(worstQuarter, `${label}: worst quarter difference`).toBeLessThan(QUARTER_LIMIT);
  }

  /** A grid the Windows encoder wrote, judged against the SOURCE picture the encoder was given: each decoder alone, and the two together. */
  async function againstSource(label: string, source: string) {
    const { viaTools, viaWasm } = await decodeBoth(label, source);
    const truth = path.join(dir, `${label}-source.png`);
    await writeSceneSource(truth, { width: 2048, height: 1536 });
    const [wasm, tools, between] = [await pixelDifference(viaWasm, truth), await pixelDifference(viaTools, truth), await pixelDifference(viaTools, viaWasm)];
    const [wasmQuarter, toolsQuarter, betweenQuarter] = [worstQuarterOf(wasm), worstQuarterOf(tools), worstQuarterOf(between)];
    const line = (who: string, d: PixelDifference, q: number): string => `${who}: mean difference ${d.mean.toFixed(2)}, worst quarter ${q.toFixed(1)}`;
    console.info(
      `grid ${label} (${wasm.width}x${wasm.height}) vs the source picture: ${line('built-in decoder', wasm, wasmQuarter)}; ${line('heif-convert', tools, toolsQuarter)}; ${line('the two together', between, betweenQuarter)}`,
    );
    return { wasm, wasmQuarter, tools, toolsQuarter, between };
  }

  it.each<HeicName>(['plain', 'exifRotated', 'rotated', 'preview', 'icc', 'collection', 'bare'])('makes the picture heif-convert makes of %s', async (name) => {
    await compare(name, heics[name]);
  });

  // THE ONLY PROOF that the built-in decoder's 10-bit pictures are right (no encoder on Windows makes one): do not skip, weaken or remove this
  // case unless heif-wasm.ts refuses bit depths above 8 instead. heif-wasm.ts says why, and "the 10-bit evidence" in heif-wasm.test.ts fails if it goes.
  it('makes the picture heif-convert makes of a 10-bit file (the one a 10-bit decode is judged by)', async () => {
    await compare('tenBit', heics.tenBit);
  });

  // THE GRID (the shape of a phone photo; the colour description is on the grid item and not on the tiles). Measured in the Linux lane on the
  // first run of this case: heif-convert (Debian's libheif 1.15.1) and the built-in decoder (libheif 1.23.5) differed by a mean of 12.33 and a
  // worst quarter of 30.0. On the same file on Windows the built-in decoder is within 1 of the source picture (mean 0.72) while Windows' own
  // decoder (WIC) is off by 12.06, like heif-convert. Cause (the numbers agree, the libheif source was not read): heif-convert ignores the grid
  // item's colour description and converts YCbCr with libheif's default (BT.601, full range); the built-in decoder reading the same file without
  // that description (the committed scene-grid.heic has none: heif-wasm.test.ts, "would catch a wrong colour matrix", asserts it is over 8 from the
  // source, and it was 12.33 when measured) is as far from the right picture as heif-convert is here: the two gaps are equal. In THIS lane the
  // made file's grid item gets its description from the fixtures' patch (test/helpers/heic-fixtures.ts, `grid`: an nclx box added to
  // scene-grid.heic), not from the encoder. See libheif issue #1417 (named by the final review for this behaviour; not read from here). So the
  // built-in decoder is the one that is right and heif-convert 1.15.1 gives wrong colours for such a file: a finding about the Linux transform
  // (`toolsDecoder` in heif.ts, the Linux product path), not fixed here. These cases hold the built-in decoder to the SOURCE and record
  // heif-convert's measured behaviour, so a Debian libheif that fixes it fails the second case loudly and is noticed.
  it('makes a grid of tiles the colours of its source picture, the built-in decoder to within 1.5 of 255 (the same file Windows itself and heif-convert get wrong)', async () => {
    const { wasm, wasmQuarter } = await againstSource('grid', await makeWicHeic(path.join(dir, 'card'), 'grid'));
    expect(wasm.mean, 'built-in decoder: mean difference from the source').toBeLessThan(1.5);
    expect(wasmQuarter, 'built-in decoder: worst quarter difference from the source').toBeLessThan(2);
  });

  it('records what heif-convert 1.15.1 does with that grid: it ignores the colour description of the grid item, so its picture is far from the source', async () => {
    const { tools, toolsQuarter, between } = await againstSource('grid-measured', await makeWicHeic(path.join(dir, 'card'), 'grid'));
    // Measured: about 12 from the source (mean) and about 30 in the worst quarter. If a newer Debian libheif reads the description, these fall under 2
    // and this case fails: then heif-convert agrees with the built-in decoder, the finding is closed, and this case becomes a plain comparison.
    expect(tools.mean, 'heif-convert: mean difference from the source').toBeGreaterThan(8);
    expect(toolsQuarter, 'heif-convert: worst quarter difference from the source').toBeGreaterThan(15);
    expect(between.mean, 'the two decoders: mean difference').toBeGreaterThan(8);
  });

  it('measures the same grid with the colour description on each tile instead (numbers printed; the built-in decoder is held to the source)', async () => {
    const { wasm, wasmQuarter } = await againstSource('grid-tile-colour', await makeWicHeic(path.join(dir, 'card'), 'gridTileColour'));
    expect(wasm.mean, 'built-in decoder: mean difference from the source').toBeLessThan(1.5);
    expect(wasmQuarter, 'built-in decoder: worst quarter difference from the source').toBeLessThan(2);
  });

  it.each([
    ['mirrored-top-bottom', 0],
    ['mirrored-left-right', 1],
  ] as const)('turns a %s file the way heif-convert does', async (label, axis) => {
    const file = path.join(dir, 'card', `${label}.heic`);
    await writeFile(file, withProperty(await readFile(heics.plain), imirProperty(axis), true));
    await compare(label, file);
  });
});
