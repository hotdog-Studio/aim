import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MediaFile, Transformer } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { makerNoteJpeg, p3Jpeg, PHONE_TAGS, PLACE_KEYS, png, quadrantJpeg, srgbJpeg, tagsOf, writeTags } from '../../test/helpers/share-fixtures.ts';
import { endExiftool } from '../dates.ts';
import { createShareTransformer, isTakenFormat, reasonKey, shareCopyArgs, ShareConfigSchema, shareTransformer } from './share.ts';
import { derivedPath } from './paths.ts';

let dir: string;
let ctx: TestExportContext;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-share-'));
  ctx = makeTestContext();
});

afterEach(async () => {
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

afterAll(async () => {
  await endExiftool();
});

/** A photo file on a pretend card; `data` is written as it is. */
async function photoAt(relpath: string, data: Buffer | string, extra: Partial<MediaFile> = {}): Promise<MediaFile> {
  const file = path.join(dir, 'card', ...relpath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
  return { path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: 1, ...extra };
}

function share(config: Record<string, unknown> = {}, instance = 'share-1'): Transformer {
  return shareTransformer.create(instance, ShareConfigSchema.parse(config));
}

async function run(transformer: Transformer, file: MediaFile): Promise<Array<Partial<MediaFile>>> {
  const out: Array<Partial<MediaFile>> = [];
  for await (const made of transformer.transform([structuredClone(file)], ctx)) out.push(made);
  return out;
}

/** The share copy of `file` (the second thing yielded; the first is the original). */
async function copyOf(file: MediaFile, config: Record<string, unknown> = {}): Promise<Partial<MediaFile>> {
  const out = await run(share(config), file);
  expect(out).toHaveLength(2);
  return out[1]!;
}

/** The names of the tags under the given group prefixes. */
const tagNames = (tags: Record<string, unknown>, ...groups: string[]): string[] =>
  Object.keys(tags).filter((key) => groups.some((g) => key.startsWith(`${g}:`)));

/** Keys of `tags` that name a place, under any group (the composite GPS values excluded: they are derived on reading). */
const placeKeysOf = (tags: Record<string, unknown>): string[] =>
  Object.keys(tags).filter((k) => /:(GPS|City|State|Province|Country|Location|ContentLocation|Sub-location)/i.test(k) && !k.startsWith('Composite:'));

/** The photo with the phone's tags, then the copy of it. */
async function phonePhoto(image: Buffer, relpath = 'DCIM/100APPLE/IMG_0001.JPG'): Promise<MediaFile> {
  const file = await photoAt(relpath, image);
  await writeTags(file.path, PHONE_TAGS);
  return { ...file, size: (await stat(file.path)).size };
}

/** Where the red block of an image is, by looking at its four corners. */
async function redCorner(file: string): Promise<string> {
  const { data, info } = await sharp(await readFile(file)).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number): boolean => {
    const i = (y * info.width + x) * info.channels;
    return data[i]! > 200 && data[i + 2]! < 80;
  };
  const [w, h] = [info.width - 3, info.height - 3];
  const corners = { 'top-left': at(2, 2), 'top-right': at(w, 2), 'bottom-left': at(2, h), 'bottom-right': at(w, h) };
  return Object.entries(corners).find(([, red]) => red)?.[0] ?? 'none';
}

describe('the config', () => {
  it('defaults to the brief: 2048 px, quality 85, location removed, the rest kept', () => {
    expect(ShareConfigSchema.parse({})).toEqual({ long_edge: 2048, quality: 85, remove_location: true, remove_all_metadata: false });
  });

  it('refuses a long edge under 320, a quality outside 1 to 100 and a fraction', () => {
    expect(ShareConfigSchema.safeParse({ long_edge: 319 }).success).toBe(false);
    expect(ShareConfigSchema.safeParse({ long_edge: 2048.5 }).success).toBe(false);
    expect(ShareConfigSchema.safeParse({ quality: 0 }).success).toBe(false);
    expect(ShareConfigSchema.safeParse({ quality: 101 }).success).toBe(false);
    expect(ShareConfigSchema.safeParse({ long_edge: 320, quality: 100 }).success).toBe(true);
  });

  it('describes every setting for the settings form', () => {
    const shape = ShareConfigSchema.toJSONSchema() as { properties: Record<string, { title?: string; description?: string }> };
    for (const key of ['long_edge', 'quality', 'remove_location', 'remove_all_metadata']) {
      expect(shape.properties[key]?.title, key).toBeTruthy();
      expect(shape.properties[key]?.description, key).toBeTruthy();
    }
  });
});

describe('shareCopyArgs', () => {
  it('copies everything from the source but the profile, the embedded images and the size and turn it had', () => {
    const args = shareCopyArgs('/card/IMG.JPG', false);
    expect(args.slice(0, 3)).toEqual(['-TagsFromFile', '/card/IMG.JPG', '-all:all']);
    expect(args.slice(-3)).toEqual(['-Orientation#=1', '-ColorSpace#=1', '-overwrite_original']);
    const excluded = args.flatMap((a, i) => (args[i - 1] === '-x' ? [a] : []));
    for (const tag of ['ICC_Profile', 'ThumbnailImage', 'PreviewImage', 'ExifImageWidth', 'ExifImageHeight']) {
      expect(excluded).toContain(tag);
    }
    expect(excluded.some((t) => t.includes('GPS'))).toBe(false);
  });

  it('with remove_location also excludes the GPS tags and the place names of IPTC and XMP, by bare name', () => {
    const excluded = shareCopyArgs('/card/IMG.JPG', true).flatMap((a, i, all) => (all[i - 1] === '-x' ? [a] : []));
    for (const tag of ['GPS*', 'Location*', 'ContentLocation*', 'City', 'State', 'Country', 'Country-PrimaryLocationName', 'Sub-location', 'MakerNotes']) {
      expect(excluded).toContain(tag);
    }
  });

  it('copies the maker notes only when the place is kept', () => {
    const excluded = (removeLocation: boolean): string[] =>
      shareCopyArgs('/card/IMG.JPG', removeLocation).flatMap((a, i, all) => (all[i - 1] === '-x' ? [a] : []));
    expect(excluded(true)).toContain('MakerNotes');
    expect(excluded(false)).not.toContain('MakerNotes');
  });
});

describe('isTakenFormat', () => {
  it('takes what sharp decodes: JPEG, PNG, WebP, TIFF and AVIF', () => {
    for (const format of ['jpeg', 'png', 'webp', 'tiff']) expect(isTakenFormat({ format })).toBe(true);
    expect(isTakenFormat({ format: 'heif', compression: 'av1' })).toBe(true);
  });

  it('leaves HEIC (HEVC), GIF, SVG and anything unknown', () => {
    expect(isTakenFormat({ format: 'heif', compression: 'hevc' })).toBe(false);
    expect(isTakenFormat({ format: 'heif' })).toBe(false);
    for (const format of ['gif', 'svg', 'pdf', 'raw', undefined]) expect(isTakenFormat({ format })).toBe(false);
  });
});

describe('a Display P3 photo from a phone', () => {
  it('comes out sRGB, its pixels converted, with no place and its capture time and camera kept', async () => {
    const file = await phonePhoto(await p3Jpeg());
    expect(String((await tagsOf(file.path))['ICC_Profile:ProfileDescription'])).toMatch(/p3/i);
    const made = await copyOf(file);
    expect(made.variant).toBe('share');
    expect(made.path).not.toBe(file.path);

    const meta = await sharp(await readFile(made.path!)).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.space).toBe('srgb');
    expect(meta.icc).toBeDefined();
    const tags = await tagsOf(made.path!);
    expect(String(tags['ICC_Profile:ProfileDescription'])).toMatch(/srgb/i);
    expect(String(tags['ICC_Profile:ProfileDescription'])).not.toMatch(/p3/i);

    // The green P3 value (40, 200, 60) is outside sRGB's gamut-equivalent: converted it must differ from the raw P3 numbers.
    const { data } = await sharp(await readFile(made.path!)).extract({ left: 300, top: 200, width: 2, height: 2 }).raw().toBuffer({ resolveWithObject: true });
    expect(Math.abs(data[0]! - 40) + Math.abs(data[1]! - 200) + Math.abs(data[2]! - 60)).toBeGreaterThan(20);

    expect(tagNames(tags, 'GPS')).toEqual([]);
    expect(Object.keys(tags).filter((k) => /gps/i.test(k))).toEqual([]);
    expect(tags['ExifIFD:DateTimeOriginal']).toBe('2026:03:14 09:26:53');
    expect(tags['IFD0:Make']).toBe('Acme');
    expect(tags['IFD0:Model']).toBe('Pocket 9');
    expect(tags['IFD0:Artist']).toBe('Ada Photographer');
    expect(tags['IFD0:Copyright']).toBe('2026 Ada Photographer');
    expect(tags['ExifIFD:OffsetTimeOriginal']).toBe('+01:00');
  }, 20_000); // real exiftool and libvips under the lane's load (1.9 s measured)

  it('loses the place from the XMP and the IPTC too, and keeps the rest of them', async () => {
    const file = await phonePhoto(await p3Jpeg());
    const tags = await tagsOf((await copyOf(file)).path!);
    // Every place tag the fixture writes is gone, whatever its group, and so is anything else that names a place.
    expect(PLACE_KEYS.filter((k) => tags[k] !== undefined)).toEqual([]);
    expect(placeKeysOf(tags)).toEqual([]);
    expect(tags['IPTC:Keywords']).toBe('holiday');
    expect(tags['XMP-dc:Subject']).toBe('holiday');
  });

  it('keeps every one of those place tags when remove_location is off', async () => {
    const file = await phonePhoto(await p3Jpeg());
    const source = await tagsOf(file.path);
    expect(PLACE_KEYS.filter((k) => source[k] === undefined)).toEqual([]);
    const tags = await tagsOf((await copyOf(file, { remove_location: false })).path!);
    expect(PLACE_KEYS.filter((k) => tags[k] === undefined)).toEqual([]);
    expect(tags['GPS:GPSLatitude']).toBeCloseTo(51.5074, 3);
    expect(tags['GPS:GPSLongitude']).toBeCloseTo(0.1278, 3);
    expect(tags['GPS:GPSLongitudeRef']).toBe('W');
    expect(tags['IPTC:ContentLocationName']).toBe('Louvre');
    expect(tags['IPTC:City']).toBe('London');
    expect(tags['XMP-photoshop:City']).toBe('London');
  });

  it('drops the maker note (Panasonic keeps City, State, Country and Landmark there) unless remove_location is off', async () => {
    const file = await photoAt('DCIM/P1000001.JPG', await makerNoteJpeg());
    expect(Object.keys(await tagsOf(file.path)).filter((k) => k.startsWith('Panasonic:')).length).toBeGreaterThan(3);
    const removed = await tagsOf((await copyOf(file)).path!);
    expect(Object.keys(removed).filter((k) => k.startsWith('Panasonic:') || k.startsWith('MakerNotes:'))).toEqual([]);
    expect(removed['IFD0:Make']).toBe('Panasonic');
    const kept = await tagsOf((await copyOf(file, { remove_location: false })).path!);
    expect(kept['Panasonic:City']).toBe('Rio');
  });

  it('drops a position a maker keeps in its own XMP namespace (a DJI drone’s GpsLatitude) unless remove_location is off (ledger 276)', async () => {
    const file = await photoAt('DCIM/DJI_0001.JPG', await srgbJpeg());
    // Vendor namespaces are covered by the bare `GPS*` name, whatever the group; QuickTime's `GPSCoordinates` is too, but exiftool
    // cannot write a QuickTime tag into a still, so a video's place is not reachable by this transform in the first place.
    await writeTags(file.path, ['-XMP-drone-dji:GpsLatitude=+51.5', '-XMP-drone-dji:GpsLongtitude=-0.1']);
    expect(Object.keys(await tagsOf(file.path)).filter((k) => k.startsWith('XMP-drone-dji:'))).toHaveLength(2);
    const removed = await tagsOf((await copyOf(file)).path!);
    expect(Object.keys(removed).filter((k) => /drone-dji|GPS/i.test(k))).toEqual([]);
    const kept = await tagsOf((await copyOf(file, { remove_location: false })).path!);
    expect(Object.keys(kept).filter((k) => k.startsWith('XMP-drone-dji:'))).toHaveLength(2);
  });

  it('leaves the original untouched', async () => {
    const file = await phonePhoto(await p3Jpeg());
    const before = await readFile(file.path);
    await copyOf(file);
    expect((await readFile(file.path)).equals(before)).toBe(true);
    expect((await tagsOf(file.path))['GPS:GPSLatitude']).toBeCloseTo(51.5074, 3);
  });

  it('gives the copy no stale size or thumbnail of the original, and says sRGB', async () => {
    const file = await phonePhoto(await p3Jpeg());
    const tags = await tagsOf((await copyOf(file, { long_edge: 320 })).path!);
    expect(tags['ExifIFD:ExifImageWidth']).toBeUndefined();
    expect(tags['ExifIFD:ExifImageHeight']).toBeUndefined();
    expect(tags['IFD1:ThumbnailImage']).toBeUndefined();
    expect(tags['ExifIFD:ColorSpace']).toBe(1);
  });
});

describe('remove_all_metadata', () => {
  it('leaves no EXIF, XMP, IPTC or maker data, only the sRGB profile', async () => {
    const file = await phonePhoto(await p3Jpeg());
    const made = await copyOf(file, { remove_all_metadata: true });
    const tags = await tagsOf(made.path!);
    expect(tagNames(tags, 'IFD0', 'IFD1', 'ExifIFD', 'GPS', 'InteropIFD', 'MakerNotes', 'XMP-dc', 'XMP-exif', 'XMP-photoshop', 'IPTC', 'Photoshop')).toEqual([]);
    expect(Object.keys(tags).filter((k) => k.startsWith('XMP'))).toEqual([]);
    expect(String(tags['ICC_Profile:ProfileDescription'])).toMatch(/srgb/i);
    expect((await sharp(await readFile(made.path!)).metadata()).exif).toBeUndefined();
  });

  it('still turns a portrait photo upright (the pixels carry the turn once the tag is gone)', async () => {
    const file = await photoAt('DCIM/IMG_0002.JPG', await quadrantJpeg());
    await writeTags(file.path, ['-Orientation#=6']);
    const made = await copyOf(file, { remove_all_metadata: true });
    const meta = await sharp(await readFile(made.path!)).metadata();
    expect([meta.width, meta.height]).toEqual([300, 400]);
    expect(await redCorner(made.path!)).toBe('top-right');
    expect(Object.keys(await tagsOf(made.path!)).filter((k) => k.endsWith(':Orientation'))).toEqual([]);
  });
});

describe('the location-removed marker (C4-03, D17)', () => {
  it('marks the copy when the place was removed, so the metadata stamp does not put a track position back', async () => {
    const file = await phonePhoto(await p3Jpeg());
    expect(await copyOf(file)).toMatchObject({ variant: 'share', locationRemoved: true });
    expect(await copyOf(file, { remove_location: true, remove_all_metadata: false })).toMatchObject({ locationRemoved: true });
  });

  it('marks a copy with no metadata at all too (it has no place either)', async () => {
    expect(await copyOf(await phonePhoto(await p3Jpeg()), { remove_location: false, remove_all_metadata: true })).toMatchObject({ locationRemoved: true });
  });

  it('leaves a copy that kept its place unmarked, and never marks the original', async () => {
    const file = await phonePhoto(await p3Jpeg());
    const out = await run(share({ remove_location: false }), file);
    expect(out[1]).not.toHaveProperty('locationRemoved');
    expect(out[0]).not.toHaveProperty('locationRemoved');
  });

  it('keeps the marker on a copy of a copy, however the next transform spreads the file', async () => {
    const file = await phonePhoto(await p3Jpeg());
    const [, first] = await run(share({}), file);
    expect(first).toMatchObject({ locationRemoved: true });
    const [, second] = await run(share({ remove_location: false }, 'second'), first as MediaFile);
    expect(second).toMatchObject({ locationRemoved: true });
  });
});

describe('a portrait photo', () => {
  it('stays upright: the dimensions swap, the turn is applied once and the tag says 1', async () => {
    const file = await photoAt('DCIM/IMG_0003.JPG', await quadrantJpeg());
    await writeTags(file.path, ['-Orientation#=6', '-Make=Acme']);
    const made = await copyOf(file);
    const meta = await sharp(await readFile(made.path!)).metadata();
    expect([meta.width, meta.height]).toEqual([300, 400]);
    // Orientation 6 displays the stored image turned 90 degrees clockwise: the top-left block ends up top-right.
    expect(await redCorner(made.path!)).toBe('top-right');
    const tags = await tagsOf(made.path!);
    expect(tags['IFD0:Orientation']).toBe(1);
    expect(tags['IFD0:Make']).toBe('Acme');
  });

  it('is upright for a mirrored orientation too (2: mirrored left to right)', async () => {
    const file = await photoAt('DCIM/IMG_0004.JPG', await quadrantJpeg());
    await writeTags(file.path, ['-Orientation#=2']);
    const made = await copyOf(file);
    expect(await redCorner(made.path!)).toBe('top-right');
    expect((await tagsOf(made.path!))['IFD0:Orientation']).toBe(1);
  });
});

describe('the size', () => {
  it('resizes a PNG to the long edge, the short edge following', async () => {
    const file = await photoAt('Screens/shot.png', await png(3000, 2000));
    const made = await copyOf(file, { long_edge: 1000 });
    const meta = await sharp(await readFile(made.path!)).metadata();
    expect(meta.format).toBe('jpeg');
    expect([meta.width, meta.height]).toEqual([1000, 667]);
    expect(path.basename(made.path!)).toBe('shot.jpg');
  });

  it('measures a portrait photo on its tall side', async () => {
    const file = await photoAt('Screens/tall.png', await png(1500, 3000));
    const meta = await sharp(await readFile((await copyOf(file, { long_edge: 1200 })).path!)).metadata();
    expect([meta.width, meta.height]).toEqual([600, 1200]);
  });

  it('never enlarges a picture that is smaller than the long edge', async () => {
    const file = await photoAt('Screens/small.png', await png(640, 480));
    const meta = await sharp(await readFile((await copyOf(file)).path!)).metadata();
    expect([meta.width, meta.height]).toEqual([640, 480]);
  });

  it('puts a transparent PNG on white rather than black', async () => {
    const file = await photoAt('Screens/cutout.png', await png(400, 300, true));
    const { data } = await sharp(await readFile((await copyOf(file)).path!)).extract({ left: 5, top: 5, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
    expect([...data].every((v) => v > 240)).toBe(true);
  });

  it('takes WebP, TIFF and AVIF as well', async () => {
    const base = sharp({ create: { width: 800, height: 600, channels: 3, background: '#2563eb' } });
    const inputs: Array<[string, Buffer]> = [
      ['a.webp', await base.clone().webp().toBuffer()],
      ['b.tif', await base.clone().tiff().toBuffer()],
      ['c.avif', await base.clone().avif({ effort: 0 }).toBuffer()],
    ];
    for (const [name, data] of inputs) {
      const made = await copyOf(await photoAt(`Mixed/${name}`, data), { long_edge: 400 });
      const meta = await sharp(await readFile(made.path!)).metadata();
      expect([name, meta.format, meta.width]).toEqual([name, 'jpeg', 400]);
    }
  });
});

describe('metadata from other formats', () => {
  it('copies the camera and time of a TIFF and a PNG to the JPEG and leaves the place behind', async () => {
    const base = sharp({ create: { width: 640, height: 480, channels: 3, background: '#2563eb' } });
    for (const [name, data] of [
      ['t.tif', await base.clone().tiff().toBuffer()],
      ['p.png', await base.clone().png().toBuffer()],
    ] as const) {
      const file = await photoAt(`Mixed/${name}`, data);
      await writeTags(file.path, ['-Make=Acme', '-DateTimeOriginal=2026:03:14 09:26:53', '-GPSLatitude=51.5', '-GPSLatitudeRef=N']);
      const tags = await tagsOf((await copyOf(file)).path!);
      expect([name, tags['IFD0:Make'], tags['ExifIFD:DateTimeOriginal']]).toEqual([name, 'Acme', '2026:03:14 09:26:53']);
      expect(Object.keys(tags).filter((k) => /gps/i.test(k) && !k.startsWith('Composite'))).toEqual([]);
    }
  });
});

describe('the quality', () => {
  it('reaches the encoder: the 95 copy is larger than the 50 copy', async () => {
    const noisy = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 40 } } }).jpeg({ quality: 100 }).toBuffer();
    const file = await photoAt('DCIM/noisy.jpg', noisy);
    const low = (await stat((await copyOf(file, { quality: 50 })).path!)).size;
    const high = (await stat((await copyOf(file, { quality: 95 })).path!)).size;
    expect(high).toBeGreaterThan(low * 1.3);
  });
});

