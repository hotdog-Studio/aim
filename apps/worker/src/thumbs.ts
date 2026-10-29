import { mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import pLimit from 'p-limit';
import sharp from 'sharp';
import { jobFiles } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import { thumbPath } from '@aim/core/media';
import type { Bus } from './bus.ts';
import { jobLogger } from './context.ts';
import { getExiftool } from './dates.ts';
import { commandExists, run } from './sys.ts';

export interface ThumbInput {
  path: string;
  kind: 'photo' | 'video';
  /** Without the dot, in any case. */
  ext: string;
}

export interface ThumbFile extends ThumbInput {
  /** The file's `job_files.id`. */
  rowid: number;
}

export interface ThumbsDeps {
  db: Db;
  configDir: string;
  size: number;
  bus: Bus;
  /** Thumbnails made at once; default 2. */
  concurrency?: number;
  /** Once aborted (a cancel, a pulled card) no further thumbnail starts. */
  signal?: AbortSignal;
  /** Test seam. */
  makeThumb?: typeof makeThumb;
}

const DEFAULT_SIZE = 160;
const DEFAULT_CONCURRENCY = 2;
const WEBP_QUALITY = 60;
/**
 * EXIF orientation → whether to mirror the image left to right and the clockwise turn after it
 * that shows it upright. sharp mirrors first and then turns, whatever the call order (its typings
 * say otherwise; the orientation test checks this table against libvips' own auto-orient).
 */
const UPRIGHT: ReadonlyMap<number, { flop: boolean; angle: number }> = new Map([
  [1, { flop: false, angle: 0 }],
  [2, { flop: true, angle: 0 }],
  [3, { flop: false, angle: 180 }],
  [4, { flop: true, angle: 180 }],
  [5, { flop: true, angle: 270 }],
  [6, { flop: false, angle: 90 }],
  [7, { flop: true, angle: 90 }],
  [8, { flop: false, angle: 270 }],
]);
/**
 * ffmpeg at `-ss 1` answers in well under a second on healthy media. Well inside the SIGTERM
 * grace (30 s): the two runs in flight at a shutdown must not hold a landed job until the drain
 * gives up on it and marks it interrupted.
 */
const FFMPEG_TIMEOUT_MS = 10_000;
/** Room for one PNG frame of an 8K clip. */
const FRAME_MAX_BYTES = 128 * 1024 * 1024;
/** The most a photo is read whole for sharp: generous for any still, short of a recording or a clip under a photo extension. */
const STILL_MAX_BYTES = 256 * 1024 * 1024;
/**
 * How each still format sharp may decode starts: every part at its offset, in latin1 (one char
 * per byte). ISO-BMFF (`ftyp`) is HEIC, HEIF and AVIF, and also MP4: the size cap stops a clip.
 */
const STILL_SIGNATURES: ReadonlyArray<ReadonlyArray<readonly [offset: number, bytes: string]>> = [
  [[0, '\xff\xd8\xff']], // JPEG
  [[0, '\x89PNG']],
  [[0, 'GIF8']],
  [[0, 'RIFF'], [8, 'WEBP']],
  [[0, 'II*\x00']], // TIFF, little-endian
  [[0, 'MM\x00*']], // TIFF, big-endian
  [[0, 'BM']],
  [[4, 'ftyp']],
];
const SIGNATURE_BYTES = 12;

/**
 * Writes the WebP from image bytes, upright by `orientation` when given, else by the image's own
 * EXIF orientation. Always from a buffer, never a path: libvips keeps the files it read open in
 * its cache, which would hold the card busy at unmount. A truncated or damaged image still gives
 * a thumbnail of what decodes (`failOn: 'none'`), as photo galleries do.
 */
async function writeWebp(image: Buffer, out: string, size: number, orientation?: number): Promise<void> {
  await mkdir(path.dirname(out), { recursive: true });
  const turn = orientation === undefined ? undefined : UPRIGHT.get(orientation);
  const input = sharp(image, { failOn: 'none' });
  const upright = turn === undefined ? input.rotate() : input.flop(turn.flop).rotate(turn.angle);
  await upright
    .resize(size, size, { fit: 'inside' })
    .webp({ quality: WEBP_QUALITY })
    .toFile(out);
}

/**
 * The photo's bytes when they are a still worth handing to sharp: a still image's signature and
 * at most STILL_MAX_BYTES. Anything else (a `.wav` or `.webm` added to the extensions) is never
 * read whole, so a 2 GB recording is no 2 GB buffer.
 */
async function stillBytes(src: string): Promise<Buffer | undefined> {
  const handle = await open(src);
  try {
    if ((await handle.stat()).size > STILL_MAX_BYTES) return undefined;
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(SIGNATURE_BYTES), 0, SIGNATURE_BYTES, 0);
    const head = buffer.toString('latin1', 0, bytesRead);
    if (!STILL_SIGNATURES.some((parts) => parts.every(([at, bytes]) => head.startsWith(bytes, at)))) return undefined;
  } finally {
    await handle.close();
  }
  return readFile(src);
}

