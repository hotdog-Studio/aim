import fs, { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import type { Metadata } from 'sharp';
import { jobFiles, jobLog, jobs, migrateDb, openDb, settings, volumes } from '@aim/core/db';
import type { Db, JobRow } from '@aim/core/db';
import { thumbPath, thumbStorePath } from '@aim/core/media';
import { TINY_CLIP, TINY_JPEG, writeTinyJpeg, writeTinyMp4 } from '../../../test/helpers/media.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { Bus } from './bus.ts';
import { endExiftool, getExiftool } from './dates.ts';
import { hashFile } from './hash.ts';
import { SysError, commandExists, run, setRunner } from './sys.ts';
import type { RunOptions } from './sys.ts';
import { clearThumbs, makeThumb, moveOldThumbs, thumbTempDir, thumbsForJob } from './thumbs.ts';
import { setSaidLines, setToolResolver } from './tools.ts';
import type { ThumbFile, ThumbInput } from './thumbs.ts';

// A pass-through spy, so a test can tell whether a file was read whole.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile), link: vi.fn(actual.link) };
});

/** Every file read whole so far in this test. */
const readWhole = (): unknown[] => vi.mocked(readFile).mock.calls.map(([file]) => file);

const FFMPEG_FRAME_ARGS = (src: string) => [
  '-hide_banner', '-loglevel', 'error', '-ss', '1', '-i', src, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-',
];

// Read before any test narrows PATH.
const HAS_FFMPEG = await commandExists('ffmpeg');

let dir: string;

beforeEach(async () => {
  vi.mocked(readFile).mockClear();
  dir = await mkdtemp(path.join(tmpdir(), 'aim-thumbs-'));
});

afterEach(async () => {
  setRunner(null);
  await rm(dir, { recursive: true, force: true });
});

afterAll(async () => {
  await endExiftool();
});

/** Read through a buffer, so libvips never holds the file open (Windows cannot remove an open file). */
async function metaOf(file: string): Promise<Metadata> {
  return sharp(await readFile(file)).metadata();
}

async function solidImage(file: string, width: number, height: number, format: 'png' | 'jpeg'): Promise<void> {
  await writeFile(file, await sharp({ create: { width, height, channels: 3, background: '#2563eb' } })[format]().toBuffer());
}

/** A JPEG of colour gradients: unlike a solid colour, its WebP comes out different at each quality. */
async function gradientJpeg(width: number, height: number): Promise<Buffer> {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 3;
      pixels[at] = Math.round((x / width) * 255);
      pixels[at + 1] = Math.round((y / height) * 255);
      pixels[at + 2] = (x * 7 + y * 13) % 256;
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg().toBuffer();
}

/**
 * The tiny JPEG with an embedded EXIF `ThumbnailImage` of `thumb` and an `Orientation`, when
 * given, under `file`'s name. exiftool cannot write a `PreviewImage` into a JPEG, so the
 * ThumbnailImage stands in for a camera's preview.
 */
async function writeTagged(file: string, opts: { thumb?: string; orientation?: number } = {}): Promise<void> {
  const jpeg = path.join(path.dirname(file), 'body.jpg');
  await writeFile(jpeg, TINY_JPEG);
  const args = [
    ...(opts.thumb === undefined ? [] : [`-ThumbnailImage<=${opts.thumb}`]),
    ...(opts.orientation === undefined ? [] : [`-Orientation#=${opts.orientation}`]),
  ];
  if (args.length > 0) await getExiftool().write(jpeg, {}, { writeArgs: [...args, '-overwrite_original'] });
  // exiftool refuses to write into a JPEG under a RAW or HEIC name, so the name comes last.
  await rename(jpeg, file);
}

const writeRaw = (file: string, thumb?: string): Promise<void> => writeTagged(file, { thumb });

/**
 * Cuts a tagged JPEG right after its APP1 (EXIF) segment and closes it: the metadata is whole
 * but there is no image data, so sharp cannot decode it while exiftool still reads its tags.
 */
async function dropImageData(file: string): Promise<void> {
  const data = await readFile(file);
  let at = 2; // after SOI
  while (data[at + 1] !== 0xe1) at += 2 + data.readUInt16BE(at + 2);
  const app1End = at + 2 + data.readUInt16BE(at + 2);
  await writeFile(file, Buffer.concat([data.subarray(0, app1End), Buffer.from([0xff, 0xd9])]));
}

