import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { HEIC_FIXTURE_DIR, makeWicHeics } from '../../../../test/helpers/heic-fixtures.ts';
import type { WicHeicName } from '../../../../test/helpers/heic-fixtures.ts';
import { nclxProperty, withProperty } from '../../../../test/helpers/heic-patch.ts';
import { HLG_COLOUR, LANE_PLACE_SIGNED, makeHeics, PQ_COLOUR } from '../../../../test/helpers/transform-media.ts';
import type { HeicName } from '../../../../test/helpers/transform-media.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { pixelDifference, writeSceneSource } from '../../test/helpers/heic-picture.ts';
import type { PixelDifference } from '../../test/helpers/heic-picture.ts';
import { endExiftool, getExiftool, readDates } from '../dates.ts';
import { commandExists } from '../sys.ts';
import { createHeifTransformer } from './heif.ts';
import { createWasmDecoder } from './heif-decode.ts';

/**
 * The HEIC/HEIF transform, which decodes with the built-in decoder (libheif as WebAssembly) on every platform (D114). First over real HEVC
 * files that are committed (test/fixtures/heic), on every machine: this is what the whole product runs. Then over files the lane makes with
 * heif-enc (libheif-examples, which the lane image still installs for this one purpose and which has no Windows build): the only place a
 * 10-bit file exists, so the only proof of the built-in decoder's 10-bit pictures (R534, R535). The decoder's own pictures are judged
 * against the known source picture (heif-wasm.test.ts holds the grid and rotation cases); no libheif program is the judge.
 */
const HAS_HEIF = await commandExists('heif-enc');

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
 * The transform as the product makes it: the built-in decoder in a child of AIM's own Node, over files the Windows HEIF encoder wrote,
 * with the real exiftool, on every machine. What only a 10-bit encoder can make is held further down.
 */