describe('what it leaves alone', () => {
  it('passes a HEIC through: the original only, no read, one log line for the job', async () => {
    const transformer = share();
    const first = await photoAt('DCIM/100APPLE/IMG_0001.HEIC', 'not decoded');
    const second = await photoAt('DCIM/100APPLE/IMG_0002.HEIC', 'not decoded');
    const out = [...(await run(transformer, first)), ...(await run(transformer, second))];
    expect(out.map((f) => f.relpath)).toEqual([first.relpath, second.relpath]);
    expect(out.map((f) => f.path)).toEqual([first.path, second.path]);
    expect(ctx.logs.filter((l) => /HEIC/i.test(l))).toHaveLength(1);
    expect(ctx.logs.join('\n')).toMatch(/is not copied; the HEIC\/HEIF transform's JPEG of it is/);
    expect(ctx.progressCalls.map(([, relpath]) => relpath)).toEqual([first.relpath, second.relpath]);
  });

  it('passes a RAW file through with one line naming the RAW transform', async () => {
    const out = await run(share(), await photoAt('DCIM/IMG_0001.CR2', 'raw bytes'));
    expect(out).toHaveLength(1);
    expect(ctx.logs.filter((l) => /RAW/.test(l))).toHaveLength(1);
    expect(ctx.logs.join('\n')).toMatch(/is not copied; the RAW\/MPO transform's JPEG of it is/);
  });

  it('passes a file that is no image through with one line per job, whatever its name says', async () => {
    const transformer = share();
    const first = await photoAt('DCIM/IMG_0001.JPG', 'this is text, not a picture');
    const second = await photoAt('DCIM/IMG_0002.JPG', Buffer.alloc(64, 7));
    const out = [...(await run(transformer, first)), ...(await run(transformer, second))];
    expect(out.map((f) => f.path)).toEqual([first.path, second.path]);
    expect(ctx.logs.filter((l) => /not an image|cannot be read as an image/i.test(l))).toHaveLength(1);
    expect(ctx.progressCalls).toHaveLength(2);
  });

  it('says each reason a file is not copied once, so a second reason is not silenced by the first (ledger 254)', async () => {
    const transformer = share();
    const gif = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#808080' } }).gif().toBuffer();
    const files = [
      await photoAt('DCIM/IMG_0001.JPG', 'this is text, not a picture'),
      await photoAt('DCIM/IMG_0002.JPG', 'more text, not a picture'),
      await photoAt('DCIM/IMG_0003.GIF', gif),
      await photoAt('DCIM/IMG_0004.GIF', gif),
    ];
    for (const file of files) await run(transformer, file);
    const lines = ctx.logs.filter((l) => l.includes('is not copied:'));
    expect(lines).toHaveLength(2);
    expect(lines.some((l) => l.includes('gif'))).toBe(true);
  });

  it('says one line per class of reason, not per file: corrupt pictures sharp words differently share it, and the line keeps the first message (deferred 19)', async () => {
    const transformer = share();
    const jpeg = await srgbJpeg();
    // Both are corrupt headers, but libjpeg's words differ ("Bogus DQT index" after four bytes, "contains no image" after twenty).
    const cutShort = jpeg.subarray(0, 4);
    const headerOnly = jpeg.subarray(0, 20);
    const first = await photoAt('DCIM/IMG_0001.JPG', cutShort);
    const second = await photoAt('DCIM/IMG_0002.JPG', headerOnly);
    const text = await photoAt('DCIM/IMG_0003.JPG', 'this is text, not a picture');
    const moreText = await photoAt('DCIM/IMG_0004.JPG', Buffer.alloc(64, 7));
    for (const file of [first, second, text, moreText]) expect(await run(transformer, file)).toHaveLength(1);
    const lines = ctx.logs.filter((l) => l.includes('is not copied:'));
    // Two classes (corrupt, unsupported), one line each; the corrupt line is the first file's, with sharp's own words.
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^info: DCIM\/IMG_0001\.JPG is not copied: it is not an image that can be read \(.*corrupt/);
    expect(lines[1]).toMatch(/^info: DCIM\/IMG_0003\.JPG is not copied: .*unsupported/);
  });

  it('keys a reason by its class: unsupported, corrupt, too-large, else other', () => {
    expect(reasonKey('Input buffer contains unsupported image format')).toBe('unsupported');
    expect(reasonKey('Input buffer has corrupt header: VipsJpeg: premature end of JPEG image')).toBe('corrupt');
    expect(reasonKey('VipsJpeg: Bogus marker length')).toBe('corrupt');
    expect(reasonKey('Input image exceeds pixel limit')).toBe('too-large');
    expect(reasonKey('Input Buffer is empty')).toBe('other');
    expect(reasonKey('')).toBe('other');
  });

  it('takes a PNG named .jpg for what it is (the content decides, not the name)', async () => {
    const file = await photoAt('DCIM/IMG_0005.JPG', await png(800, 600));
    const made = await copyOf(file, { long_edge: 400 });
    expect((await sharp(await readFile(made.path!)).metadata()).width).toBe(400);
  });

  it('passes a picture sharp reads the header of but cannot decode through, with one line per job', async () => {
    // An AVIF whose coded picture is overwritten (the payload of its `mdat` box set to 0xFF, ledger 276): the header boxes are
    // whole (sharp reads the format and the size) but libheif cannot decode the picture. Corrupting the data on purpose, rather
    // than cutting the file short, does not depend on how a libheif version treats a truncated file.
    const noisy = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 60 } } })
      .avif({ quality: 80, effort: 0 })
      .toBuffer();
    const cut = Buffer.from(noisy);
    cut.fill(0xff, noisy.indexOf('mdat') + 'mdat'.length);
    expect((await sharp(cut, { failOn: 'none' }).metadata()).format).toBe('heif');
    const transformer = share();
    const first = await photoAt('Shots/a.avif', cut);
    const second = await photoAt('Shots/b.avif', cut);
    const out = [...(await run(transformer, first)), ...(await run(transformer, second))];
    expect(out.map((f) => f.path)).toEqual([first.path, second.path]);
    expect(ctx.logs.filter((l) => /cannot be decoded/.test(l))).toHaveLength(1);
    await expect(stat(path.join(ctx.workDir, 'share-share-1', 'Shots', 'avif@llll', 'original', 'a.jpg'))).rejects.toThrow();
  });

  it('fails the file, not a pass-through, when writing the copy fails (a full disk)', async () => {
    const full = createShareTransformer({
      writeFile: () => Promise.reject(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })),
    });
    const file = await photoAt('DCIM/IMG_0020.JPG', await srgbJpeg());
    const seen: Array<Partial<MediaFile>> = [];
    await expect(
      (async () => {
        for await (const made of full.create('share-1', ShareConfigSchema.parse({})).transform([file], ctx)) seen.push(made);
      })(),
    ).rejects.toThrow('ENOSPC');
    expect(seen.map((f) => f.path)).toEqual([file.path]);
    expect(ctx.logs).toEqual([]);
  });

  it('passes a video through without reading it', async () => {
    const out = await run(share(), await photoAt('DCIM/CLIP_0001.MP4', 'video bytes', { kind: 'video' }));
    expect(out).toHaveLength(1);
    expect(ctx.logs).toEqual([]);
  });

  it('passes an image too large to read whole through, with a line', async () => {
    const file = await photoAt('DCIM/IMG_0006.JPG', await srgbJpeg());
    const out = await run(share(), { ...file, size: 2 * 1024 ** 3 });
    expect(out).toHaveLength(1);
    expect(ctx.logs.join('\n')).toMatch(/too large/i);
  });
});