/** 200x100, red in the top-left quadrant and blue elsewhere: every orientation looks different. */
async function quadrantImage(file: string): Promise<Buffer> {
  const red = await sharp({ create: { width: 100, height: 50, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const image = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#0000ff' } })
    .composite([{ input: red, left: 0, top: 0 }])
    .jpeg()
    .toBuffer();
  await writeFile(file, image);
  return image;
}

/** Which corner of an image is red. */
async function redCorner(image: Buffer): Promise<string> {
  const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true });
  const corners: Array<[string, number, number]> = [
    ['top-left', 0.1, 0.1],
    ['top-right', 0.9, 0.1],
    ['bottom-left', 0.1, 0.9],
    ['bottom-right', 0.9, 0.9],
  ];
  const red = corners.filter(([, fx, fy]) => {
    const i = (Math.floor(fy * info.height) * info.width + Math.floor(fx * info.width)) * info.channels;
    return data[i] > 128 && data[i + 2] < 128;
  });
  return red.map(([name]) => name).join(',');
}

/**
 * Runs `fn` with PATH set to `dirs` only, and with no folder of programs that ship with AIM (`AIM_BUNDLED_TOOLS_DIR` empty: the one place a fetched ffmpeg
 * can be found besides PATH), so "ffmpeg is not there" means what it says on a machine that ran `corepack pnpm tools:fetch`.
 */
async function withPath<T>(dirs: string[], fn: () => Promise<T>): Promise<T> {
  const saved = { PATH: process.env.PATH, AIM_BUNDLED_TOOLS_DIR: process.env.AIM_BUNDLED_TOOLS_DIR };
  process.env.PATH = dirs.join(path.delimiter);
  process.env.AIM_BUNDLED_TOOLS_DIR = '';
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** A directory holding an empty `ffmpeg`, which `commandExists` finds; the runner stub does the work. */
async function fakeFfmpegDir(): Promise<string> {
  const bin = path.join(dir, 'bin');
  await mkdir(bin);
  // Executable, and with an extension PATHEXT knows on Windows: `commandExists` wants a file it could run.
  await writeFile(path.join(bin, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'), '', { mode: 0o755 });
  return bin;
}

/** A PCM WAV header whose data chunk runs to `size` bytes, the file grown (sparse where the filesystem can) to match. */
async function writeLargeWav(file: string, size: number): Promise<void> {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(size - 8, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(2, 22); // stereo
  header.writeUInt32LE(48_000, 24); // sample rate
  header.writeUInt32LE(48_000 * 4, 28); // byte rate
  header.writeUInt16LE(4, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(size - 44, 40);
  await writeFile(file, header);
  await truncate(file, size);
}

describe('makeThumb', () => {
  it('turns a tiny JPEG into a WebP of at most 160 px and under 10 KiB', async () => {
    const src = path.join(dir, 'DSC00001.JPG');
    await writeFile(src, TINY_JPEG);
    const out = path.join(dir, 'thumbs', '1', '1.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'jpg' }, out)).toBe(true);

    const meta = await metaOf(out);
    expect(meta.format).toBe('webp');
    expect(meta.width).toBeLessThanOrEqual(160);
    expect(meta.height).toBeLessThanOrEqual(160);
    expect((await stat(out)).size).toBeLessThan(10 * 1024);
  });

  it('encodes the WebP at quality 60', async () => {
    const image = await gradientJpeg(320, 240);
    const src = path.join(dir, 'DSC00002.JPG');
    await writeFile(src, image);
    const out = path.join(dir, 'thumbs', '1', '2.webp');
    const webpAt = (quality: number): Promise<Buffer> =>
      sharp(image, { failOn: 'none' }).rotate().resize(160, 160, { fit: 'inside' }).webp({ quality }).toBuffer();

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'jpg' }, out)).toBe(true);

    const written = await readFile(out);
    expect(written.equals(await webpAt(60))).toBe(true);
    // sharp's default quality, 80, gives other bytes, so the comparison above can tell them apart.
    expect(written.equals(await webpAt(80))).toBe(false);
  });

  it('reads a photo by its content, whatever its extension (an Insta360 .INSP is a JPEG)', async () => {
    const src = path.join(dir, 'IMG_0001.INSP');
    await writeFile(src, TINY_JPEG);
    const out = path.join(dir, 'thumbs', '1', '11.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'insp' }, out)).toBe(true);
    expect((await metaOf(out)).format).toBe('webp');
  });

  it('fits a PNG inside the size, keeping its aspect ratio', async () => {
    const src = path.join(dir, 'shot.png');
    await solidImage(src, 400, 300, 'png');
    const out = path.join(dir, 'shot.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'png' }, out)).toBe(true);
    expect(await metaOf(out)).toMatchObject({ format: 'webp', width: 160, height: 120 });

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'png' }, out, 100)).toBe(true);
    expect(await metaOf(out)).toMatchObject({ width: 100, height: 75 });
  });

  it('turns a photo upright from its EXIF orientation', async () => {
    const src = path.join(dir, 'portrait.jpg');
    // Stored landscape, tagged "rotate 90° clockwise" (orientation 6), as a camera held upright writes it.
    const stored = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#2563eb' } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    await writeFile(src, stored);
    const out = path.join(dir, 'portrait.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'jpg' }, out)).toBe(true);
    expect(await metaOf(out)).toMatchObject({ width: 80, height: 160 });
  });

  it('is false for a 0-byte .JPG and leaves no file', async () => {
    const src = path.join(dir, 'EMPTY.JPG');
    await writeFile(src, '');
    const out = path.join(dir, 'thumbs', '1', '2.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'jpg' }, out)).toBe(false);
    expect(existsSync(out)).toBe(false);
  }, 15_000); // real exiftool and libvips under the lane's load (0.8 s measured)

  it('is false, never a throw, for a file that is not there', async () => {
    const out = path.join(dir, 'gone.webp');
    await expect(makeThumb({ path: path.join(dir, 'gone.jpg'), kind: 'photo', ext: 'jpg' }, out)).resolves.toBe(false);
    expect(existsSync(out)).toBe(false);
  });

  it.each(['webp', 'gif', 'tiff', 'avif'] as const)('reads a still by its signature: %s', async (format) => {
    const src = path.join(dir, `still.${format}`);
    await writeFile(src, await sharp({ create: { width: 64, height: 48, channels: 3, background: '#2563eb' } })[format]().toBuffer());
    const out = path.join(dir, `${format}.webp`);

    expect(await makeThumb({ path: src, kind: 'photo', ext: format }, out)).toBe(true);
    expect(await metaOf(out)).toMatchObject({ format: 'webp', width: 160, height: 120 });
    expect(readWhole()).toContain(src);
  });
});

describe('makeThumb for a large file under a photo extension', () => {
  it('is false for a 1 GiB recording (a .wav added to the extensions), never reading it whole', async () => {
    const src = path.join(dir, 'ZOOM0001.WAV');
    await writeLargeWav(src, 1024 ** 3);
    const out = path.join(dir, 'thumbs', '1', '12.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'wav' }, out)).toBe(false);
    expect(readWhole()).not.toContain(src);
    expect(existsSync(out)).toBe(false);
  });

  it('is false for a JPEG past 256 MiB, never reading it whole', async () => {
    const src = path.join(dir, 'HUGE.JPG');
    await writeFile(src, TINY_JPEG); // decodable: only its size keeps it from sharp
    await truncate(src, 256 * 1024 * 1024 + 1);
    const out = path.join(dir, 'thumbs', '1', '13.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'jpg' }, out)).toBe(false);
    expect(readWhole()).not.toContain(src);
    expect(existsSync(out)).toBe(false);
  });
});

describe('makeThumb for a RAW file', () => {
  it('uses the embedded ThumbnailImage when there is no PreviewImage, and removes the extracted copy', async () => {
    const preview = path.join(dir, 'preview.jpg');
    await solidImage(preview, 320, 240, 'jpeg');
    const src = path.join(dir, 'DSC00003.ARW');
    await writeRaw(src, preview);
    const out = path.join(dir, 'thumbs', '1', '3.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'arw' }, out)).toBe(true);

    // 4:3 like the embedded preview, not square like the 1x1 JPEG body.
    expect(await metaOf(out)).toMatchObject({ format: 'webp', width: 160, height: 120 });
    expect(await readdir(path.dirname(out))).toEqual(['3.webp']);
  }, 15_000); // real exiftool and libvips under the lane's load (0.8 s measured)

  it('is false with neither preview tag and leaves nothing behind', async () => {
    const src = path.join(dir, 'DSC00004.ARW');
    await writeRaw(src);
    const out = path.join(dir, 'thumbs', '1', '4.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'arw' }, out)).toBe(false);
    expect(await readdir(path.dirname(out)).catch(() => [])).toEqual([]);
  });

  it("turns the preview upright from the RAW's own orientation", async () => {
    const preview = path.join(dir, 'preview.jpg');
    await solidImage(preview, 320, 240, 'jpeg');
    const src = path.join(dir, 'DSC00005.ARW');
    await writeTagged(src, { thumb: preview, orientation: 6 });
    const out = path.join(dir, 'thumbs', '1', '5.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'arw' }, out)).toBe(true);

    // The 320x240 preview carries no orientation of its own; the RAW's 6 turns it 90°.
    expect(await metaOf(out)).toMatchObject({ width: 120, height: 160 });
  });

  it('applies every orientation, mirrored ones included, as libvips does for the same tag', async () => {
    const preview = path.join(dir, 'quadrants.jpg');
    const image = await quadrantImage(preview);
    for (let orientation = 1; orientation <= 8; orientation++) {
      const src = path.join(dir, `O${orientation}.ARW`);
      await writeTagged(src, { thumb: preview, orientation });
      const out = path.join(dir, 'thumbs', '1', `o${orientation}.webp`);
      const tagged = await sharp(image).withMetadata({ orientation }).jpeg().toBuffer();
      const expected = await sharp(tagged).rotate().resize(160, 160, { fit: 'inside' }).png().toBuffer();

      expect(await makeThumb({ path: src, kind: 'photo', ext: 'arw' }, out)).toBe(true);

      const thumb = await readFile(out);
      const [got, want] = await Promise.all([sharp(thumb).metadata(), sharp(expected).metadata()]);
      expect({ orientation, width: got.width, height: got.height, red: await redCorner(thumb) }).toEqual({
        orientation,
        width: want.width,
        height: want.height,
        red: await redCorner(expected),
      });
    }
  }, 15_000); // real exiftool and libvips under the lane's load (1.2 s measured)

  it('uses the ThumbnailImage when sharp cannot decode the PreviewImage', async () => {
    const preview = path.join(dir, 'preview.jpg');
    await solidImage(preview, 320, 240, 'jpeg');
    const src = path.join(dir, 'DSC00006.ARW');
    await writeRaw(src, preview);
    // exiftool cannot write a PreviewImage into a JPEG: this one comes out as bytes no decoder reads.
    const exiftool = getExiftool();
    const extract = exiftool.extractBinaryTag.bind(exiftool);
    const junkPreview = async (dest: string): Promise<void> => {
      await mkdir(path.dirname(dest), { recursive: true }); // as exiftool does
      await writeFile(dest, 'not an image');
    };
    const extracted = vi
      .spyOn(exiftool, 'extractBinaryTag')
      .mockImplementation((tag, file, dest) => (tag === 'PreviewImage' ? junkPreview(dest) : extract(tag, file, dest)));
    const out = path.join(dir, 'thumbs', '1', '6.webp');
    try {
      expect(await makeThumb({ path: src, kind: 'photo', ext: 'arw' }, out)).toBe(true);
      expect(extracted.mock.calls.map(([tag]) => tag)).toEqual(['PreviewImage', 'ThumbnailImage']);
    } finally {
      extracted.mockRestore();
    }

    expect(await metaOf(out)).toMatchObject({ format: 'webp', width: 160, height: 120 });
    expect(await readdir(path.dirname(out))).toEqual(['6.webp']);
  });
});

/**
 * UPRIGHT (previews.ts) is written for sharp applying `flop` before `rotate` whatever the call
 * order, as observed with sharp 0.35.5. A sharp that honours the call order fails this first.
 */
describe('sharp, as the UPRIGHT table relies on it', () => {
  it('mirrors before it turns, in either call order', async () => {
    const image = await quadrantImage(path.join(dir, 'quadrants.jpg'));
    const flopFirst = await sharp(image).flop().rotate(90).png().toBuffer();
    const rotateFirst = await sharp(image).rotate(90).flop().png().toBuffer();

    // Mirrored, the red top-left quadrant goes top-right; turned 90° clockwise after that, bottom-right.
    expect(await redCorner(flopFirst)).toBe('bottom-right');
    expect(await redCorner(rotateFirst)).toBe('bottom-right');
  });
});

describe('makeThumb failure reasons', () => {
  /** makeThumb's answer and every reason it gave for it. */
  async function reasonsOf(input: ThumbInput, out: string): Promise<{ made: boolean; reasons: string[] }> {
    const reasons: string[] = [];
    const made = await makeThumb(input, out, 160, (reason) => reasons.push(reason));
    return { made, reasons };
  }

  it('gives none for a thumbnail it made', async () => {
    const src = path.join(dir, 'DSC00001.JPG');
    await writeFile(src, TINY_JPEG);
    expect(await reasonsOf({ path: src, kind: 'photo', ext: 'jpg' }, path.join(dir, 'made.webp'))).toEqual({ made: true, reasons: [] });
  });

  it('gives one for a file that is no still and has no embedded preview', async () => {
    const src = path.join(dir, 'EMPTY.JPG');
    await writeFile(src, '');
    expect(await reasonsOf({ path: src, kind: 'photo', ext: 'jpg' }, path.join(dir, 'empty.webp'))).toEqual({
      made: false,
      reasons: ['not a still image; no embedded preview'],
    });
  });

  it("gives sharp's decode error for a photo it cannot decode that has no preview", async () => {
    const src = path.join(dir, 'IMG_0003.HEIC');
    await writeTagged(src, { orientation: 1 }); // a tag, so there is an EXIF segment to cut after
    await dropImageData(src);
    const { made, reasons } = await reasonsOf({ path: src, kind: 'photo', ext: 'heic' }, path.join(dir, 'heic.webp'));
    expect(made).toBe(false);
    // sharp's own error, on one line though libvips repeats its message over several.
    expect(reasons).toEqual([expect.stringMatching(/^[^\n]*VipsJpeg[^\n]*; no embedded preview$/)]);
  });

  it('gives one for a RAW without a preview, and for one whose previews sharp cannot decode', async () => {
    const bare = path.join(dir, 'DSC00007.ARW');
    await writeRaw(bare);
    expect(await reasonsOf({ path: bare, kind: 'photo', ext: 'arw' }, path.join(dir, 'bare.webp'))).toEqual({
      made: false,
      reasons: ['no embedded preview'],
    });

    // A ThumbnailImage that starts like a JPEG, which is all exiftool checks, and holds no image.
    const junk = path.join(dir, 'junk.jpg');
    await writeFile(junk, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('not an image'), Buffer.from([0xff, 0xd9])]));
    const src = path.join(dir, 'DSC00008.ARW');
    await writeRaw(src, junk);
    const { made, reasons } = await reasonsOf({ path: src, kind: 'photo', ext: 'arw' }, path.join(dir, 'junk.webp'));
    expect(made).toBe(false);
    expect(reasons).toEqual([expect.stringMatching(/^cannot decode the embedded preview: ./)]);
  });

  it('says a video’s ffmpeg was left out at install, in the words of the record, when the installer left it out', async () => {
    const src = path.join(dir, 'MOV00006.MP4');
    await writeTinyMp4(src);
    const empty = path.join(dir, 'no-bin');
    await mkdir(empty);
    setToolResolver({ platform: 'linux', resolve: () => Promise.resolve(undefined), forget: () => undefined, leftOut: () => new Set(['ffmpeg', 'ffprobe']) });
    try {
      const clip = { path: src, kind: 'video' as const, ext: 'mp4' };
      expect(await withPath([empty], () => reasonsOf(clip, path.join(dir, 'clip.webp')))).toEqual({ made: false, reasons: ['ffmpeg was left out when AIM was installed'] });
    } finally {
      setToolResolver(null);
    }
  });

  it('gives one for a video without ffmpeg, and passes ffmpeg’s own failure on', async () => {
    const src = path.join(dir, 'MOV00005.MP4');
    await writeTinyMp4(src);
    const empty = path.join(dir, 'no-bin');
    await mkdir(empty);
    const clip = { path: src, kind: 'video' as const, ext: 'mp4' };
    expect(await withPath([empty], () => reasonsOf(clip, path.join(dir, 'clip.webp')))).toEqual({
      made: false,
      reasons: ['ffmpeg not found'],
    });

    setRunner(async (cmd, args) => {
      throw new SysError(cmd, args, 1, 'moov atom not found');
    });
    const failed = await withPath([await fakeFfmpegDir()], () => reasonsOf(clip, path.join(dir, 'clip.webp')));
    expect(failed).toEqual({ made: false, reasons: [expect.stringMatching(/exited with code 1: moov atom not found$/)] });
  });
});

describe('makeThumb for a photo sharp cannot decode', () => {
  it("falls back to the file's embedded preview, as for a HEIC on the prebuilt sharp", async () => {
    const preview = path.join(dir, 'preview.jpg');
    await solidImage(preview, 320, 240, 'jpeg');
    const src = path.join(dir, 'IMG_0001.HEIC');
    await writeTagged(src, { thumb: preview });
    await dropImageData(src);
    await expect(sharp(await readFile(src), { failOn: 'none' }).toBuffer()).rejects.toThrow();
    const out = path.join(dir, 'thumbs', '1', '9.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'heic' }, out)).toBe(true);

    expect(await metaOf(out)).toMatchObject({ format: 'webp', width: 160, height: 120 });
    expect(await readdir(path.dirname(out))).toEqual(['9.webp']);
  });

  it('turns the fallback preview upright from the photo\'s orientation', async () => {
    const preview = path.join(dir, 'preview.jpg');
    await solidImage(preview, 320, 240, 'jpeg');
    const src = path.join(dir, 'IMG_0002.HEIC');
    await writeTagged(src, { thumb: preview, orientation: 8 });
    await dropImageData(src);
    const out = path.join(dir, 'thumbs', '1', '10.webp');

    expect(await makeThumb({ path: src, kind: 'photo', ext: 'heic' }, out)).toBe(true);
    expect(await metaOf(out)).toMatchObject({ width: 120, height: 160 });
  });
});

describe('makeThumb for a video', () => {
  it('grabs the frame at 1 s as PNG bytes on ffmpeg stdout, read without a text decode', async () => {
    const png = await sharp({ create: { width: 320, height: 180, channels: 3, background: '#16a34a' } }).png().toBuffer();
    const calls: Array<{ cmd: string; args: string[]; opts?: RunOptions }> = [];
    setRunner(async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      // What execFile hands back under `encoding: 'latin1'`: one char per byte.
      return { stdout: png.toString('latin1'), stderr: '', code: 0 };
    });
    const src = path.join(dir, 'MOV00001.MP4');
    await writeTinyMp4(src);
    const out = path.join(dir, 'thumbs', '1', '5.webp');

    const made = await withPath([await fakeFfmpegDir()], () => makeThumb({ path: src, kind: 'video', ext: 'mp4' }, out));

    expect(made).toBe(true);
    expect(await metaOf(out)).toMatchObject({ format: 'webp', width: 160, height: 90 });
    expect(calls).toHaveLength(1);
    // 10 s, well inside the SIGTERM grace: two runs in flight at a shutdown must not hold the job past it.
    expect(calls[0]).toMatchObject({ cmd: 'ffmpeg', args: FFMPEG_FRAME_ARGS(src), opts: { encoding: 'latin1', timeoutMs: 10_000 } });
  });

  it('is false without ffmpeg, which it never runs', async () => {
    let ran = false;
    setRunner(async () => {
      ran = true;
      return { stdout: '', stderr: '', code: 0 };
    });
    const src = path.join(dir, 'MOV00002.MP4');
    await writeTinyMp4(src);
    const out = path.join(dir, 'thumbs', '1', '6.webp');
    const empty = path.join(dir, 'no-bin');
    await mkdir(empty);

    expect(await withPath([empty], () => makeThumb({ path: src, kind: 'video', ext: 'mp4' }, out))).toBe(false);
    expect(ran).toBe(false);
    expect(existsSync(out)).toBe(false);
  });

  it('is false when ffmpeg fails', async () => {
    setRunner(async (cmd, args) => {
      throw new SysError(cmd, args, 1, 'moov atom not found');
    });
    const src = path.join(dir, 'MOV00003.MP4');
    await writeTinyMp4(src);
    const out = path.join(dir, 'thumbs', '1', '7.webp');

    expect(await withPath([await fakeFfmpegDir()], () => makeThumb({ path: src, kind: 'video', ext: 'mp4' }, out))).toBe(false);
    expect(existsSync(out)).toBe(false);
  });

  describe.skipIf(!HAS_FFMPEG)('with a real ffmpeg', () => {
    it('makes a WebP from a real MP4', async () => {
      const src = path.join(dir, 'clip.mp4');
      await run('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2', '-pix_fmt', 'yuv420p', src,
      ]);
      const out = path.join(dir, 'thumbs', '1', '8.webp');

      expect(await makeThumb({ path: src, kind: 'video', ext: 'mp4' }, out)).toBe(true);
      expect(await metaOf(out)).toMatchObject({ format: 'webp', width: 160, height: 120 });
    });

    it("makes a WebP from the fixture cards' clip, which the image smoke test thumbnails", async () => {
      const src = path.join(dir, 'MOV00004.MP4');
      await writeFile(src, TINY_CLIP);
      const out = path.join(dir, 'thumbs', '1', '9.webp');

      expect(await makeThumb({ path: src, kind: 'video', ext: 'mp4' }, out)).toBe(true);
      expect(await metaOf(out)).toMatchObject({ format: 'webp' });
    });
  });
});

function memoryDb(): { db: Db; jobId: number } {
  const db = openDb(':memory:');
  migrateDb(db);
  db.insert(volumes).values({ id: 'v1' }).run();
  const jobId = db.insert(jobs).values({ volume_id: 'v1', status: 'running' }).returning({ id: jobs.id }).get().id;
  return { db, jobId };
}

const addRow = (db: Db, jobId: number, relpath: string): number =>
  db.insert(jobFiles).values({ job_id: jobId, relpath, status: 'imported' }).returning({ id: jobFiles.id }).get().id;

const flagsOf = (db: Db, jobId: number) =>
  db.select({ id: jobFiles.id, thumb: jobFiles.thumb }).from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();

const linesOf = (db: Db, jobId: number) =>
  db.select().from(jobLog).where(eq(jobLog.job_id, jobId)).all().map((r) => `${r.level}: ${r.line}`);

const marksOf = (db: Db, jobId: number) =>
  db.select({ id: jobFiles.id, thumb: jobFiles.thumb, checksum: jobFiles.checksum }).from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();

/** A checksum in the shape the store keeps (32 lower-case hex characters), different for each `n`. */
const sumOf = (n: number): string => `ab${n.toString(16).padStart(30, '0')}`;

/** A photo row of the job, with the checksum it carries when `sum` is given. */
function photoOf(db: Db, jobId: number, name: string, sum?: string): ThumbFile {
  return {
    rowid: addRow(db, jobId, name),
    relpath: name,
    path: path.join(dir, name),
    kind: 'photo',
    ext: 'jpg',
    ...(sum === undefined ? {} : { checksum: sum }),
  };
}

/** A maker that writes a file at `out` and says it made it, noting which input it was asked for. */
function writing(asked: string[] = []): typeof makeThumb {
  return async (input, out) => {
    asked.push(input.path);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, 'webp');
    return true;
  };
}

const storeFile = (size: number, sum: string): string => thumbStorePath(dir, size, sum);

/** Every file under `folder`, as POSIX paths relative to it; none when the folder is not there. */
async function filesUnder(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(folder, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}

describe('thumbsForJob', () => {
  it('files each thumbnail by its content, flags only the rows whose thumbnail was made, and says how many with a warn line for each it could not make', async () => {
    const { db, jobId } = memoryDb();
    const good = path.join(dir, 'A.JPG');
    const empty = path.join(dir, 'B.JPG');
    const png = path.join(dir, 'C.PNG');
    await writeFile(good, TINY_JPEG);
    await writeFile(empty, '');
    await solidImage(png, 64, 48, 'png');
    const files: ThumbFile[] = [
      { rowid: addRow(db, jobId, 'DCIM/A.JPG'), relpath: 'DCIM/A.JPG', path: good, kind: 'photo', ext: 'jpg' },
      { rowid: addRow(db, jobId, 'DCIM/B.JPG'), relpath: 'DCIM/B.JPG', path: empty, kind: 'photo', ext: 'jpg' },
      { rowid: addRow(db, jobId, 'DCIM/C.PNG'), relpath: 'DCIM/C.PNG', path: png, kind: 'photo', ext: 'png' },
    ];
    const sums = await Promise.all([good, empty, png].map(async (file) => (await hashFile(file)).xxh128));

    const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus() }, jobId, files);

    expect([result.made, result.had]).toEqual([2, 0]);
    expect(marksOf(db, jobId)).toEqual(files.map((f, i) => ({ id: f.rowid, thumb: i === 1 ? 0 : 160, checksum: i === 1 ? null : sums[i] })));
    expect(files.map((f, i) => existsSync(storeFile(160, sums[i]!)))).toEqual([true, false, true]);
    expect(linesOf(db, jobId)).toEqual([
      'warn: No thumbnail for DCIM/B.JPG: not a still image; no embedded preview',
      'info: Made 2 of 3 thumbnails',
    ]);
  });

  it('hashes a file without a checksum once and files its thumbnail under by-checksum/<size>/<first two>/<sum>.webp, the row holding the size and the sum', async () => {
    const { db, jobId } = memoryDb();
    const file = photoOf(db, jobId, 'A.JPG');
    const hash = vi.fn<(path: string, signal?: AbortSignal) => Promise<string>>(() => Promise.resolve(sumOf(1)));
    const controller = new AbortController();
    const asked: string[] = [];

    const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), signal: controller.signal, hash, makeThumb: writing(asked) }, jobId, [file]);

    expect(hash).toHaveBeenCalledTimes(1);
    expect(hash).toHaveBeenCalledWith(file.path, controller.signal);
    expect(asked).toEqual([file.path]);
    expect(storeFile(160, sumOf(1))).toBe(path.join(dir, 'thumbs', 'by-checksum', '160', 'ab', `${sumOf(1)}.webp`));
    expect(await readFile(storeFile(160, sumOf(1)), 'utf8')).toBe('webp');
    expect(marksOf(db, jobId)).toEqual([{ id: file.rowid, thumb: 160, checksum: sumOf(1) }]);
    expect([result.made, result.had]).toEqual([1, 0]);
    expect(linesOf(db, jobId)).toEqual(['info: Made 1 of 1 thumbnails']);
  });

  it('gives a second job the same file by content without rendering it again, and says one already had a thumbnail', async () => {
    const first = memoryDb();
    const second = memoryDb();
    const one = photoOf(first.db, first.jobId, 'DCIM/A.JPG', sumOf(7));
    const same = photoOf(second.db, second.jobId, 'OTHER/B.JPG', sumOf(7));
    const asked: string[] = [];
    const deps = { configDir: dir, size: 160, bus: new Bus(), makeThumb: writing(asked) };

    await thumbsForJob({ ...deps, db: first.db }, first.jobId, [one]);
    const result = await thumbsForJob({ ...deps, db: second.db }, second.jobId, [same]);

    expect(asked).toEqual([one.path]);
    expect([result.made, result.had]).toEqual([0, 1]);
    expect(marksOf(second.db, second.jobId)).toEqual([{ id: same.rowid, thumb: 160, checksum: sumOf(7) }]);
    expect(linesOf(second.db, second.jobId)).toEqual(['info: Made 0 of 1 thumbnails; 1 already had one']);
  });

  it('keeps a thumbnail per size: the same content at another size is rendered', async () => {
    const { db, jobId } = memoryDb();
    const file = photoOf(db, jobId, 'A.JPG', sumOf(3));
    const asked: string[] = [];
    const deps = { db, configDir: dir, bus: new Bus(), makeThumb: writing(asked) };

    await thumbsForJob({ ...deps, size: 160 }, jobId, [file]);
    const result = await thumbsForJob({ ...deps, size: 96 }, jobId, [file]);

    expect(asked).toEqual([file.path, file.path]);
    expect(result.made).toBe(1);
    expect([existsSync(storeFile(160, sumOf(3))), existsSync(storeFile(96, sumOf(3)))]).toEqual([true, true]);
    expect(marksOf(db, jobId)).toEqual([{ id: file.rowid, thumb: 96, checksum: sumOf(3) }]);
  });

  it('counts an empty file in the store as no thumbnail, and renders the content again', async () => {
    // A crash after the rename but before the data was on disk can leave one; the content would stay blank for every job.
    const { db, jobId } = memoryDb();
    const file = photoOf(db, jobId, 'A.JPG', sumOf(4));
    await mkdir(path.dirname(storeFile(160, sumOf(4))), { recursive: true });
    await writeFile(storeFile(160, sumOf(4)), '');
    const asked: string[] = [];

    const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: writing(asked) }, jobId, [file]);

    expect(asked).toEqual([file.path]);
    expect([result.made, result.had]).toEqual([1, 0]);
    expect(await readFile(storeFile(160, sumOf(4)), 'utf8')).toBe('webp');
    expect(marksOf(db, jobId)).toEqual([{ id: file.rowid, thumb: 160, checksum: sumOf(4) }]);
  });

  it('does not hash a file that carries its checksum', async () => {
    const { db, jobId } = memoryDb();
    const file = photoOf(db, jobId, 'A.JPG', sumOf(2));
    const hash = vi.fn<(path: string) => Promise<string>>(() => Promise.resolve(sumOf(9)));

    await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), hash, makeThumb: writing() }, jobId, [file]);

    expect(hash).not.toHaveBeenCalled();
    expect(marksOf(db, jobId)).toEqual([{ id: file.rowid, thumb: 160, checksum: sumOf(2) }]);
  });

  it('logs the warn line and leaves the row alone when the file cannot be read for its checksum, and leaves it out of the checksums', async () => {
    const { db, jobId } = memoryDb();
    const unreadable = photoOf(db, jobId, 'DCIM/A.JPG');
    const readable = photoOf(db, jobId, 'DCIM/B.JPG');
    await mkdir(path.dirname(unreadable.path), { recursive: true });
    const asked: string[] = [];
    const hash = (file: string): Promise<string> =>
      file === unreadable.path ? Promise.reject(new Error('EIO: i/o error, read')) : Promise.resolve(sumOf(4));

    const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), hash, makeThumb: writing(asked) }, jobId, [unreadable, readable]);

    expect(asked).toEqual([readable.path]);
    expect(marksOf(db, jobId)).toEqual([
      { id: unreadable.rowid, thumb: 0, checksum: null },
      { id: readable.rowid, thumb: 160, checksum: sumOf(4) },
    ]);
    expect([...result.checksums]).toEqual([[readable.rowid, sumOf(4)]]);
    expect(linesOf(db, jobId)).toEqual(['warn: No thumbnail for DCIM/A.JPG: EIO: i/o error, read', 'info: Made 1 of 2 thumbnails']);
  });

  it('holds the checksum of every file it read in full or was given, whether or not the thumbnail was made', async () => {
    const { db, jobId } = memoryDb();
    const carried = photoOf(db, jobId, 'A.JPG', sumOf(1));
    const read = photoOf(db, jobId, 'B.JPG');
    const undecodable = photoOf(db, jobId, 'C.JPG');
    const audio: ThumbFile = { rowid: addRow(db, jobId, 'D.WAV'), relpath: 'D.WAV', path: path.join(dir, 'D.WAV'), kind: 'audio', ext: 'wav' };
    const hash = (file: string): Promise<string> => Promise.resolve(file === read.path ? sumOf(2) : sumOf(3));
    const refusing: typeof makeThumb = async (input, out, size, warn) => {
      if (input.path !== undecodable.path) return writing()(input, out, size, warn);
      warn?.('not a still image');
      return false;
    };

    const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), hash, makeThumb: refusing }, jobId, [carried, read, undecodable, audio]);

    expect(result.checksums).toEqual(new Map([[carried.rowid, sumOf(1)], [read.rowid, sumOf(2)], [undecodable.rowid, sumOf(3)]]));
  });

  it('hears each file done, whether it got a thumbnail or not', async () => {
    const { db, jobId } = memoryDb();
    const files = [photoOf(db, jobId, 'A.JPG', sumOf(1)), photoOf(db, jobId, 'B.JPG', sumOf(2)), photoOf(db, jobId, 'C.JPG', sumOf(3))];
    const refusing: typeof makeThumb = async (input, out, size, warn) => {
      if (input.path !== files[1]!.path) return writing()(input, out, size, warn);
      warn?.('no decoder');
      return false;
    };
    const done: number[] = [];

    await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), concurrency: 1, makeThumb: refusing, onDone: (n) => done.push(n) }, jobId, files);

    expect(done).toEqual([1, 2, 3]);
  });

  describe('a render that does not come out', () => {
    it('leaves no file in the store and none in tmp when the maker removes what it wrote', async () => {
      const { db, jobId } = memoryDb();
      const empty = path.join(dir, 'B.JPG');
      await writeFile(empty, '');
      const file: ThumbFile = { rowid: addRow(db, jobId, 'B.JPG'), relpath: 'B.JPG', path: empty, kind: 'photo', ext: 'jpg' };

      const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus() }, jobId, [file]);

      expect(await filesUnder(path.join(dir, 'thumbs'))).toEqual([]);
      expect(marksOf(db, jobId)).toEqual([{ id: file.rowid, thumb: 0, checksum: null }]);
      // The file was still read in full: its checksum is the job's to use, a thumbnail or not.
      expect(result.checksums.get(file.rowid)).toBe((await hashFile(empty)).xxh128);
    });

    it('leaves no file in tmp either when a maker fails after it wrote one', async () => {
      const { db, jobId } = memoryDb();
      const file = photoOf(db, jobId, 'A.JPG', sumOf(5));
      const halfway: typeof makeThumb = async (_input, out, _size, warn) => {
        await mkdir(path.dirname(out), { recursive: true });
        await writeFile(out, 'half');
        warn?.('disk full');
        return false;
      };

      await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: halfway }, jobId, [file]);

      expect(await filesUnder(path.join(dir, 'thumbs'))).toEqual([]);
      expect(linesOf(db, jobId)).toEqual(['warn: No thumbnail for A.JPG: disk full', 'info: Made 0 of 1 thumbnails']);
    });

    it('is not a file the next job takes for a thumbnail: the same content is rendered again', async () => {
      const { db, jobId } = memoryDb();
      const file = photoOf(db, jobId, 'A.JPG', sumOf(5));
      const failing: typeof makeThumb = (_input, _out, _size, warn) => {
        warn?.('no decoder');
        return Promise.resolve(false);
      };
      const asked: string[] = [];

      await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: failing }, jobId, [file]);
      const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: writing(asked) }, jobId, [file]);

      expect([asked, result.made, result.had]).toEqual([[file.path], 1, 0]);
    });
  });

  describe('placing the thumbnail in the store', () => {
    const refusedRename = (): NodeJS.ErrnoException => Object.assign(new Error('EXDEV: cross-device link not permitted, rename'), { code: 'EXDEV' });

    it('names each render in tmp by its checksum, the process and a number of its own, and moves it to the store', async () => {
      const { db, jobId } = memoryDb();
      const files = [photoOf(db, jobId, 'A.JPG', sumOf(1)), photoOf(db, jobId, 'B.JPG', sumOf(2))];
      const outs: string[] = [];
      // The two renders run at once and may reach the maker in either order: the first waits for the second, so this run has them reversed.
      let secondSeen: () => void = () => undefined;
      const second = new Promise<void>((resolve) => {
        secondSeen = resolve;
      });
      const recording: typeof makeThumb = async (input, out, size, warn) => {
        if (input.path === files[0]!.path) await second;
        outs.push(out);
        if (input.path === files[1]!.path) secondSeen();
        return writing()(input, out, size, warn);
      };

      await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: recording }, jobId, files);

      expect(thumbTempDir(dir)).toBe(path.join(dir, 'thumbs', 'tmp'));
      expect(outs.map((out) => path.dirname(out))).toEqual([thumbTempDir(dir), thumbTempDir(dir)]);
      // As a set: which of the two is rendered first does not matter, each name is of its own checksum and this process.
      expect(new Set(outs.map((out) => path.basename(out).replace(/-\d+\.webp$/, '')))).toEqual(new Set([`${sumOf(1)}-${process.pid}`, `${sumOf(2)}-${process.pid}`]));
      expect(new Set(outs).size).toBe(2);
      expect(await filesUnder(path.join(dir, 'thumbs'))).toEqual([`by-checksum/160/ab/${sumOf(1)}.webp`, `by-checksum/160/ab/${sumOf(2)}.webp`]);
    });

    it('replaces a file that is already in the store when two jobs made the same thumbnail', async () => {
      const { db, jobId } = memoryDb();
      const file = photoOf(db, jobId, 'A.JPG', sumOf(6));
      const racing: typeof makeThumb = async (input, out, size, warn) => {
        // Another job's worker files the same content while this one renders.
        await mkdir(path.dirname(storeFile(160, sumOf(6))), { recursive: true });
        await writeFile(storeFile(160, sumOf(6)), 'theirs');
        return writing()(input, out, size, warn);
      };

      const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: racing }, jobId, [file]);

      expect(result.made).toBe(1);
      expect(await readFile(storeFile(160, sumOf(6)), 'utf8')).toBe('webp');
      expect(await filesUnder(thumbTempDir(dir))).toEqual([]);
    });

    it('counts the file as one that had a thumbnail when the move is refused but the store has it, and removes its temp file', async () => {
      const { db, jobId } = memoryDb();
      const file = photoOf(db, jobId, 'A.JPG', sumOf(8));
      // A reader holds the file in the store open, as Windows will not let a rename replace.
      const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
        await mkdir(path.dirname(storeFile(160, sumOf(8))), { recursive: true });
        await writeFile(storeFile(160, sumOf(8)), 'theirs');
        throw refusedRename();
      });
      let result: Awaited<ReturnType<typeof thumbsForJob>>;
      try {
        result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: writing() }, jobId, [file]);
      } finally {
        spy.mockRestore();
      }

      expect([result.made, result.had]).toEqual([0, 1]);
      expect(marksOf(db, jobId)).toEqual([{ id: file.rowid, thumb: 160, checksum: sumOf(8) }]);
      expect(await filesUnder(thumbTempDir(dir))).toEqual([]);
      expect(linesOf(db, jobId)).toEqual(['info: Made 0 of 1 thumbnails; 1 already had one']);
    });

    it('logs why and leaves the row alone when the move is refused and the store has none, and removes its temp file', async () => {
      const { db, jobId } = memoryDb();
      const file = photoOf(db, jobId, 'A.JPG', sumOf(8));
      const spy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(refusedRename());
      let result: Awaited<ReturnType<typeof thumbsForJob>>;
      try {
        result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: writing() }, jobId, [file]);
      } finally {
        spy.mockRestore();
      }

      expect([result.made, result.had]).toEqual([0, 0]);
      expect(marksOf(db, jobId)).toEqual([{ id: file.rowid, thumb: 0, checksum: null }]);
      expect(await filesUnder(thumbTempDir(dir))).toEqual([]);
      expect(linesOf(db, jobId)).toEqual([
        'warn: No thumbnail for A.JPG: EXDEV: cross-device link not permitted, rename',
        'info: Made 0 of 1 thumbnails',
      ]);
    });
  });

  describe('with audio among the files', () => {
    const setup = () => {
      const { db, jobId } = memoryDb();
      const asked: string[] = [];
      const photo = photoOf(db, jobId, 'DCIM/A.JPG', sumOf(1));
      const audio: ThumbFile = { rowid: addRow(db, jobId, 'FOLDER01/ZOOM0001.WAV'), relpath: 'FOLDER01/ZOOM0001.WAV', path: 'z.wav', kind: 'audio', ext: 'wav', checksum: sumOf(2) };
      return { db, jobId, asked, making: writing(asked), photo, audio };
    };

    it('never asks for an audio thumbnail', async () => {
      const { db, jobId, asked, making, photo, audio } = setup();
      await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: making }, jobId, [photo, audio]);
      expect(asked).toEqual([photo.path]);
    });

    it('leaves the audio row unflagged and counts only the files that can have one', async () => {
      const { db, jobId, making, photo, audio } = setup();
      const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: making }, jobId, [photo, audio]);
      expect([result.made, marksOf(db, jobId)]).toEqual([
        1,
        [{ id: photo.rowid, thumb: 160, checksum: sumOf(1) }, { id: audio.rowid, thumb: 0, checksum: null }],
      ]);
      expect([...result.checksums.keys()]).toEqual([photo.rowid]);
    });

    it('logs no warning for it and counts it out of "Made N of M"', async () => {
      const { db, jobId, making, photo, audio } = setup();
      await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: making }, jobId, [photo, audio]);
      expect(linesOf(db, jobId)).toEqual(['info: Made 1 of 1 thumbnails']);
    });

    it('logs nothing at all when every file is audio', async () => {
      const { db, jobId, making, audio } = setup();
      const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: making }, jobId, [audio]);
      expect(linesOf(db, jobId)).toEqual([]);
      expect([result.made, result.had, result.checksums.size]).toEqual([0, 0, 0]);
    });
  });

  it('makeThumb makes none for an audio file and says nothing', async () => {
    const warnings: string[] = [];
    const src = path.join(dir, 'ZOOM0002.WAV');
    await writeFile(src, 'RIFF');
    const out = path.join(dir, 'thumbs', '1', '14.webp');
    expect([await makeThumb({ path: src, kind: 'audio', ext: 'wav' }, out, 160, (w) => warnings.push(w)), warnings, existsSync(out)]).toEqual([false, [], false]);
  });

  it('makes at most two at a time', async () => {
    const { db, jobId } = memoryDb();
    let active = 0;
    let peak = 0;
    const counting: typeof makeThumb = async (_input, out) => {
      active++;
      peak = Math.max(peak, active);
      await delay(10);
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, 'webp');
      active--;
      return true;
    };
    const files = Array.from({ length: 6 }, (_, i) => photoOf(db, jobId, `${i}.JPG`, sumOf(i)));

    const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: counting }, jobId, files);

    expect(result.made).toBe(6);
    expect(peak).toBe(2);
  });

  it('says nothing per file for a video when ffmpeg was left out at install, and one line per worker run', async () => {
    setSaidLines(new Set());
    const { db, jobId } = memoryDb();
    const said: string[] = [];
    const leftOut = async (_input: unknown, _out: string, _size?: number, warn?: (reason: string) => void): Promise<boolean> => {
      warn?.('ffmpeg was left out when AIM was installed');
      return false;
    };
    const clips = ['A.MP4', 'B.MP4', 'C.MP4'].map((name, i) => ({ rowid: addRow(db, jobId, name), relpath: name, path: path.join(dir, name), kind: 'video' as const, ext: 'mp4', checksum: sumOf(i) }));
    const deps = { db, configDir: dir, size: 160, bus: new Bus(), makeThumb: leftOut, say: (line: string) => said.push(line) };

    expect((await thumbsForJob(deps, jobId, clips)).made).toBe(0);
    expect(linesOf(db, jobId)).toEqual(['info: Made 0 of 3 thumbnails']);
    expect(said).toEqual(['Video thumbnails are skipped: ffmpeg was left out when AIM was installed']);

    // A second job of the same worker run says nothing more.
    const second = memoryDb();
    const again = [{ rowid: addRow(second.db, second.jobId, 'D.MP4'), relpath: 'D.MP4', path: path.join(dir, 'D.MP4'), kind: 'video' as const, ext: 'mp4', checksum: sumOf(9) }];
    await thumbsForJob({ ...deps, db: second.db }, second.jobId, again);
    expect(said).toHaveLength(1);
    setSaidLines(null);
  });

  it('hands makeThumb each file, a temp path in tmp and the size, and logs the reason it gives', async () => {
    const { db, jobId } = memoryDb();
    const calls: unknown[] = [];
    const recording = async (input: unknown, out: string, size?: number, warn?: (reason: string) => void): Promise<boolean> => {
      calls.push([input, path.dirname(out), size]);
      warn?.('no decoder');
      return false;
    };
    const file = { rowid: addRow(db, jobId, 'A.MP4'), relpath: 'A.MP4', path: path.join(dir, 'A.MP4'), kind: 'video' as const, ext: 'mp4', checksum: sumOf(1) };

    expect((await thumbsForJob({ db, configDir: dir, size: 96, bus: new Bus(), makeThumb: recording }, jobId, [file])).made).toBe(0);

    expect(calls).toEqual([[file, thumbTempDir(dir), 96]]);
    expect(flagsOf(db, jobId)).toEqual([{ id: file.rowid, thumb: 0 }]);
    expect(linesOf(db, jobId)).toEqual(['warn: No thumbnail for A.MP4: no decoder', 'info: Made 0 of 1 thumbnails']);
  });

  it('waits for every thumbnail when one row cannot be flagged, and logs that row', async () => {
    const { db, jobId } = memoryDb();
    const files = ['A.JPG', 'B.JPG'].map((name, i) => photoOf(db, jobId, name, sumOf(i)));
    const [refused, slow] = files;
    // Real SQLite refusing the flag of the first row, as a full disk would.
    db.sqlite.exec(
      `CREATE TRIGGER refuse_thumb BEFORE UPDATE OF thumb ON job_files WHEN NEW.id = ${refused!.rowid}
       BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`,
    );
    let slowDone = false;
    const making: typeof makeThumb = async (input, out, size, warn) => {
      if (input.path === slow!.path) {
        await delay(50);
        slowDone = true;
      }
      return writing()(input, out, size, warn);
    };

    const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), makeThumb: making }, jobId, files);

    expect(slowDone).toBe(true);
    expect(result.made).toBe(1);
    expect(flagsOf(db, jobId).map((r) => r.thumb)).toEqual([0, 160]);
    expect(linesOf(db, jobId)).toEqual([
      'warn: Thumbnail of A.JPG failed: database or disk is full',
      'info: Made 1 of 2 thumbnails',
    ]);
  });

  describe('when the card is pulled meanwhile', () => {
    const cardFiles = (db: ReturnType<typeof memoryDb>['db'], jobId: number, n: number): ThumbFile[] =>
      Array.from({ length: n }, (_, i) => ({
        rowid: addRow(db, jobId, `${i}.JPG`),
        relpath: `DCIM/100X/${i}.JPG`,
        path: path.join(dir, 'card', 'DCIM', '100X', `${i}.JPG`),
        kind: 'photo' as const,
        ext: 'jpg',
        checksum: sumOf(i),
      }));
    /** A makeThumb that fails as a read of a vanished card does, once its reason is asked for. */
    const unreadable = (): typeof makeThumb => async (_input, _out, _size, warn) => {
      warn?.("ENOENT: no such file or directory, open '/card'");
      return false;
    };

    it('logs one line, not one per file, and starts no further thumbnail once the card is gone', async () => {
      const { db, jobId } = memoryDb();
      const files = cardFiles(db, jobId, 6);
      let calls = 0;
      const make = unreadable();
      const counting: typeof makeThumb = (...args) => {
        calls++;
        return make(...args);
      };
      // The card's folders are not there: it was pulled.
      const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), concurrency: 1, makeThumb: counting }, jobId, files);
      expect(result.made).toBe(0);
      expect(calls).toBe(1);
      expect(linesOf(db, jobId)).toEqual(['warn: Thumbnails stopped: the card was removed (0 of 6 made)']);
    });

    it('takes a card pulled under the checksum read the same way: one line, and no file after it is read', async () => {
      const { db, jobId } = memoryDb();
      const files = cardFiles(db, jobId, 4).map(({ rowid, relpath, path: file, kind, ext }): ThumbFile => ({ rowid, relpath, path: file, kind, ext }));
      const read: string[] = [];
      const hash = (file: string): Promise<string> => {
        read.push(file);
        return Promise.reject(new Error("ENOENT: no such file or directory, open '/card'"));
      };
      const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), concurrency: 1, hash, makeThumb: writing() }, jobId, files);
      expect(result.made).toBe(0);
      expect(read).toEqual([files[0]!.path]);
      expect(linesOf(db, jobId)).toEqual(['warn: Thumbnails stopped: the card was removed (0 of 4 made)']);
    });

    /** `unreadable`, counting its calls. */
    const counted = () => {
      const make = unreadable();
      const counter = { calls: 0 };
      const counting: typeof makeThumb = (...args) => {
        counter.calls++;
        return make(...args);
      };
      return { counter, counting };
    };

    it('ends the files in flight at the pull silently too, and stops the rest, when two are made at once', async () => {
      const { db, jobId } = memoryDb();
      const files = cardFiles(db, jobId, 5);
      const { counter, counting } = counted();
      const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), concurrency: 2, makeThumb: counting }, jobId, files);
      expect(result.made).toBe(0);
      expect(counter.calls).toBe(2);
      expect(linesOf(db, jobId)).toEqual(['warn: Thumbnails stopped: the card was removed (0 of 5 made)']);
    });

    it("stops every remaining file when one file's folder is gone, though the others' folders are there", async () => {
      const { db, jobId } = memoryDb();
      const files = cardFiles(db, jobId, 3);
      // The first file's folder is gone; the others sit in a folder that exists.
      const there = path.join(dir, 'card', 'DCIM', '101X');
      await mkdir(there, { recursive: true });
      files[1] = { ...files[1]!, path: path.join(there, '1.JPG') };
      files[2] = { ...files[2]!, path: path.join(there, '2.JPG') };
      const { counter, counting } = counted();
      const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), concurrency: 1, makeThumb: counting }, jobId, files);
      expect(result.made).toBe(0);
      expect(counter.calls).toBe(1);
      expect(linesOf(db, jobId)).toEqual(['warn: Thumbnails stopped: the card was removed (0 of 3 made)']);
    });

    it('still warns per file for a file that is missing from a card that is there', async () => {
      const { db, jobId } = memoryDb();
      const files = cardFiles(db, jobId, 2);
      await mkdir(path.join(dir, 'card', 'DCIM', '100X'), { recursive: true });
      const result = await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), concurrency: 1, makeThumb: unreadable() }, jobId, files);
      expect(result.made).toBe(0);
      expect(linesOf(db, jobId)).toEqual([
        "warn: No thumbnail for DCIM/100X/0.JPG: ENOENT: no such file or directory, open '/card'",
        "warn: No thumbnail for DCIM/100X/1.JPG: ENOENT: no such file or directory, open '/card'",
        'info: Made 0 of 2 thumbnails',
      ]);
    });
  });

  describe('a cancel meanwhile', () => {
    it('starts no thumbnail once the signal aborts; the one under way still lands', async () => {
      const { db, jobId } = memoryDb();
      const controller = new AbortController();
      let calls = 0;
      const abortingFirst: typeof makeThumb = (input, out, size, warn) => {
        calls++;
        controller.abort('Device removed');
        return writing()(input, out, size, warn);
      };
      const files = Array.from({ length: 4 }, (_, i) => photoOf(db, jobId, `${i}.JPG`, sumOf(i)));

      const result = await thumbsForJob(
        { db, configDir: dir, size: 160, bus: new Bus(), concurrency: 1, signal: controller.signal, makeThumb: abortingFirst },
        jobId,
        files,
      );

      expect(result.made).toBe(1);
      expect(calls).toBe(1);
      expect(flagsOf(db, jobId).map((r) => r.thumb)).toEqual([160, 0, 0, 0]);
      expect(linesOf(db, jobId)).toEqual(['info: Thumbnails stopped by the cancel: 1 of 4 made']);
    });

    it('says nothing for a file whose read the cancel ended', async () => {
      const { db, jobId } = memoryDb();
      const controller = new AbortController();
      const files = [photoOf(db, jobId, 'A.JPG'), photoOf(db, jobId, 'B.JPG')];
      const hash = (_file: string, signal?: AbortSignal): Promise<string> => {
        controller.abort('Cancelled');
        return Promise.reject(signal?.reason ?? new Error('aborted'));
      };

      const result = await thumbsForJob(
        { db, configDir: dir, size: 160, bus: new Bus(), concurrency: 1, signal: controller.signal, hash, makeThumb: writing() },
        jobId,
        files,
      );

      expect([result.made, result.checksums.size]).toEqual([0, 0]);
      expect(linesOf(db, jobId)).toEqual(['info: Thumbnails stopped by the cancel: 0 of 2 made']);
    });

    it('says nothing for a render the cancel ended', async () => {
      const { db, jobId } = memoryDb();
      const controller = new AbortController();
      const file = photoOf(db, jobId, 'A.JPG', sumOf(1));
      const aborted: typeof makeThumb = (_input, _out, _size, warn) => {
        controller.abort('Cancelled');
        warn?.('The operation was aborted');
        return Promise.resolve(false);
      };

      await thumbsForJob({ db, configDir: dir, size: 160, bus: new Bus(), signal: controller.signal, makeThumb: aborted }, jobId, [file]);

      expect(linesOf(db, jobId)).toEqual(['info: Thumbnails stopped by the cancel: 0 of 1 made']);
    });
  });
});