describe('the HEIC/HEIF transform with the built-in decoder, over real HEVC files', { timeout: SLOW }, () => {
  let dir: string;
  let heics: Record<WicHeicName, string>;
  let ctx: TestExportContext;
  const builtIn = createHeifTransformer();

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
    }, 30_000); // the real HEIF decoder and libvips under the lane's load (2.3 s measured)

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
    }, 15_000); // the real HEIF decoder and libvips under the lane's load (0.8 s measured)

    it('keeps the ICC profile', async () => {
      expect(await tagsOf(await deriveOne('icc'))).toMatchObject({ ProfileClass: 'mntr', ProfileCopyright: 'AIM' });
    }, 15_000); // the real HEIF decoder and libvips under the lane's load (0.6 s measured)

    it('makes a JPEG with no camera tags from a file that has none', async () => {
      const jpeg = await deriveOne('bare');
      expect(await datesOf(jpeg)).toMatchObject({ source: 'mtime' });
      expect((await tagsOf(jpeg)).Make).toBeUndefined();
      expect(await pictureOf(jpeg)).toEqual(UPRIGHT);
    }, 15_000); // the real HEIF decoder and libvips under the lane's load (0.7 s measured)

    it('leaves no .part and no scratch file beside the JPEG', async () => {
      const jpeg = await deriveOne('collection');
      expect(await readdir(path.dirname(jpeg))).toEqual(['collection.jpg']);
    }, 15_000); // the real HEIF decoder and libvips under the lane's load (0.6 s measured)
  });

  describe('orientation, applied once', () => {
    it('shows a rotation property turned once, and says the pixels are upright', async () => {
      const jpeg = await deriveOne('rotated');
      expect((await tagsOf(jpeg)).Orientation).toBe(1);
      expect(await pictureOf(jpeg)).toEqual(TURNED);
    }, 15_000); // the real HEIF decoder and libvips under the lane's load (0.7 s measured)

    it('shows a file with only an EXIF turn as the HEIF standard does, which ignores it', async () => {
      const jpeg = await deriveOne('exifRotated');
      expect((await tagsOf(heics.exifRotated)).Orientation).toBe(6);
      expect((await tagsOf(jpeg)).Orientation).toBe(1);
      expect(await pictureOf(jpeg)).toEqual(UPRIGHT);
    }, 15_000); // the real HEIF decoder and libvips under the lane's load (0.9 s measured)

    it('leaves an upright file upright, a grid of tiles too', async () => {
      expect(await pictureOf(await deriveOne('plain'))).toEqual(UPRIGHT);
      expect(await pictureOf(await deriveOne('grid'))).toEqual({ width: 2048, height: 1536, quarters: UPRIGHT.quarters });
    }, 15_000); // the real HEIF decoder and libvips under the lane's load (1.4 s measured)
  });

  describe('files with other parts', () => {
    it('converts the primary image of a file with two images, and logs it once', async () => {
      const before = ctx.logs.length;
      expect(await pictureOf(await deriveOne('collection'))).toEqual(UPRIGHT);
      expect(ctx.logs.slice(before)).toEqual([expect.stringContaining('holds 2 images; converting the primary one (1)')]);
    }, 15_000); // the real HEIF decoder and libvips under the lane's load (0.7 s measured)

    it('accepts the lowest and the highest quality', async () => {
      for (const quality of [1, 100]) expect((await pictureOf(await deriveOne('plain', { quality }))).width).toBe(320);
    }, 20_000); // two real HEIF decodes under the lane's load (1.5 s measured)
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
    }, 15_000); // the real HEIF decoder under the lane's load (0.6 s measured)

    it('fails a file that is no picture, in the decoder\'s words', async () => {
      const junk = path.join(dir, 'card', 'junk.heic');
      await writeFile(junk, 'not a picture');
      await expect(derive(junk)).rejects.toThrow('the file is not a HEIC/HEIF file libheif can read');
    }, 15_000); // the real HEIF decoder under the lane's load (0.7 s measured)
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
 * The same transform over the files heif-enc makes (the lane image's own tool; it has no Windows build, so a machine without it skips this
 * block). It is the only place a 10-bit file exists, so its 10-bit case is the only evidence for the built-in decoder's 10-bit pictures:
 * do not skip, weaken or remove it unless heif-wasm.ts refuses bit depths above 8 instead (heif-wasm.ts says why, and "the 10-bit
 * evidence" in heif-wasm.test.ts fails if it goes).
 */
describe.skipIf(!HAS_HEIF)('the HEIC/HEIF transform over files heif-enc makes', { timeout: SLOW }, () => {
  let dir: string;
  let heics: Record<HeicName, string>;
  let ctx: TestExportContext;
  const transform = createHeifTransformer();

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
    const transformer = transform.create(`lane-${path.basename(source)}`, transform.config.parse(config));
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
      expect(await pictureOf(await deriveOne('preview'))).toEqual(UPRIGHT);
    });

    it('makes one JPEG of a file with two images, and logs it once', async () => {
      const before = ctx.logs.length;
      const [made] = await derive(heics.collection);
      expect(await pictureOf(made!.path!)).toEqual(UPRIGHT);
      expect(await readdir(path.dirname(made!.path!))).toEqual(['collection.jpg']);
      expect(ctx.logs.slice(before)).toEqual([expect.stringContaining('holds 2 images; converting the primary one (1)')]);
    });

    it('accepts the lowest and the highest quality', async () => {
      for (const quality of [1, 100]) {
        const jpeg = await deriveOne('plain', { quality });
        expect((await pictureOf(jpeg)).width).toBe(320);
      }
    });
  });

  describe('10-bit files', () => {
    /** The largest difference, over the three channels, between the mean colours of the middle of each quarter. */
    const worstQuarterOf = (difference: PixelDifference): number =>
      Math.max(...difference.quarters.a.flatMap((q, i) => q.map((v, c) => Math.abs(v - difference.quarters.b[i]![c]!))));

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

    // THE ONLY PROOF that the built-in decoder's 10-bit pictures are right (no encoder on Windows makes one; heif-convert, which this was
    // once held against, is no longer in the product): the 10-bit file was encoded from the known scene (a 16-bit PNG), so the JPEG is
    // judged against that scene. Measured in the Linux lane (Debian bookworm, libheif-js 1.23.5) on 2026-11-18: mean difference 1.12 of 255 and
    // the worst quarter 1.0. The limits keep about twice that for the encoders' noise (mean 2.5, quarter 3) and stay under what a wrong colour
    // matrix costs on these saturated colours (5 to 30 in a quarter, R1135's measurement), or a decode that drops or mis-scales the extra bits (tens).
    it('makes the picture of the known scene of a 10-bit file (the one a 10-bit decode is judged by)', async () => {
      const jpeg = await deriveOne('tenBit');
      const truth = path.join(dir, 'ten-bit-source.png');
      await writeSceneSource(truth, { width: 320, height: 240 });
      const difference = await pixelDifference(jpeg, truth);
      const worstQuarter = worstQuarterOf(difference);
      console.info(`built-in decoder vs the source picture, 10-bit: ${difference.width}x${difference.height}, mean difference ${difference.mean.toFixed(2)}, worst quarter difference ${worstQuarter.toFixed(1)}`);
      expect(difference.mean, '10-bit: mean difference from the source').toBeLessThan(2.5);
      expect(worstQuarter, '10-bit: worst quarter difference from the source').toBeLessThan(3);
    });

    it('is why PQ and HLG pass through: the built-in decoder gives both the same pixels, with no tone curve applied', async () => {
      const [pq, hlg] = [path.join(dir, 'direct-pq.jpg'), path.join(dir, 'direct-hlg.jpg')];
      const notes = { quality: 90, say: () => undefined };
      const decoder = createWasmDecoder();
      const fileOf = async (source: string): Promise<MediaFile> => ({ path: source, relpath: `DCIM/100/${path.basename(source)}`, size: (await stat(source)).size, mtime: 0, kind: 'photo', fileRowId: 1 });
      await Promise.all([decoder.toJpeg(await fileOf(heics.pq), pq, ctx, notes), decoder.toJpeg(await fileOf(heics.hlg), hlg, ctx, notes)]);
      const raw = async (jpeg: string) => (await sharp(jpeg).raw().toBuffer()).toString('base64');
      expect(await raw(pq)).toBe(await raw(hlg));
    });

    it.each<HeicName>(['pq', 'hlg'])('passes the %s file through: the original only, one log line', async (name) => {
      const before = ctx.logs.length;
      expect(await derive(heics[name])).toEqual([]);
      expect(ctx.logs.slice(before)).toEqual([expect.stringContaining('10-bit HDR HEIF (PQ or HLG) passes through unconverted')]);
    });
  });
});