describe('outputs and failures', () => {
  it('writes under the instance, the source folders and the source extension, named by the stem, the same every run', async () => {
    const file = await photoAt('DCIM/100CANON/IMG_0007.JPG', await srgbJpeg());
    const first = await copyOf(file);
    const second = await copyOf(file);
    expect(first.path).toBe(second.path);
    expect(first.path).toBe(derivedPath(ctx, 'share', 'share-1', { relpath: file.relpath }, '.jpg'));
    // Whatever the work dir's case mode (R786), the instance leads, the variant follows the folders and the file keeps its own name.
    const parts = path.relative(ctx.workDir, first.path!).split(path.sep);
    expect([parts[0], parts.includes('original'), parts.at(-1)]).toEqual(['share-share-1', true, 'IMG_0007.jpg']);
    expect(first.size).toBe((await stat(first.path!)).size);
  });

  it('puts the copy of a derived file under its variant, apart from an original of the same stem and extension (R564)', async () => {
    const file = await photoAt('DCIM/100CANON/IMG_0007.JPG', await srgbJpeg());
    const fromOriginal = await copyOf(file);
    const fromDerived = await copyOf({ ...file, variant: 'share' });
    expect(fromDerived.path).toBe(derivedPath(ctx, 'share', 'share-1', { relpath: file.relpath, variant: 'share' }, '.jpg'));
    expect(path.relative(ctx.workDir, fromDerived.path!).split(path.sep)).toContain('share');
    expect(fromDerived.path).not.toBe(fromOriginal.path);
  });

  it('keeps two instances apart and two same-stem sources of different types in one folder apart', async () => {
    const jpg = await photoAt('DCIM/IMG_1.JPG', await srgbJpeg());
    const tif = await photoAt('DCIM/IMG_1.TIF', await sharp({ create: { width: 64, height: 64, channels: 3, background: '#fff' } }).tiff().toBuffer());
    const paths = [
      (await run(share({}, 'a'), jpg))[1]!.path,
      (await run(share({}, 'b'), jpg))[1]!.path,
      (await run(share({}, 'a'), tif))[1]!.path,
    ];
    expect(new Set(paths).size).toBe(3);
  });

  it('throws for a file it cannot read, which is not a pass-through', async () => {
    const file = await photoAt('DCIM/IMG_0008.JPG', await srgbJpeg());
    await rm(file.path);
    await expect(run(share(), file)).rejects.toThrow();
  });

  it('removes a half-made copy when exiftool fails, and fails that file', async () => {
    const failing = createShareTransformer({ exiftoolWrite: () => Promise.reject(new Error('exiftool broke')) });
    const transformer = failing.create('share-1', ShareConfigSchema.parse({}));
    const file = await photoAt('DCIM/IMG_0010.JPG', await srgbJpeg());
    const seen: Array<Partial<MediaFile>> = [];
    await expect(
      (async () => {
        for await (const made of transformer.transform([file], ctx)) seen.push(made);
      })(),
    ).rejects.toThrow('exiftool broke');
    expect(seen).toHaveLength(1);
    const expected = derivedPath(ctx, 'share', 'share-1', { relpath: 'DCIM/IMG_0010.JPG' }, '.jpg');
    await expect(stat(expected)).rejects.toThrow();
  });

  it('runs exiftool with the copy arguments of the source, only when metadata is kept', async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const spy = createShareTransformer({ exiftoolWrite: (f, a) => (calls.push({ file: f, args: a }), Promise.resolve()) });
    const file = await photoAt('DCIM/IMG_0011.JPG', await srgbJpeg());
    await run(spy.create('s', ShareConfigSchema.parse({})), file);
    await run(spy.create('s', ShareConfigSchema.parse({ remove_all_metadata: true })), file);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(shareCopyArgs(file.path, true));
  });

  it('yields no copy and leaves nothing behind when the job is cancelled while it works', async () => {
    const cancelling = createShareTransformer({
      exiftoolWrite: () => {
        ctx.cancel();
        return Promise.resolve();
      },
    });
    const file = await photoAt('DCIM/IMG_0012.JPG', await srgbJpeg());
    const seen: Array<Partial<MediaFile>> = [];
    try {
      for await (const made of cancelling.create('share-1', ShareConfigSchema.parse({})).transform([file], ctx)) seen.push(made);
    } catch {
      expect(ctx.cancelled()).toBe(true);
    }
    expect(seen.map((f) => f.path)).toEqual([file.path]);
    await expect(stat(derivedPath(ctx, 'share', 'share-1', { relpath: 'DCIM/IMG_0012.JPG' }, '.jpg'))).rejects.toThrow();
  });

  it('reports the file size once as progress', async () => {
    const file = await photoAt('DCIM/IMG_0013.JPG', await srgbJpeg());
    await run(share(), file);
    expect(ctx.progressCalls).toEqual([[file.size, file.relpath]]);
  });

  it('is registered under the type id share with a display name', () => {
    expect([shareTransformer.typeId, shareTransformer.displayName]).toEqual(['share', 'Share copy']);
  });

  describe('a derived JPEG from an earlier transform', () => {
    it('is a photo with extension jpg and gets its share copy like any other', async () => {
      const file = await photoAt('DCIM/IMG_0014.jpg', await srgbJpeg(1200, 900), { variant: 'jpeg', derivedFrom: 'DCIM/IMG_0014.HEIC' });
      const out = await run(share({ long_edge: 600 }), file);
      expect(out.map((f) => f.variant)).toEqual(['jpeg', 'share']);
    });
  });
});
