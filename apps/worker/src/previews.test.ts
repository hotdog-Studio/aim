import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TINY_JPEG } from '../../../test/helpers/media.ts';
import { makeMpo } from '../../../test/helpers/transform-media.ts';
import { endExiftool, getExiftool } from './dates.ts';
import { embeddedPreviews, extractPreview, jpegImages, largestPreview } from './previews.ts';
import type { EmbeddedPreview, PreviewSource, PreviewTag } from './previews.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-previews-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

afterAll(async () => {
  await endExiftool();
});

const solid = (width: number, height: number): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: '#2563eb' } }).jpeg().toBuffer();

/**
 * A TIFF-based file named `name` with JPEG-compressed image data (exiftool replaces that data with a PreviewImage in a `.dng`, `.cr2` or `.tif`, not in the other RAW
 * names) holding `preview` as its PreviewImage.
 */
async function writeRawWithPreview(name: string, preview: Buffer): Promise<string> {
  const file = path.join(dir, name);
  const jpeg = path.join(dir, `${name}.preview.jpg`);
  await writeFile(file, await sharp({ create: { width: 64, height: 48, channels: 3, background: '#00ff00' } }).tiff({ compression: 'jpeg' }).toBuffer());
  await writeFile(jpeg, preview);
  await getExiftool().write(file, {}, { writeArgs: [`-PreviewImage<=${jpeg}`, '-overwrite_original'] });
  return file;
}

describe('embeddedPreviews', () => {
  it('lists a RAW\'s PreviewImage with its size in bytes, without extracting it', async () => {
    const preview = await solid(2000, 1200);
    const file = await writeRawWithPreview('IMG_1.dng', preview);
    expect(await embeddedPreviews(file)).toEqual([{ tag: 'PreviewImage', bytes: preview.length }]);
  }, 20_000); // a real exiftool and libvips under the lane's load (1.6 s measured)

  it('lists a ThumbnailImage too, biggest first', async () => {
    const thumb = path.join(dir, 'thumb.jpg');
    await writeFile(thumb, await solid(160, 120));
    const jpeg = path.join(dir, 'body.jpg');
    await writeFile(jpeg, TINY_JPEG);
    await getExiftool().write(jpeg, {}, { writeArgs: [`-ThumbnailImage<=${thumb}`, '-overwrite_original'] });
    const found = await embeddedPreviews(jpeg);
    expect(found.map((p) => p.tag)).toEqual(['ThumbnailImage']);
    expect(found[0]!.bytes).toBe((await readFile(thumb)).length);
  });

  it('is empty for a file with no embedded JPEG or none that exiftool can read, and rejects for a missing one', async () => {
    const plain = path.join(dir, 'plain.jpg');
    await writeFile(plain, TINY_JPEG);
    const broken = path.join(dir, 'broken.dng');
    await writeFile(broken, 'not a raw file');
    expect(await embeddedPreviews(plain)).toEqual([]);
    expect(await embeddedPreviews(broken)).toEqual([]);
    await expect(embeddedPreviews(path.join(dir, 'gone.dng'))).rejects.toThrow();
  });
});

describe('extractPreview', () => {
  it('writes the tag\'s JPEG, replacing a file already there', async () => {
    const preview = await solid(800, 600);
    const file = await writeRawWithPreview('IMG_2.dng', preview);
    const dest = path.join(dir, 'out.jpg');
    await writeFile(dest, 'old');
    expect(await extractPreview('PreviewImage', file, dest)).toBe(true);
    expect(await readFile(dest)).toEqual(preview);
  });

  it('writes to a destination whose name holds %d, which the -W of exiftool would expand (C4-05)', async () => {
    const preview = await solid(800, 600);
    const file = await writeRawWithPreview('IMG_4.dng', preview);
    const dest = path.join(dir, 'IMG_%d%f.dng.preview');
    expect(await extractPreview('PreviewImage', file, dest)).toBe(true);
    expect(await readFile(dest)).toEqual(preview);
  });

  it('is false for a tag the file does not have', async () => {
    const file = await writeRawWithPreview('IMG_3.dng', await solid(800, 600));
    expect(await extractPreview('JpgFromRaw', file, path.join(dir, 'out.jpg'))).toBe(false);
  });
});

/** A source whose previews are jpegs of the given sizes (a `bad` one is bytes no decoder reads); extraction order is recorded. */
function fakeSource(images: Partial<Record<PreviewTag, Buffer>>): PreviewSource & { extracted: PreviewTag[] } {
  const extracted: PreviewTag[] = [];
  return {
    extracted,
    list: () => Promise.resolve(Object.entries(images).map(([tag, data]): EmbeddedPreview => ({ tag: tag as PreviewTag, bytes: data.length })).sort((a, b) => b.bytes - a.bytes)),
    async extract(tag, _src, dest) {
      extracted.push(tag);
      const data = images[tag];
      if (data === undefined) return false;
      await writeFile(dest, data);
      return true;
    },
  };
}

