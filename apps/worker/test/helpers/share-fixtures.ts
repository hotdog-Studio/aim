import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { getExiftool } from '../../src/dates.ts';

/**
 * Photos for the share-copy tests. They live under `apps/worker` because only there does `sharp` resolve (the root `test/`
 * helpers cannot import it).
 */

/** The size of the fixture photos before any resize: landscape, so a portrait one is a landscape turned by its Orientation. */
export const PHOTO = { width: 400, height: 300 } as const;

/** A colour that looks different in Display P3 and in sRGB (P3's greens are more saturated than any sRGB green). */
export const P3_PIXEL = { r: 40, g: 200, b: 60 } as const;

/** 400x300, `colour` all over except a red 200x150 block top-left: every orientation puts that block somewhere else. */
async function quadrants(colour: { r: number; g: number; b: number }): Promise<ReturnType<typeof sharp>> {
  const red = await sharp({ create: { width: 200, height: 150, channels: 3, background: '#ff0000' } }).png().toBuffer();
  return sharp({ create: { ...PHOTO, channels: 3, background: colour } }).composite([{ input: red, left: 0, top: 0 }]);
}

/**
 * A JPEG in the Display P3 colour space: the pixel values are P3's (`P3_PIXEL`) and sharp's built-in `p3` profile is embedded.
 * sharp's own `withIccProfile('p3')` would CONVERT the numbers to P3, so the profile is taken from a sharp output and put
 * into the file with exiftool, the numbers untouched.
 */
export async function p3Jpeg(): Promise<Buffer> {
  const pixels = await (await quadrants(P3_PIXEL)).jpeg({ quality: 95 }).toBuffer();
  const profile = (await sharp(pixels).withIccProfile('p3').jpeg().toBuffer().then((b) => sharp(b).metadata())).icc;
  if (profile === undefined) throw new Error('sharp wrote no p3 profile');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-p3-'));
  try {
    const [jpg, icc] = [path.join(dir, 'p3.jpg'), path.join(dir, 'p3.icc')];
    await Promise.all([writeFile(jpg, pixels), writeFile(icc, profile)]);
    await writeTags(jpg, [`-ICC_Profile<=${icc}`]);
    return await readFile(jpg);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A JPEG with the red block top-left and no metadata (sharp writes none unless told to). */
export async function quadrantJpeg(): Promise<Buffer> {
  return (await quadrants({ r: 0, g: 0, b: 255 })).jpeg({ quality: 95 }).toBuffer();
}

/**
 * A JPEG whose EXIF holds a Panasonic maker note with the camera's own place names (`Country`, `State`, `City`, `Landmark`:
 * `UK`, `Rio`... as short inline ASCII). exiftool refuses to create a maker note in a file that has none, so the EXIF block is
 * built by hand (little-endian TIFF: IFD0 with `Make` and the Exif pointer, the Exif IFD with one `MakerNote`) and inserted
 * after the SOI of a plain sharp JPEG. Offsets are counted from the start of the TIFF header.
 */
export async function makerNoteJpeg(): Promise<Buffer> {
  const entry = (tag: number, type: number, count: number, value: number | string): Buffer => {
    const b = Buffer.alloc(12);
    b.writeUInt16LE(tag, 0);
    b.writeUInt16LE(type, 2);
    b.writeUInt32LE(count, 4);
    if (typeof value === 'number') b.writeUInt32LE(value, 8);
    else b.write(value, 8, 'latin1');
    return b;
  };
  const note = (tag: number, text: string): Buffer => entry(tag, 2, text.length + 1, text);
  const noteIfd = Buffer.concat([
    Buffer.from([4, 0]),
    note(0x69, 'UK'),
    note(0x6b, 'RJ'),
    note(0x6d, 'Rio'),
    note(0x6f, 'Zoo'),
    Buffer.alloc(4),
  ]);
  const makerNote = Buffer.concat([Buffer.from('Panasonic\0\0\0', 'latin1'), noteIfd]);
  const make = Buffer.from('Panasonic\0', 'latin1');
  const exifIfdAt = 8 + 2 + 2 * 12 + 4 + make.length;
  const header = Buffer.concat([Buffer.from('II*\0', 'latin1'), Buffer.from([8, 0, 0, 0])]);
  const ifd0 = Buffer.concat([
    Buffer.from([2, 0]),
    entry(0x010f, 2, make.length, 8 + 2 + 2 * 12 + 4),
    entry(0x8769, 4, 1, exifIfdAt),
    Buffer.alloc(4),
    make,
  ]);
  const exifIfd = Buffer.concat([Buffer.from([1, 0]), entry(0x927c, 7, makerNote.length, exifIfdAt + 2 + 12 + 4), Buffer.alloc(4), makerNote]);
  const tiff = Buffer.concat([header, ifd0, exifIfd]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 0]), Buffer.from('Exif\0\0', 'latin1'), tiff]);
  app1.writeUInt16BE(app1.length - 2, 2);
  const jpeg = await srgbJpeg(64, 48);
  return Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)]);
}

