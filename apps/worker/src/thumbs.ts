import { access, mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import pLimit from 'p-limit';
import sharp from 'sharp';
import { jobFiles } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import { thumbStorePath } from '@aim/core/media';
import type { MediaKind } from '@aim/core/media';
import type { Bus } from './bus.ts';
import { jobLogger } from './context.ts';
import { messageOf } from './errors.ts';
import { renameRetry } from './fsutil.ts';
import { hashFile } from './hash.ts';
import { extractPreview, orientationOf, UPRIGHT } from './previews.ts';
import { commandExists, run } from './sys.ts';
import { leftOutMessage, leftOutWords, sayOnce } from './tools.ts';

export interface ThumbInput {
  path: string;
  kind: MediaKind;
  /** Without the dot, in any case. */
  ext: string;
}

export interface ThumbFile extends ThumbInput {
  /** The file's `job_files.id`. */
  rowid: number;
  /** Names the file in the job log. */
  relpath: string;
  /** The file's XXH128 when it already carries one: it is not read in full again for its thumbnail's key. */
  checksum?: string;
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
  /** The file's XXH128, read in full; default `hashFile`'s. Called with `signal`. */
  hash?: (path: string, signal?: AbortSignal) => Promise<string>;
  /** Called after each file with how many are done, whether it got a thumbnail or not. */
  onDone?: (done: number) => void;
  /** Test seam. */
  makeThumb?: typeof makeThumb;
  /** Where the one line a worker run says about video thumbnails skipped because ffmpeg was left out at install goes. Default `console.warn`. */
  say?: (line: string) => void;
}

const DEFAULT_SIZE = 160;
const DEFAULT_CONCURRENCY = 2;
const WEBP_QUALITY = 60;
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

/** A failure's reason as one log line: libvips repeats its message over several, ffmpeg's stderr may run on. */
const reasonOf = (e: unknown): string => messageOf(e).split('\n', 1)[0]!.trim();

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
 * at most STILL_MAX_BYTES; else why not. Anything else (a `.wav` or `.webm` added to the
 * extensions) is never read whole, so a 2 GB recording is no 2 GB buffer.
 */
async function stillBytes(src: string): Promise<Buffer | string> {
  const handle = await open(src);
  try {
    if ((await handle.stat()).size > STILL_MAX_BYTES) return 'too large for a still image';
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(SIGNATURE_BYTES), 0, SIGNATURE_BYTES, 0);
    const head = buffer.toString('latin1', 0, bytesRead);
    if (!STILL_SIGNATURES.some((parts) => parts.every(([at, bytes]) => head.startsWith(bytes, at)))) return 'not a still image';
  } finally {
    await handle.close();
  }
  return readFile(src);
}

/**
 * The photo as sharp decodes it: undefined once written, else why not (no still, a format this
 * libvips cannot decode such as HEVC HEIC, or unreadable); the caller then tries the embedded preview.
 */
async function fromImage(src: string, out: string, size: number): Promise<string | undefined> {
  try {
    const image = await stillBytes(src);
    if (typeof image === 'string') return image;
    await writeWebp(image, out, size);
    return undefined;
  } catch (e) {
    return reasonOf(e);
  }
}

/**
 * The camera's embedded JPEG, so no RAW (or HEVC) decoding is needed: `PreviewImage`, else (none,
 * or one sharp cannot decode) the smaller `ThumbnailImage`, turned upright by the file's own
 * orientation, which the preview does not carry. Throws why there is none. exiftool writes
 * each to a temp file beside the thumb, removed here.
 */
async function fromPreview(src: string, out: string, size: number): Promise<void> {
  const temp = `${out}.preview`;
  let undecodable: unknown;
  const fromTag = async (tag: 'PreviewImage' | 'ThumbnailImage'): Promise<boolean> => {
    if (!(await extractPreview(tag, src, temp))) return false;
    try {
      await writeWebp(await readFile(temp), out, size, await orientationOf(src));
      return true;
    } catch (e) {
      undecodable ??= e;
      return false;
    }
  };
  try {
    if ((await fromTag('PreviewImage')) || (await fromTag('ThumbnailImage'))) return;
  } finally {
    await rm(temp, { force: true });
  }
  throw new Error(undecodable === undefined ? 'no embedded preview' : `cannot decode the embedded preview: ${reasonOf(undecodable)}`);
}

/** One frame at 1 s as PNG on stdout, read as latin1 so the bytes come back intact. */
async function fromVideo(src: string, out: string, size: number): Promise<void> {
  if (!(await commandExists('ffmpeg'))) throw new Error(leftOutWords('ffmpeg') ?? 'ffmpeg not found');
  const args = [
    '-hide_banner', '-loglevel', 'error', '-ss', '1', '-i', src, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-',
  ];
  const opts = { encoding: 'latin1', timeoutMs: FFMPEG_TIMEOUT_MS, maxBuffer: FRAME_MAX_BYTES } as const;
  const { stdout } = await run('ffmpeg', args, opts);
  await writeWebp(Buffer.from(stdout, 'latin1'), out, size);
}

