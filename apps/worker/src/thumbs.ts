import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import pLimit from 'p-limit';
import sharp from 'sharp';
import { jobFiles } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { RAW_EXTENSIONS } from '@aim/core/layout';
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
/** Formats sharp reads directly (HEIC only where its libvips has an HEVC decoder). */
const SHARP_EXTENSIONS = new Set(['jpg', 'jpeg', 'heic', 'heif', 'png']);
const FFMPEG_TIMEOUT_MS = 30_000;
/** Room for one PNG frame of an 8K clip. */
const FRAME_MAX_BYTES = 128 * 1024 * 1024;

/** `<configDir>/thumbs/<jobId>/<rowid>.webp` */
export function thumbPath(configDir: string, jobId: number, rowid: number): string {
  return path.join(configDir, 'thumbs', String(jobId), `${rowid}.webp`);
}

/**
 * Writes the WebP from image bytes. Always from a buffer, never a path: libvips keeps the files
 * it read open in its cache, which would hold the card busy at unmount. A truncated or damaged
 * image still gives a thumbnail of what decodes (`failOn: 'none'`), as photo galleries do.
 */
async function writeWebp(image: Buffer, out: string, size: number): Promise<void> {
  await mkdir(path.dirname(out), { recursive: true });
  await sharp(image, { failOn: 'none' })
    .rotate()
    .resize(size, size, { fit: 'inside' })
    .webp({ quality: WEBP_QUALITY })
    .toFile(out);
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
 * The camera's embedded JPEG, so no RAW decoding is needed: `PreviewImage`, else the smaller
 * `ThumbnailImage`. R121: exiftool writes it to a temp file beside the thumb, removed here.
 */
async function fromPreview(src: string, out: string, size: number): Promise<boolean> {
  const temp = `${out}.preview`;
  try {
    const found = (await extracted('PreviewImage', src, temp)) || (await extracted('ThumbnailImage', src, temp));
    if (!found) return false;
    await writeWebp(await readFile(temp), out, size);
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
  const ext = input.ext.toLowerCase();
  if (RAW_EXTENSIONS.has(ext)) return fromPreview(input.path, out, size);
  if (!SHARP_EXTENSIONS.has(ext)) return false;
  await writeWebp(await readFile(input.path), out, size);
  return true;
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
