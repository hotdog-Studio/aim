import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { LANE_PLACE_SIGNED, makeHeics } from '../../../../test/helpers/transform-media.ts';
import type { HeicName } from '../../../../test/helpers/transform-media.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { endExiftool, getExiftool, readDates } from '../dates.ts';
import { commandExists } from '../sys.ts';
import { heifTransformer } from './heif.ts';

/**
 * The HEIC/HEIF transform against the real heif-convert and heif-enc (libheif-examples), over files the lane makes (R534,
 * R535). It runs where the tools are (preflight:linux installs them and fails loudly without them) and is skipped on a box
 * without them.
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

describe.skipIf(!HAS_HEIF)('the HEIC/HEIF transform against the real libheif', { timeout: SLOW }, () => {
  let dir: string;
  let heics: Record<HeicName, string>;
  let ctx: TestExportContext;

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
    const transformer = heifTransformer.create(`lane-${path.basename(source)}`, heifTransformer.config.parse(config));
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
      await execFileAsync('heif-convert', [heics.rotated, direct]);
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
      const { stdout } = await execFileAsync('heif-info', [heics.preview]);
      expect(stdout).toContain('thumbnail: 128x96');
      expect(await pictureOf(await deriveOne('preview'))).toEqual(UPRIGHT);
    });

    it('makes one JPEG of a file with two images', async () => {
      const { stdout } = await execFileAsync('heif-info', [heics.collection]);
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
      await Promise.all([execFileAsync('heif-convert', [heics.pq, pq]), execFileAsync('heif-convert', [heics.hlg, hlg])]);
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