/** The photo as sharp decodes it; false when it is no still or sharp cannot decode it (the caller then tries the embedded preview). */
async function fromImage(src: string, out: string, size: number): Promise<boolean> {
  try {
    const image = await stillBytes(src);
    if (image === undefined) return false;
    await writeWebp(image, out, size);
    return true;
  } catch {
    return false; // a format this libvips cannot decode (HEVC HEIC), or unreadable
  }
}

/** The file's EXIF Orientation (1–8); its embedded preview is stored as the sensor saw it. */
async function orientationOf(src: string): Promise<number | undefined> {
  try {
    const { Orientation } = await getExiftool().read(src, { readArgs: ['-fast'] });
    return typeof Orientation === 'number' ? Orientation : undefined;
  } catch {
    return undefined; // unreadable tags: the preview's own orientation, if any, is used
  }
}

async function extracted(tag: 'PreviewImage' | 'ThumbnailImage', src: string, dest: string): Promise<boolean> {
  try {
    await rm(dest, { force: true }); // exiftool will not write over an existing file
    await getExiftool().extractBinaryTag(tag, src, dest);
    return true;
  } catch {
    return false; // no such tag (exiftool reports "0 output files created"), or unreadable
  }
}

/**
 * The camera's embedded JPEG, so no RAW (or HEVC) decoding is needed: `PreviewImage`, else the
 * smaller `ThumbnailImage`, turned upright by the file's own orientation, which the preview does
 * not carry. R121: exiftool writes it to a temp file beside the thumb, removed here.
 */
async function fromPreview(src: string, out: string, size: number): Promise<boolean> {
  const temp = `${out}.preview`;
  try {
    const found = (await extracted('PreviewImage', src, temp)) || (await extracted('ThumbnailImage', src, temp));
    if (!found) return false;
    await writeWebp(await readFile(temp), out, size, await orientationOf(src));
    return true;
  } finally {
    await rm(temp, { force: true });
  }
}

/** One frame at 1 s as PNG on stdout, read as latin1 so the bytes come back intact. */
async function fromVideo(src: string, out: string, size: number): Promise<boolean> {
  if (!(await commandExists('ffmpeg'))) return false;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-ss', '1', '-i', src, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-',
  ];
  const opts = { encoding: 'latin1', timeoutMs: FFMPEG_TIMEOUT_MS, maxBuffer: FRAME_MAX_BYTES } as const;
  const { stdout } = await run('ffmpeg', args, opts);
  await writeWebp(Buffer.from(stdout, 'latin1'), out, size);
  return true;
}

async function render(input: ThumbInput, out: string, size: number): Promise<boolean> {
  if (input.kind === 'video') return fromVideo(input.path, out, size);
  if (RAW_EXTENSIONS.has(input.ext.toLowerCase())) return fromPreview(input.path, out, size);
  // Any other photo by its content (a still's signature, so `.insp` reads as the JPEG it is); one
  // that is no still, or that sharp cannot decode (HEVC HEIC on the prebuilt libvips), gives its
  // embedded preview.
  return (await fromImage(input.path, out, size)) || fromPreview(input.path, out, size);
}

/**
 * A `size` px WebP of the photo or video at `input.path`, written to `out`. False, never a throw,
 * when the file cannot be read or decoded, a RAW has no embedded preview, or ffmpeg is missing or
 * fails; no file is left at `out` then.
 */
export async function makeThumb(input: ThumbInput, out: string, size = DEFAULT_SIZE): Promise<boolean> {
  const made = await render(input, out, size).catch(() => false);
  if (!made) await rm(out, { force: true }).catch(() => undefined);
  return made;
}

/**
 * Thumbnails for a job's landed files, `concurrency` at a time; each one made sets its row's
 * `job_files.thumb`. Stops starting new ones once `signal` aborts. Resolves with how many were made.
 */
export async function thumbsForJob(deps: ThumbsDeps, jobId: number, files: ThumbFile[]): Promise<number> {
  const limit = pLimit(deps.concurrency ?? DEFAULT_CONCURRENCY);
  const make = deps.makeThumb ?? makeThumb;
  let made = 0;
  let stopped = false;
  await Promise.all(
    files.map((file) =>
      limit(async () => {
        if (deps.signal?.aborted) {
          stopped = true;
          return;
        }
        if (!(await make(file, thumbPath(deps.configDir, jobId, file.rowid), deps.size))) return;
        deps.db.update(jobFiles).set({ thumb: 1 }).where(eq(jobFiles.id, file.rowid)).run();
        made++;
      }),
    ),
  );
  const log = jobLogger(deps.db, deps.bus, jobId);
  if (stopped) log('info', `Thumbnails stopped by the cancel: ${made} of ${files.length} made`);
  else log('info', `Made ${made} of ${files.length} thumbnails`);
  return made;
}

/** Removes every thumbnail and marks every file as having none. */
export async function clearThumbs(db: Db, configDir: string): Promise<void> {
  await rm(path.join(configDir, 'thumbs'), { recursive: true, force: true });
  db.update(jobFiles).set({ thumb: 0 }).run();
}