describe('clearThumbs', () => {
  it('removes the thumbs directory, the store and the temp folder with it, and resets every flag', async () => {
    const { db, jobId } = memoryDb();
    const rowid = addRow(db, jobId, 'A.JPG');
    db.update(jobFiles).set({ thumb: 160 }).run();
    await mkdir(path.join(dir, 'thumbs', String(jobId)), { recursive: true });
    await writeFile(thumbPath(dir, jobId, rowid), 'webp');
    await mkdir(path.dirname(storeFile(160, sumOf(1))), { recursive: true });
    await writeFile(storeFile(160, sumOf(1)), 'webp');
    await mkdir(thumbTempDir(dir), { recursive: true });
    await writeFile(path.join(thumbTempDir(dir), 'left.webp'), 'webp');

    await clearThumbs(db, dir);

    expect(existsSync(path.join(dir, 'thumbs'))).toBe(false);
    expect(flagsOf(db, jobId)).toEqual([{ id: rowid, thumb: 0 }]);
  });

  it('is fine when there is no thumbs directory', async () => {
    const { db } = memoryDb();
    await expect(clearThumbs(db, dir)).resolves.toBeUndefined();
  });
});

describe('moveOldThumbs', () => {
  const MOVED = (moved: number, kept: number): string =>
    `Thumbnails: moved ${moved} into the store by checksum; ${kept} stay in their job folders (no checksum)`;

  /** A WebP whose long side is `long` pixels (the other side three quarters of it). */
  const webpOf = (long: number): Promise<Buffer> =>
    sharp({ create: { width: long, height: Math.round(long * 0.75), channels: 3, background: '#808080' } }).webp().toBuffer();

  /** A row of the job an earlier version made a thumbnail for: `thumb = 1`, the checksum when given, and the old file when `webp` is. */
  async function oldRow(db: Db, jobId: number, sum: string | null, webp?: Buffer): Promise<{ id: number; old: string }> {
    const id = addRow(db, jobId, `IMG_${sum ?? 'none'}_${Math.random()}.JPG`);
    db.update(jobFiles).set({ thumb: 1, checksum: sum }).where(eq(jobFiles.id, id)).run();
    const old = thumbPath(dir, jobId, id);
    if (webp !== undefined) {
      await mkdir(path.dirname(old), { recursive: true });
      await writeFile(old, webp);
    }
    return { id, old };
  }

  const rowOf = (db: Db, id: number) => db.select({ thumb: jobFiles.thumb, checksum: jobFiles.checksum }).from(jobFiles).where(eq(jobFiles.id, id)).get();

  /** A second job, for rows of another job with a thumbnail of their own. */
  const otherJob = (db: Db): number => db.insert(jobs).values({ volume_id: 'v1', status: 'done' }).returning({ id: jobs.id }).get().id;

  it('files an old thumbnail in the store under its checksum, removes the old file and points the row at the store', async () => {
    const { db, jobId } = memoryDb();
    const lines: string[] = [];
    const webp = await webpOf(160);
    const { id, old } = await oldRow(db, jobId, sumOf(1), webp);

    const result = await moveOldThumbs(db, dir, 160, (line) => lines.push(line));

    expect(result).toEqual({ moved: 1, kept: 0 });
    expect(rowOf(db, id)).toEqual({ thumb: 160, checksum: sumOf(1) });
    expect(await readFile(storeFile(160, sumOf(1)))).toEqual(webp);
    expect(existsSync(old)).toBe(false);
    expect(lines).toEqual([MOVED(1, 0)]);
  });

  it('replaces an empty file at the store path with the old thumbnail, which is removed only once its bytes are in the store', async () => {
    const { db, jobId } = memoryDb();
    const webp = await webpOf(160);
    const { id, old } = await oldRow(db, jobId, sumOf(1), webp);
    await mkdir(path.dirname(storeFile(160, sumOf(1))), { recursive: true });
    await writeFile(storeFile(160, sumOf(1)), '');

    const result = await moveOldThumbs(db, dir, 160, () => undefined);

    expect(result).toEqual({ moved: 1, kept: 0 });
    expect(rowOf(db, id)).toEqual({ thumb: 160, checksum: sumOf(1) });
    expect(await readFile(storeFile(160, sumOf(1)))).toEqual(webp);
    expect(existsSync(old)).toBe(false);
  });

  it('lets a real file at the store path win over the old thumbnail, which is removed', async () => {
    const { db, jobId } = memoryDb();
    const { id, old } = await oldRow(db, jobId, sumOf(1), await webpOf(160));
    await mkdir(path.dirname(storeFile(160, sumOf(1))), { recursive: true });
    await writeFile(storeFile(160, sumOf(1)), 'already there');

    await moveOldThumbs(db, dir, 160, () => undefined);

    expect(rowOf(db, id)).toEqual({ thumb: 160, checksum: sumOf(1) });
    expect(await readFile(storeFile(160, sumOf(1)), 'utf8')).toBe('already there');
    expect(existsSync(old)).toBe(false);
  });

  it('files each old thumbnail under its own size, the setting being only the fallback', async () => {
    const { db, jobId } = memoryDb();
    const small = await oldRow(db, jobId, sumOf(1), await webpOf(160));
    const large = await oldRow(db, jobId, sumOf(2), await webpOf(256));

    await moveOldThumbs(db, dir, 128, () => undefined);

    expect(rowOf(db, small.id)?.thumb).toBe(160);
    expect(rowOf(db, large.id)?.thumb).toBe(256);
    expect(existsSync(storeFile(160, sumOf(1)))).toBe(true);
    expect(existsSync(storeFile(256, sumOf(2)))).toBe(true);
    expect(existsSync(storeFile(128, sumOf(1)))).toBe(false);
  });

  it('takes the long side of a portrait thumbnail, and keeps it within 64 and 512', async () => {
    const { db, jobId } = memoryDb();
    const portrait = await sharp({ create: { width: 120, height: 200, channels: 3, background: '#808080' } }).webp().toBuffer();
    const tiny = await oldRow(db, jobId, sumOf(1), await webpOf(20));
    const huge = await oldRow(db, jobId, sumOf(2), await webpOf(900));
    const tall = await oldRow(db, jobId, sumOf(3), portrait);

    await moveOldThumbs(db, dir, 160, () => undefined);

    expect([tiny, huge, tall].map((r) => rowOf(db, r.id)?.thumb)).toEqual([64, 512, 200]);
  });

  describe('a file whose header cannot be read', () => {
    it('points the row at the store file of the setting when there is one, and removes the unreadable file', async () => {
      const { db, jobId } = memoryDb();
      const { id, old } = await oldRow(db, jobId, sumOf(1), Buffer.from('not a picture'));
      await mkdir(path.dirname(storeFile(256, sumOf(1))), { recursive: true });
      await writeFile(storeFile(256, sumOf(1)), 'real thumbnail');

      const result = await moveOldThumbs(db, dir, 256, () => undefined);

      expect(result.moved).toBe(1);
      expect(rowOf(db, id)?.thumb).toBe(256);
      expect(await readFile(storeFile(256, sumOf(1)), 'utf8')).toBe('real thumbnail');
      expect(existsSync(old)).toBe(false);
    });

    it('marks the row as having none when the store has no file of the setting, files nothing, and removes the unreadable file', async () => {
      const { db, jobId } = memoryDb();
      const { id, old } = await oldRow(db, jobId, sumOf(1), Buffer.from('not a picture'));

      const result = await moveOldThumbs(db, dir, 256, () => undefined);

      expect(result).toEqual({ moved: 0, kept: 0 });
      expect(rowOf(db, id)?.thumb).toBe(0);
      expect(existsSync(old)).toBe(false);
      expect(await filesUnder(path.join(dir, 'thumbs'))).toEqual([]);
    });
  });

  it('gives two rows of one content a single store file', async () => {
    const { db, jobId } = memoryDb();
    const webp = await webpOf(160);
    const first = await oldRow(db, jobId, sumOf(1), webp);
    const second = await oldRow(db, otherJob(db), sumOf(1), webp);

    const result = await moveOldThumbs(db, dir, 160, () => undefined);

    expect(result.moved).toBe(2);
    expect([first, second].map((r) => rowOf(db, r.id)?.thumb)).toEqual([160, 160]);
    expect(await filesUnder(path.join(dir, 'thumbs'))).toEqual([`by-checksum/160/ab/${sumOf(1)}.webp`]);
  });

  it('points a row at the store file when its old file is already gone (something else removed it)', async () => {
    const { db, jobId } = memoryDb();
    const { id } = await oldRow(db, jobId, sumOf(1));
    await mkdir(path.dirname(storeFile(160, sumOf(1))), { recursive: true });
    await writeFile(storeFile(160, sumOf(1)), 'webp');

    const result = await moveOldThumbs(db, dir, 160, () => undefined);

    expect(result.moved).toBe(1);
    expect(rowOf(db, id)?.thumb).toBe(160);
    expect(await readFile(storeFile(160, sumOf(1)), 'utf8')).toBe('webp');
  });

  it('keeps the store file it finds and removes the old file of a row whose content is there already', async () => {
    const { db, jobId } = memoryDb();
    const { id, old } = await oldRow(db, jobId, sumOf(1), await webpOf(160));
    await mkdir(path.dirname(storeFile(160, sumOf(1))), { recursive: true });
    await writeFile(storeFile(160, sumOf(1)), 'made later');

    await moveOldThumbs(db, dir, 160, () => undefined);

    expect(rowOf(db, id)?.thumb).toBe(160);
    expect(await readFile(storeFile(160, sumOf(1)), 'utf8')).toBe('made later');
    expect(existsSync(old)).toBe(false);
  });

  it('marks a row with neither file as having none, and says nothing for it', async () => {
    const { db, jobId } = memoryDb();
    const lines: string[] = [];
    const { id } = await oldRow(db, jobId, sumOf(1));

    const result = await moveOldThumbs(db, dir, 160, (line) => lines.push(line));

    expect(result).toEqual({ moved: 0, kept: 0 });
    expect(rowOf(db, id)).toEqual({ thumb: 0, checksum: sumOf(1) });
    expect(lines).toEqual([]);
  });

  it('leaves a row with no checksum, and its file, where they are, and counts it', async () => {
    const { db, jobId } = memoryDb();
    const lines: string[] = [];
    const bare = await oldRow(db, jobId, null, await webpOf(160));
    const moving = await oldRow(db, jobId, sumOf(1), await webpOf(160));

    const result = await moveOldThumbs(db, dir, 160, (line) => lines.push(line));

    expect(result).toEqual({ moved: 1, kept: 1 });
    expect(rowOf(db, bare.id)).toEqual({ thumb: 1, checksum: null });
    expect(existsSync(bare.old)).toBe(true);
    expect(rowOf(db, moving.id)?.thumb).toBe(160);
    expect(lines).toEqual([MOVED(1, 1)]);
  });

  it('counts a checksum the store would refuse as a row that stays, and leaves it alone', async () => {
    const { db, jobId } = memoryDb();
    const odd = await oldRow(db, jobId, 'not-a-checksum', await webpOf(160));

    const result = await moveOldThumbs(db, dir, 160, () => undefined);

    expect(result).toEqual({ moved: 0, kept: 1 });
    expect(rowOf(db, odd.id)?.thumb).toBe(1);
    expect(existsSync(odd.old)).toBe(true);
  });

  it('moves nothing and writes no line the second time', async () => {
    const { db, jobId } = memoryDb();
    await oldRow(db, jobId, sumOf(1), await webpOf(160));
    await oldRow(db, jobId, null, await webpOf(160));
    await moveOldThumbs(db, dir, 160, () => undefined);
    const again: string[] = [];

    const result = await moveOldThumbs(db, dir, 160, (line) => again.push(line));

    expect(result).toEqual({ moved: 0, kept: 1 });
    expect(again).toEqual([]);
  });

  it('works through more rows than one batch holds', async () => {
    const { db, jobId } = memoryDb();
    const rows = Array.from({ length: 1_203 }, (_, i) => ({ job_id: jobId, relpath: `IMG_${i}.JPG`, status: 'imported' as const, thumb: 1, checksum: sumOf(i) }));
    for (let at = 0; at < rows.length; at += 400) db.insert(jobFiles).values(rows.slice(at, at + 400)).run();

    const result = await moveOldThumbs(db, dir, 160, () => undefined);

    expect(result).toEqual({ moved: 0, kept: 0 });
    expect(db.select({ id: jobFiles.id }).from(jobFiles).where(eq(jobFiles.thumb, 0)).all()).toHaveLength(1_203);
  }, 20_000); // the rows cross a batch of the move, and each row is real file work

  it('copies the file into the store, through the temp folder, where a hard link is refused', async () => {
    const { db, jobId } = memoryDb();
    const webp = await webpOf(160);
    const { id, old } = await oldRow(db, jobId, sumOf(1), webp);
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('cross-device link'), { code: 'EXDEV' }));

    const result = await moveOldThumbs(db, dir, 160, () => undefined);

    expect(result.moved).toBe(1);
    expect(rowOf(db, id)?.thumb).toBe(160);
    expect(await readFile(storeFile(160, sumOf(1)))).toEqual(webp);
    expect(existsSync(old)).toBe(false);
    expect(await filesUnder(thumbTempDir(dir))).toEqual([]);
  });

  it('takes a store file another row put there meanwhile as found', async () => {
    const { db, jobId } = memoryDb();
    const { id, old } = await oldRow(db, jobId, sumOf(1), await webpOf(160));
    vi.mocked(link).mockImplementationOnce(async () => {
      await mkdir(path.dirname(storeFile(160, sumOf(1))), { recursive: true });
      await writeFile(storeFile(160, sumOf(1)), 'put there');
      throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    });

    const result = await moveOldThumbs(db, dir, 160, () => undefined);

    expect(result.moved).toBe(1);
    expect(rowOf(db, id)?.thumb).toBe(160);
    expect(existsSync(old)).toBe(false);
  });

  it('leaves a row whose move fails as it was, says how many and why once, and moves it at the next run', async () => {
    const { db, jobId } = memoryDb();
    const lines: string[] = [];
    const { id, old } = await oldRow(db, jobId, sumOf(1), await webpOf(160));
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));

    const first = await moveOldThumbs(db, dir, 160, (line) => lines.push(line));

    expect(first).toEqual({ moved: 0, kept: 0 });
    expect(rowOf(db, id)?.thumb).toBe(1);
    expect(existsSync(old)).toBe(true);
    expect(lines).toEqual(['Thumbnails: 1 could not be moved into the store and will be tried again at the next start: denied']);

    lines.length = 0;
    const second = await moveOldThumbs(db, dir, 160, (line) => lines.push(line));

    expect(second.moved).toBe(1);
    expect(rowOf(db, id)?.thumb).toBe(160);
    expect(existsSync(old)).toBe(false);
    expect(lines).toEqual([MOVED(1, 0)]);
  });

  it('gives the first reason when several rows fail, and the moved line too when others moved', async () => {
    const { db, jobId } = memoryDb();
    const lines: string[] = [];
    const webp = await webpOf(160);
    await oldRow(db, jobId, sumOf(1), webp);
    await oldRow(db, jobId, sumOf(2), webp);
    await oldRow(db, jobId, sumOf(3), webp);
    vi.mocked(link)
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));

    const result = await moveOldThumbs(db, dir, 160, (line) => lines.push(line));

    expect(result.moved).toBe(1);
    expect(lines).toEqual([MOVED(1, 0), 'Thumbnails: 2 could not be moved into the store and will be tried again at the next start: denied']);
  });

  it('steps over rows that fail in one batch and still moves a row of the next', async () => {
    const { db, jobId } = memoryDb();
    const webp = await webpOf(160);
    const rows = Array.from({ length: 520 }, (_, i) => ({ job_id: jobId, relpath: `IMG_${i}.JPG`, status: 'imported' as const, thumb: 1, checksum: sumOf(i) }));
    for (let at = 0; at < rows.length; at += 400) db.insert(jobFiles).values(rows.slice(at, at + 400)).run();
    const ids = db.select({ id: jobFiles.id }).from(jobFiles).orderBy(jobFiles.id).all().map((r) => r.id);
    const failing = ids.slice(0, 3);
    const later = ids[510]!;
    for (const id of [...failing, later]) {
      await mkdir(path.dirname(thumbPath(dir, jobId, id)), { recursive: true });
      await writeFile(thumbPath(dir, jobId, id), webp);
    }
    for (let n = 0; n < 3; n += 1) vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));

    const result = await moveOldThumbs(db, dir, 160, () => undefined);

    expect(result.moved).toBe(1);
    expect(rowOf(db, later)?.thumb).toBe(160);
    expect(failing.map((id) => rowOf(db, id)?.thumb)).toEqual([1, 1, 1]);
  }, 20_000); // the rows cross a batch of the move, and each row is real file work

  describe('with a signal', () => {
    it('moves nothing, and leaves the rows as they are, when it has fired already', async () => {
      const { db, jobId } = memoryDb();
      const lines: string[] = [];
      const { id, old } = await oldRow(db, jobId, sumOf(1), await webpOf(160));
      const stop = new AbortController();
      stop.abort();

      const result = await moveOldThumbs(db, dir, 160, (line) => lines.push(line), stop.signal);

      expect(result).toEqual({ moved: 0, kept: 0 });
      expect(rowOf(db, id)?.thumb).toBe(1);
      expect(existsSync(old)).toBe(true);
      expect(lines).toEqual([]);
    });

    it('starts no batch after it fires, and lets the rows in flight finish', async () => {
      const { db, jobId } = memoryDb();
      const webp = await webpOf(160);
      const rows = Array.from({ length: 520 }, (_, i) => ({ job_id: jobId, relpath: `IMG_${i}.JPG`, status: 'imported' as const, thumb: 1, checksum: sumOf(i) }));
      for (let at = 0; at < rows.length; at += 400) db.insert(jobFiles).values(rows.slice(at, at + 400)).run();
      const ids = db.select({ id: jobFiles.id }).from(jobFiles).orderBy(jobFiles.id).all().map((r) => r.id);
      const first = ids[0]!;
      const second = ids[510]!;
      for (const id of [first, second]) {
        await mkdir(path.dirname(thumbPath(dir, jobId, id)), { recursive: true });
        await writeFile(thumbPath(dir, jobId, id), webp);
      }
      const stop = new AbortController();
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      vi.mocked(link).mockImplementationOnce((from, to) => {
        stop.abort();
        return actual.link(from, to);
      });

      const result = await moveOldThumbs(db, dir, 160, () => undefined, stop.signal);

      expect(result.moved).toBe(1);
      expect(rowOf(db, first)?.thumb).toBe(160);
      expect(rowOf(db, second)?.thumb).toBe(1);
      expect(existsSync(thumbPath(dir, jobId, second))).toBe(true);
    }, 20_000); // the rows cross a batch of the move, and each row is real file work
  });

  it('leaves a row that something changed while it was moved as it is, counts it nowhere, and keeps its old file', async () => {
    const { db, jobId } = memoryDb();
    const lines: string[] = [];
    const { id, old } = await oldRow(db, jobId, sumOf(1), await webpOf(160));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(link).mockImplementationOnce((from, to) => {
      db.update(jobFiles).set({ thumb: 0 }).where(eq(jobFiles.id, id)).run();
      return actual.link(from, to);
    });

    const result = await moveOldThumbs(db, dir, 160, (line) => lines.push(line));

    expect(result).toEqual({ moved: 0, kept: 0 });
    expect(rowOf(db, id)?.thumb).toBe(0);
    expect(existsSync(old)).toBe(true);
    expect(lines).toEqual([]);
  });

  it('removes the job folders it emptied, and never a folder that is not a job, or one that still holds a file', async () => {
    const { db, jobId } = memoryDb();
    const { old } = await oldRow(db, jobId, sumOf(1), await webpOf(160));
    const bare = await oldRow(db, otherJob(db), null, await webpOf(160));
    const stray = path.join(dir, 'thumbs', 'notes');
    await mkdir(stray, { recursive: true });

    await moveOldThumbs(db, dir, 160, () => undefined);

    expect(existsSync(path.dirname(old))).toBe(false);
    expect(existsSync(path.dirname(bare.old))).toBe(true);
    expect(existsSync(stray)).toBe(true);
    expect(existsSync(path.join(dir, 'thumbs', 'by-checksum'))).toBe(true);
  });

  it('is fine with no thumbs folder and no rows', async () => {
    const { db } = memoryDb();
    await expect(moveOldThumbs(db, dir, 160, () => undefined)).resolves.toEqual({ moved: 0, kept: 0 });
  });
});