/** A plain sRGB JPEG with no metadata. */
export function srgbJpeg(width: number = PHOTO.width, height: number = PHOTO.height): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#2563eb' } }).jpeg().toBuffer();
}

/** A PNG of `width` x `height`; with `alpha` its left half is transparent. */
export async function png(width: number, height: number, alpha = false): Promise<Buffer> {
  const base = sharp({ create: { width, height, channels: 4, background: '#10b981' } });
  if (!alpha) return base.png().toBuffer();
  const hole = await sharp({ create: { width: Math.floor(width / 2), height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } })
    .png()
    .toBuffer();
  return base.composite([{ input: hole, left: 0, top: 0, blend: 'dest-out' }]).png().toBuffer();
}

/** The time, camera, people and place tags a phone photo carries, as exiftool arguments. */
export const PHONE_TAGS = [
  '-Make=Acme',
  '-Model=Pocket 9',
  '-Artist=Ada Photographer',
  '-Copyright=2026 Ada Photographer',
  '-DateTimeOriginal=2026:03:14 09:26:53',
  '-OffsetTimeOriginal=+01:00',
  '-GPSLatitude=51.5074',
  '-GPSLatitudeRef=N',
  '-GPSLongitude=0.1278',
  '-GPSLongitudeRef=W',
  '-GPSAltitude=11',
  '-XMP-exif:GPSLatitude=51.5074',
  '-XMP-exif:GPSLongitude=0.1278',
  '-IPTC:City=London',
  '-IPTC:Country-PrimaryLocationName=United Kingdom',
  '-IPTC:Keywords=holiday',
  '-XMP-photoshop:City=London',
  '-XMP-photoshop:Country=United Kingdom',
  '-XMP-dc:Subject=holiday',
  '-IPTC:Province-State=Greater London',
  '-IPTC:Country-PrimaryLocationCode=GBR',
  '-IPTC:Sub-location=Westminster',
  '-IPTC:ContentLocationName=Louvre',
  '-IPTC:ContentLocationCode=FRA',
  '-XMP-photoshop:State=Greater London',
  '-XMP-iptcCore:Location=Westminster',
  '-XMP-iptcCore:CountryCode=GB',
  '-XMP-iptcExt:LocationShownCity=London',
  '-XMP-iptcExt:LocationCreatedCity=Paris',
] as const;

/** The place tags `PHONE_TAGS` writes, as the `Group:Tag` keys `tagsOf` reads them back under. */
export const PLACE_KEYS = [
  'GPS:GPSLatitude',
  'GPS:GPSLongitude',
  'XMP-exif:GPSLatitude',
  'IPTC:City',
  'IPTC:Province-State',
  'IPTC:Country-PrimaryLocationName',
  'IPTC:Country-PrimaryLocationCode',
  'IPTC:Sub-location',
  'IPTC:ContentLocationName',
  'IPTC:ContentLocationCode',
  'XMP-photoshop:City',
  'XMP-photoshop:State',
  'XMP-photoshop:Country',
  'XMP-iptcCore:Location',
  'XMP-iptcCore:CountryCode',
  'XMP-iptcExt:LocationShownCity',
  'XMP-iptcExt:LocationCreatedCity',
] as const;

/** Writes tags (exiftool arguments, e.g. `-Make=Acme`) into `file`. */
export async function writeTags(file: string, args: readonly string[]): Promise<void> {
  await getExiftool().write(file, {}, { writeArgs: [...args, '-overwrite_original'] });
}

/** Every tag exiftool finds in `file`, as `Group:Tag` -> numeric value (`-a -G1 -n`, duplicates kept). */
export function tagsOf(file: string): Promise<Record<string, unknown>> {
  return getExiftool().readRaw(file, { readArgs: ['-a', '-G1', '-n'] }) as Promise<Record<string, unknown>>;
}