/** Writes the thumbnail, or throws why there is none. */
async function render(input: ThumbInput, out: string, size: number): Promise<void> {
  if (input.kind === 'video') return fromVideo(input.path, out, size);
  if (RAW_EXTENSIONS.has(input.ext.toLowerCase())) return fromPreview(input.path, out, size);
  // Any other photo by its content (a still's signature, so `.insp` reads as the JPEG it is); one
  // that is no still, or that sharp cannot decode (HEVC HEIC on the prebuilt libvips), gives its
  // embedded preview.
  const notDecoded = await fromImage(input.path, out, size);
  if (notDecoded === undefined) return;
  try {
    await fromPreview(input.path, out, size);
  } catch (e) {
    throw new Error(`${notDecoded}; ${reasonOf(e)}`);
  }
}

/**
 * A `size` px WebP of the photo or video at `input.path`, written to `out`. False, never a throw,
 * when the file cannot be read or decoded, a RAW has no embedded preview, or ffmpeg is missing or
 * fails; no file is left at `out` then, and `warn` gets the reason.
 */
export async function makeThumb(
  input: ThumbInput,
  out: string,
  size = DEFAULT_SIZE,
  warn?: (reason: string) => void,
): Promise<boolean> {
  // Audio has no thumbnail, and that is no error: nothing is made and nothing is said.
  if (input.kind === 'audio') return false;
  try {
    await render(input, out, size);
    return true;
  } catch (e) {
    await rm(out, { force: true }).catch(() => undefined);
    warn?.(reasonOf(e));
    return false;
  }
}

/**
 * Whether the folder the file sits in is gone: a card pulled while its job's thumbnails were made, or a share that dropped. One file
 * missing from a folder that is there is no such thing, so a read error that names it keeps its own line.
 */
async function folderGone(file: string): Promise<boolean> {
  try {
    await stat(path.dirname(file));
    return false;
  } catch {
    return true;
  }
}

/** What a `thumbsForJob` run made and found, and the checksums it read for it. */
export interface ThumbsResult {
  /** Thumbnails rendered and filed in the store. */
  made: number;
  /** Files whose content already had a thumbnail of this size in the store, so none was rendered. */
  had: number;
  /** The row of each file whose checksum the run carried or read in full, to that checksum; a file whose read failed is not in it. */
  checksums: Map<number, string>;
}

/** What one `thumbsForJob` run knows while its files are made, one at a time per slot. */
interface ThumbRun {
  deps: ThumbsDeps;
  make: typeof makeThumb;
  hash: NonNullable<ThumbsDeps['hash']>;
  log: ReturnType<typeof jobLogger>;
  made: number;
  had: number;
  /** Files ended so far, a thumbnail or not. */
  done: number;
  checksums: Map<number, string>;
  /** A cancel (or a pulled card with its job) aborted the signal: no further file was started. */
  stopped: boolean;
  /** The card was pulled under the thumbnails: one line says so, and no further file is tried. */
  vanished: boolean;
}

/** Where the renders wait until each is moved into the store: a half-made file never sits where the web looks. */
export const thumbTempDir = (configDir: string): string => path.join(configDir, 'thumbs', 'tmp');

/** Tells the temp files of one process apart. */
let tempCount = 0;

/**
 * Says why a file has no thumbnail. A file whose folder is gone is not told per file: the card (or a share) went, so the run is marked
 * `vanished` and ends with one line, and no further file is tried. The wording says "card" because that is what goes in practice; a
 * destination share that drops reads the same, as nothing more can be read from it either. After a cancel a failed read or render is
 * the cancel's doing: the run is marked `stopped` and the file says nothing.
 */
async function explainMissing(run: ThumbRun, file: ThumbFile, reason: string | undefined): Promise<void> {
  if (reason === undefined) return;
  if (run.deps.signal?.aborted) {
    run.stopped = true;
    return;
  }
  // ffmpeg was left out at install: every video would say the same, so the job log says nothing per file and the worker says it once.
  if (reason === leftOutMessage('ffmpeg')) {
    sayOnce('thumbs:ffmpeg-left-out', `Video thumbnails are skipped: ${reason}`, run.deps.say);
    return;
  }
  if (await folderGone(file.path)) run.vanished = true;
  else run.log('warn', `No thumbnail for ${file.relpath}: ${reason}`);
}

/** The checksum the file's thumbnail is kept under: the one it carries, else its content read in full. Undefined (and explained) when the read fails. */
async function keyOf(run: ThumbRun, file: ThumbFile): Promise<string | undefined> {
  if (file.checksum !== undefined) return file.checksum;
  try {
    return await run.hash(file.path, run.deps.signal);
  } catch (e) {
    await explainMissing(run, file, reasonOf(e));
    return undefined;
  }
}

/** Whether the store holds the file at `at`. */
const exists = (at: string): Promise<boolean> =>
  access(at).then(
    () => true,
    () => false,
  );

/** How a file's thumbnail came to be in the store: this run rendered it ('made'), or the store already had one of the content ('had'). */
type Filed = 'made' | 'had';

/**
 * Moves the render at `temp` to `store`, replacing a file that is there (two jobs made the same thumbnail). A refused move that finds
 * the store's file there counts as a thumbnail the store has (a reader may hold it open); one that does not gives its reason. The temp
 * file is gone either way.
 */