describe('largestPreview', () => {
  it('takes the biggest by bytes and reports its decoded size', async () => {
    const source = fakeSource({ ThumbnailImage: await solid(160, 120), PreviewImage: await solid(1620, 1080), JpgFromRaw: await solid(4000, 3000) });
    const dest = path.join(dir, 'p.jpg');
    expect(await largestPreview('/x.nef', dest, source)).toEqual({ tag: 'JpgFromRaw', width: 4000, height: 3000 });
    expect(source.extracted).toEqual(['JpgFromRaw']);
    expect((await sharp(dest).metadata()).width).toBe(4000);
  });

  it('decides by bytes, not pixels: a noisy small JPEG beats a bigger solid one', async () => {
    const noise = Buffer.alloc(400 * 300 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
    const noisy = await sharp(noise, { raw: { width: 400, height: 300, channels: 3 } }).jpeg({ quality: 100 }).toBuffer();
    const solidBig = await solid(4000, 3000);
    expect(noisy.length).toBeGreaterThan(solidBig.length); // fewer pixels, more bytes
    const dest = path.join(dir, 'p.jpg');
    expect(await largestPreview('/x.nef', dest, fakeSource({ JpgFromRaw: solidBig, PreviewImage: noisy }))).toEqual({ tag: 'PreviewImage', width: 400, height: 300 });
  });

  it('goes to the next biggest when the biggest is no JPEG that decodes', async () => {
    const source = fakeSource({ JpgFromRaw: Buffer.alloc(900_000, 7), PreviewImage: await solid(1620, 1080) });
    const dest = path.join(dir, 'p.jpg');
    expect(await largestPreview('/x.nef', dest, source)).toEqual({ tag: 'PreviewImage', width: 1620, height: 1080 });
    expect(source.extracted).toEqual(['JpgFromRaw', 'PreviewImage']);
    expect((await sharp(dest).metadata()).width).toBe(1620);
  });

  it('is undefined, with nothing left at dest, when there is no usable preview', async () => {
    const dest = path.join(dir, 'p.jpg');
    await writeFile(dest, 'left over');
    expect(await largestPreview('/x.nef', dest, fakeSource({}))).toBeUndefined();
    expect(await largestPreview('/x.nef', dest, fakeSource({ PreviewImage: Buffer.alloc(100, 1) }))).toBeUndefined();
    await expect(stat(dest)).rejects.toThrow();
  });

  it('works through the real exiftool on a RAW with a PreviewImage', async () => {
    const preview = await solid(2000, 1200);
    const file = await writeRawWithPreview('IMG_4.cr2', preview);
    const dest = path.join(dir, 'real.jpg');
    expect(await largestPreview(file, dest)).toEqual({ tag: 'PreviewImage', width: 2000, height: 1200 });
    expect(await readFile(dest)).toEqual(preview);
  });
});

// --- jpegImages -------------------------------------------------------------------------------------------

/** A hand-made JPEG stream: SOI, one segment, an SOS header, entropy-coded `scan` bytes, EOI. */
function stream(scan: number[], extra: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    extra,
    Buffer.from([0xff, 0xda, 0x00, 0x04, 0x01, 0x02]), // SOS: length 4 holds itself and two bytes
    Buffer.from(scan),
    Buffer.from([0xff, 0xd9]),
  ]);
}

describe('jpegImages (R536)', () => {
  it('finds both eyes of an MPO whose first image holds an EXIF thumbnail JPEG, never stopping in the thumbnail', () => {
    const { file, left, right } = makeMpo();
    expect(file.indexOf(Buffer.from([0xff, 0xd8]), 2)).toBeLessThan(left.length); // a naive scan would stop inside the first image
    const spans = jpegImages(file);
    expect(spans).toEqual([
      { start: 0, end: left.length },
      { start: left.length, end: file.length },
    ]);
    expect(file.subarray(spans[1]!.start, spans[1]!.end)).toEqual(right);
  });

  it('reads a whole JPEG as one image, and a JPEG that lacks its EOI (the 1x1 test image) as none', () => {
    const { left } = makeMpo();
    expect(jpegImages(left)).toEqual([{ start: 0, end: left.length }]);
    expect(jpegImages(TINY_JPEG)).toEqual([]);
  });

  it('is not fooled by byte stuffing, restart markers or fill bytes in the scan, nor by ff d9 inside an APP segment', () => {
    const app = Buffer.from([0xff, 0xe1, 0x00, 0x08, 0xff, 0xd9, 0xff, 0xd8, 0x00, 0x00]); // looks like EOI and SOI, is data
    const one = stream([0x12, 0xff, 0x00, 0xd9, 0xff, 0xd0, 0x56, 0x78, 0xff], app);
    const two = stream([0x99]);
    const spans = jpegImages(Buffer.concat([one, two]));
    expect(spans).toEqual([
      { start: 0, end: one.length },
      { start: one.length, end: one.length + two.length },
    ]);
  });

  it('follows a second scan after the first (progressive JPEG): another marker ends a scan', () => {
    const dht = Buffer.from([0xff, 0xc4, 0x00, 0x03, 0x00]);
    const first = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0x11, 0x22]), dht, Buffer.from([0xff, 0xda, 0x00, 0x04, 0x01, 0x02, 0x33, 0xff, 0xd9])]);
    expect(jpegImages(first)).toEqual([{ start: 0, end: first.length }]);
  });

  it('skips zero padding between the images', () => {
    const [a, b] = [stream([1]), stream([2])];
    expect(jpegImages(Buffer.concat([a, Buffer.alloc(3), b]))).toEqual([
      { start: 0, end: a.length },
      { start: a.length + 3, end: a.length + 3 + b.length },
    ]);
  });

  it('stops at an image that is cut off and keeps the whole ones before it', () => {
    const [a, b] = [stream([1]), stream([2])];
    expect(jpegImages(Buffer.concat([a, b.subarray(0, b.length - 1)]))).toEqual([{ start: 0, end: a.length }]);
    expect(jpegImages(a.subarray(0, a.length - 3))).toEqual([]);
  });

  it('finds nothing in bytes that do not start with SOI', () => {
    expect(jpegImages(Buffer.from('GIF89a......'))).toEqual([]);
    expect(jpegImages(Buffer.alloc(0))).toEqual([]);
    expect(jpegImages(Buffer.from([0xff]))).toEqual([]);
  });
});