describe('the docs of the move of the old thumbnails', () => {
  const OPERATIONS = fileURLToPath(new URL('../../../docs/operations.md', import.meta.url));
  const CHANGELOG = fileURLToPath(new URL('../../../CHANGELOG.md', import.meta.url));

  it('operations.md quotes the two lines the move writes, as the code words them', async () => {
    const { db, jobId } = memoryDb();
    const lines: string[] = [];
    const webp = await sharp({ create: { width: 160, height: 120, channels: 3, background: '#808080' } }).webp().toBuffer();
    for (const n of [1, 2]) {
      const row = addRow(db, jobId, `IMG_${n}.JPG`);
      db.update(jobFiles).set({ thumb: 1, checksum: sumOf(n) }).where(eq(jobFiles.id, row)).run();
      await mkdir(path.dirname(thumbPath(dir, jobId, row)), { recursive: true });
      await writeFile(thumbPath(dir, jobId, row), webp);
    }
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await moveOldThumbs(db, dir, 160, (line) => lines.push(line));
    const [moved, failed] = lines;
    const docs = await readFile(OPERATIONS, 'utf8');

    expect(moved!.replace('moved 1 ', 'moved N ').replace('; 0 stay', '; K stay')).toBe(
      'Thumbnails: moved N into the store by checksum; K stay in their job folders (no checksum)',
    );
    expect(docs).toContain('`Thumbnails: moved N into the store by checksum; K stay in their job folders (no checksum)`');
    expect(failed!.replace('Thumbnails: 1 ', 'Thumbnails: N ').replace('denied', '<reason>')).toBe(
      'Thumbnails: N could not be moved into the store and will be tried again at the next start: <reason>',
    );
    expect(docs).toContain('`Thumbnails: N could not be moved into the store and will be tried again at the next start: <reason>`');
  });

  it('operations.md says the move is in the background, under each file\'s own size, and that a stop ends it at a batch', async () => {
    const docs = (await readFile(OPERATIONS, 'utf8')).replaceAll(/\s+/g, ' ');
    expect(docs).toContain('moves each into the store under its own size, in the background');
    expect(docs).toContain('a stop ends the move at the end of a batch and the next start goes on');
  });

  it('the changelog says the old thumbnails move into the store at the first start, each under its own size', async () => {
    const changelog = (await readFile(CHANGELOG, 'utf8')).replaceAll(/\s+/g, ' ');
    expect(changelog).toContain('the thumbnails an earlier version made per job move into that store at the first start, each under its own size');
  });
});