async function place(temp: string, store: string): Promise<Filed | { reason: string }> {
  try {
    await mkdir(path.dirname(store), { recursive: true });
    await renameRetry(temp, store);
    return 'made';
  } catch (e) {
    return (await exists(store)) ? 'had' : { reason: reasonOf(e) };
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

/** Renders the file to a temp file and files it in the store; undefined (and explained) when there is no thumbnail. */
async function renderInto(run: ThumbRun, file: ThumbFile, store: string, key: string): Promise<Filed | undefined> {
  const { deps } = run;
  tempCount += 1;
  const temp = path.join(thumbTempDir(deps.configDir), `${key}-${process.pid}-${tempCount}.webp`);
  let reason: string | undefined;
  const warn = (r: string): void => {
    reason = r;
  };
  if (!(await run.make(file, temp, deps.size, warn))) {
    await rm(temp, { force: true }).catch(() => undefined);
    await explainMissing(run, file, reason);
    return undefined;
  }
  const placed = await place(temp, store);
  if (typeof placed === 'string') return placed;
  await explainMissing(run, file, placed.reason);
  return undefined;
}

/** One file's thumbnail: filed by its content and flagged on its row, or found there already, or skipped (a cancel, a vanished card) or explained. */
async function thumbFile(run: ThumbRun, file: ThumbFile): Promise<void> {
  const { deps } = run;
  const key = await keyOf(run, file);
  if (key === undefined) return;
  run.checksums.set(file.rowid, key);
  const store = thumbStorePath(deps.configDir, deps.size, key);
  const filed = (await exists(store)) ? 'had' : await renderInto(run, file, store, key);
  if (filed === undefined) return;
  deps.db.update(jobFiles).set({ thumb: deps.size, checksum: key }).where(eq(jobFiles.id, file.rowid)).run();
  if (filed === 'made') run.made++;
  else run.had++;
}

/** One file, counted done once it ends: skipped (a cancel, a vanished card) before it starts, it is not. */
async function thumbOne(run: ThumbRun, file: ThumbFile): Promise<void> {
  if (run.deps.signal?.aborted) {
    run.stopped = true;
    return;
  }
  if (run.vanished) return;
  try {
    await thumbFile(run, file);
  } finally {
    run.done += 1;
    run.deps.onDone?.(run.done);
  }
}

/** The run's last line: the card removed, the cancel, or the plain count. */
function closingLine(run: ThumbRun, total: number): [level: 'info' | 'warn', line: string] {
  if (run.vanished) return ['warn', `Thumbnails stopped: the card was removed (${run.made} of ${total} made)`];
  if (run.stopped) return ['info', `Thumbnails stopped by the cancel: ${run.made} of ${total} made`];
  const had = run.had > 0 ? `; ${run.had} already had one` : '';
  return ['info', `Made ${run.made} of ${total} thumbnails${had}`];
}

const hashOf = (file: string, signal?: AbortSignal): Promise<string> => hashFile(file, { signal }).then((h) => h.xxh128);

/**
 * A thumbnail for each file of a job, `concurrency` at a time, filed in the store by the file's checksum and the size: the checksum
 * it carries, else its content read in full. A file whose content already has a thumbnail of this size is not rendered again. Each
 * file that has one (made or found) sets its row's `job_files.thumb` to the size and `checksum` to its key; each that could not be
 * read, rendered or flagged is a warn line. Stops starting new ones once `signal` aborts, or once a file's folder is gone (one line
 * then). Resolves once every one started has ended, so none still reads a file its job has moved on from.
 */
export async function thumbsForJob(deps: ThumbsDeps, jobId: number, allFiles: ThumbFile[]): Promise<ThumbsResult> {
  // Audio files are skipped without a word and out of the count: they never have a thumbnail.
  const files = allFiles.filter((f) => f.kind !== 'audio');
  const run: ThumbRun = {
    deps,
    make: deps.makeThumb ?? makeThumb,
    hash: deps.hash ?? hashOf,
    log: jobLogger(deps.db, deps.bus, jobId),
    made: 0,
    had: 0,
    done: 0,
    checksums: new Map(),
    stopped: false,
    vanished: false,
  };
  if (files.length === 0) return { made: 0, had: 0, checksums: run.checksums };
  const limit = pLimit(deps.concurrency ?? DEFAULT_CONCURRENCY);
  const ended = await Promise.allSettled(files.map((file) => limit(() => thumbOne(run, file))));
  ended.forEach((result, i) => {
    if (result.status === 'rejected') run.log('warn', `Thumbnail of ${files[i]!.relpath} failed: ${reasonOf(result.reason)}`);
  });
  const [level, line] = closingLine(run, files.length);
  run.log(level, line);
  return { made: run.made, had: run.had, checksums: run.checksums };
}

/** Removes every thumbnail and marks every file as having none. */
export async function clearThumbs(db: Db, configDir: string): Promise<void> {
  await rm(path.join(configDir, 'thumbs'), { recursive: true, force: true });
  db.update(jobFiles).set({ thumb: 0 }).run();
}