describe('thumbnails after an import, through the worker', () => {
  const DCIM = 'DCIM/100TEST';
  let worker: TestWorker;

  beforeAll(async () => {
    worker = await startWorker({
      prepare: async (fakeDir) => {
        for (const card of ['off', 'on']) {
          const cardDir = path.join(fakeDir, card, ...DCIM.split('/'));
          await mkdir(cardDir, { recursive: true });
          await writeTinyJpeg(path.join(cardDir, 'A.JPG'), { DateTimeOriginal: '2026:10:23 14:30:01' });
          await solidImage(path.join(cardDir, 'B.PNG'), 400, 300, 'png');
          await writeFile(path.join(cardDir, 'C.JPG'), '');
          await writeTinyMp4(path.join(cardDir, 'D.MP4'));
        }
      },
    });
    await worker.waitFor(
      (s) => ['fake-off', 'fake-on'].every((id) => s.devices.some((d) => d.id === id && d.state === 'waiting')),
      15_000,
    );
  }, 60_000);

  afterAll(async () => {
    await worker?.stop();
  });

  /** One folder exporter into `root`; auto-import off, so jobs start by hand. */
  function configure(root: string, general: Record<string, unknown>): void {
    const doc = {
      version: 1,
      general: { auto_import: false, ...general },
      exporters: [{ id: 'nas', type: 'folder', name: 'NAS', enabled: true, order: 0, config: { root } }],
      notifiers: [],
    };
    worker.db.update(settings).set({ value: JSON.stringify(doc) }).where(eq(settings.key, 'app')).run();
    worker.settings.reload();
  }

  async function importCard(volumeId: string): Promise<JobRow> {
    const id = await worker.queue.enqueue(volumeId, 'manual');
    await worker.queue.drain();
    return worker.db.select().from(jobs).where(eq(jobs.id, id)).get()!;
  }

  const rowsOf = (jobId: number) =>
    worker.db.select().from(jobFiles).where(eq(jobFiles.job_id, jobId)).all();

  it('makes no thumbs/ dir with thumbnails off', async () => {
    configure(path.join(worker.configDir, 'nas-off'), { thumbnails: false });
    const job = await importCard('fake-off');

    expect(job.status).toBe('success');
    expect(existsSync(path.join(worker.configDir, 'thumbs'))).toBe(false);
    expect(rowsOf(job.id).map((r) => r.thumb)).toEqual([0, 0, 0, 0]);
  }, 15_000); // a whole import under the lane's load (0.6 s measured)

  it('files a thumb_size WebP by content for each photo it can read and flags its row with the size', async () => {
    configure(path.join(worker.configDir, 'nas-on'), { thumbnails: true, thumb_size: 64 });
    const job = await importCard('fake-on');

    expect(job.status).toBe('success');
    const rows = rowsOf(job.id);
    const thumbs = Object.fromEntries(rows.map((r) => [path.posix.basename(r.relpath!), r.thumb]));
    // The 0-byte JPEG cannot be decoded and the clip is not playable (or there is no ffmpeg).
    expect(thumbs).toEqual({ 'A.JPG': 64, 'B.PNG': 64, 'C.JPG': 0, 'D.MP4': 0 });
    for (const row of rows.filter((r) => r.thumb === 64)) {
      const meta = await metaOf(thumbStorePath(worker.configDir, 64, row.checksum!));
      expect(meta.format).toBe('webp');
      expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBe(64);
    }
    expect(await filesUnder(path.join(worker.configDir, 'thumbs'))).toHaveLength(2);
  }, 15_000); // a whole import with real libvips under the lane's load (0.6 s measured)
});
