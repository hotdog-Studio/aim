import { copyFile, link, mkdir, open, readFile, readdir, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, count, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import pLimit from 'p-limit';
import sharp from 'sharp';
import { jobFiles } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import { thumbPath, thumbStorePath } from '@aim/core/media';
import type { MediaKind } from '@aim/core/media';
import { THUMB_SIZE_MAX, THUMB_SIZE_MIN } from '@aim/core/settings';
import { Xxh128Schema } from '@aim/core/upload';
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

/** Whether the store holds the file at `at`. An empty file is none: a crash can leave one, and it would blank its content for every job. */
const exists = (at: string): Promise<boolean> =>
  stat(at).then(
    (s) => s.isFile() && s.size > 0,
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

/** How many rows `moveOldThumbs` reads at a time. */
const MOVE_BATCH = 500;

/** How many rows of a batch it moves at once: the work is small files on one disk. */
const MOVE_CONCURRENCY = 4;

/** Why a hard link can be refused where copying the file still puts it in the store (no links on the disk, or none across disks). */
const LINK_REFUSED = new Set(['EPERM', 'EXDEV', 'ENOTSUP', 'EINVAL']);

/** A job folder of the earlier layout: `<config>/thumbs/<job id>`. */
const JOB_FOLDER = /^\d+$/;

const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

const clampSize = (side: number): number => Math.min(THUMB_SIZE_MAX, Math.max(THUMB_SIZE_MIN, Math.round(side)));

/** The bytes of an old thumbnail; undefined when the file is not there, a throw when it cannot be read. */
async function readOld(old: string): Promise<Buffer | undefined> {
  try {
    return await readFile(old);
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return undefined;
    throw e;
  }
}

/** The size an old thumbnail is filed under: its long side as the header says, within the setting's bounds; undefined when the header cannot be read. */
async function sizeOfOld(bytes: Buffer): Promise<number | undefined> {
  try {
    const { width, height } = await sharp(bytes).metadata();
    const side = Math.max(width ?? 0, height ?? 0);
    return side > 0 ? clampSize(side) : undefined;
  } catch {
    return undefined;
  }
}

/** Puts a copy of `old` in the store, through the temp folder, so the store never holds half a file. */
async function copyIntoStore(configDir: string, old: string, store: string): Promise<void> {
  tempCount += 1;
  const temp = path.join(thumbTempDir(configDir), `${path.basename(store, '.webp')}-${process.pid}-${tempCount}.webp`);
  try {
    await mkdir(path.dirname(temp), { recursive: true });
    await copyFile(old, temp);
  } catch (e) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw e;
  }
  const placed = await place(temp, store);
  if (typeof placed !== 'string') throw new Error(placed.reason);
}

/** Puts the old file in the store: by a hard link, so the two names share one file, or a copy where links are refused. A file another row put there meanwhile counts. */
async function intoStore(configDir: string, old: string, store: string): Promise<void> {
  await mkdir(path.dirname(store), { recursive: true });
  try {
    await link(old, store);
    return;
  } catch (e) {
    const code = codeOf(e);
    if (code === 'EEXIST') return;
    if (code === undefined || !LINK_REFUSED.has(code)) throw e;
  }
  await copyIntoStore(configDir, old, store);
}

/** A row `moveOldThumbs` is to move: it has an old per-job file or none, and a checksum the store accepts. */
interface OldThumbRow {
  id: number;
  job_id: number;
  checksum: string;
}

/**
 * What became of a row: 'moved' points it at the store, 'none' says no usable file is there, and 'changed' that something else changed the
 * row meanwhile (a clear of the thumbnails, say), so it was left as it is.
 */
type MoveOutcome = 'moved' | 'none' | 'changed';

/** What a run of `moveFrom` knows: the rows pointed at the store, the rows whose move threw (and why, for the first), and the rows whose checksum the store refuses. */
interface MoveTally {
  moved: number;
  failed: number;
  firstReason: string | undefined;
  refused: number;
}

/** A file that a scanner or a reader holds open for a moment (Windows: EBUSY, EPERM) is removed after a few tries. */
const REMOVE_RETRIES = { force: true, maxRetries: 5, retryDelay: 100 };

/**
 * Sets the row's `thumb` while it still says 1, so a row something else changed meanwhile is left as it is, and then removes the old file
 * (a file that stays, held open say, only wastes its room: the row is settled).
 */
async function settle(db: Db, row: OldThumbRow, thumb: number, old: string): Promise<MoveOutcome> {
  const { changes } = db.update(jobFiles).set({ thumb }).where(and(eq(jobFiles.id, row.id), eq(jobFiles.thumb, 1))).run();
  if (changes === 0) return 'changed';
  await rm(old, REMOVE_RETRIES).catch(() => undefined);
  return thumb === 0 ? 'none' : 'moved';
}

/**
 * One row, in an order where a stop at any step loses nothing: find the store file; else link the old file into the store; then point the
 * row at it; then remove the old file. An empty file at the store path is no thumbnail: the old one replaces it. A file that was read but
 * whose header cannot be read is not filed: it is treated as a file that is gone (the store is looked at the fallback size; no file there, no
 * thumbnail) and removed. Throws, leaving the row as it was, at the first step that fails, a read that fails with anything but "not there"
 * included.
 */
async function moveOne(db: Db, configDir: string, fallback: number, row: OldThumbRow): Promise<MoveOutcome> {
  const old = thumbPath(configDir, row.job_id, row.id);
  const bytes = await readOld(old);
  const own = bytes === undefined ? undefined : await sizeOfOld(bytes);
  const size = own ?? fallback;
  const store = thumbStorePath(configDir, size, row.checksum);
  if (await exists(store)) return settle(db, row, size, old);
  if (own === undefined) return settle(db, row, 0, old);
  // `exists` is false for a missing file and for an empty one: an empty file is no thumbnail, and would make the link below answer EEXIST.
  await rm(store, REMOVE_RETRIES);
  await intoStore(configDir, old, store);
  return settle(db, row, size, old);
}

/** Counts the end of one row's move; a row that threw stays as it was, and the first reason is kept for the line. */
async function moveAndCount(db: Db, configDir: string, fallback: number, row: OldThumbRow, tally: MoveTally): Promise<void> {
  try {
    if ((await moveOne(db, configDir, fallback, row)) === 'moved') tally.moved += 1;
  } catch (e) {
    tally.failed += 1;
    tally.firstReason ??= messageOf(e);
  }
}

/**
 * Moves the rows from `after` on, one batch at a time by id, so rows that change under it never shift the next batch. No batch starts once
 * `signal` has fired; the rows of the batch in flight finish.
 */
async function moveFrom(db: Db, configDir: string, fallback: number, after: number, tally: MoveTally, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  const rows = db
    .select({ id: jobFiles.id, job_id: jobFiles.job_id, checksum: jobFiles.checksum })
    .from(jobFiles)
    .where(and(eq(jobFiles.thumb, 1), isNotNull(jobFiles.checksum), gt(jobFiles.id, after)))
    .orderBy(asc(jobFiles.id))
    .limit(MOVE_BATCH)
    .all();
  const last = rows.at(-1);
  if (last === undefined) return;
  const todo: OldThumbRow[] = [];
  for (const r of rows) {
    if (r.checksum === null) continue;
    if (!Xxh128Schema.safeParse(r.checksum).success) tally.refused += 1;
    // A row of no job has no folder to hold an old file.
    else if (r.job_id !== null) todo.push({ id: r.id, job_id: r.job_id, checksum: r.checksum });
  }
  const limit = pLimit(MOVE_CONCURRENCY);
  await Promise.all(todo.map((row) => limit(() => moveAndCount(db, configDir, fallback, row, tally))));
  await moveFrom(db, configDir, fallback, last.id, tally, signal);
}

/** Rows that still say `thumb = 1` with no checksum: their file stays in its job folder. */
function withoutChecksum(db: Db): number {
  return db.select({ n: count() }).from(jobFiles).where(and(eq(jobFiles.thumb, 1), isNull(jobFiles.checksum))).get()?.n ?? 0;
}

/** Removes the job folders that are empty now; a folder with anything in it, and every folder that is no job's, stays. */
async function removeEmptyJobFolders(configDir: string): Promise<void> {
  const root = path.join(configDir, 'thumbs');
  const names = await readdir(root).catch((): string[] => []);
  await Promise.all(names.filter((name) => JOB_FOLDER.test(name)).map((name) => rmdir(path.join(root, name)).catch(() => undefined)));
}

/**
 * Moves the thumbnails an earlier version made per job (`thumb = 1`, in `<config>/thumbs/<job id>/<row>.webp`) into the store kept by
 * checksum, and points each row at its store file. A file is filed under its own size (its long side, within the setting's bounds);
 * `size`, the current setting, is only the size for a row whose old file is already gone or whose header cannot be read. Rows whose
 * files are neither there nor in the store get `thumb = 0`. A row with no usable checksum keeps `thumb = 1`, and its file stays where the
 * web still finds it. A row whose move fails stays as it was for the next start. Says one line when something moved and one when a row
 * could not be moved. Once `signal` fires no further batch of rows starts, and the run returns what it did.
 */
export async function moveOldThumbs(
  db: Db,
  configDir: string,
  size: number,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<{ moved: number; kept: number }> {
  const tally: MoveTally = { moved: 0, failed: 0, firstReason: undefined, refused: 0 };
  await moveFrom(db, configDir, clampSize(size), 0, tally, signal);
  await removeEmptyJobFolders(configDir);
  const kept = withoutChecksum(db) + tally.refused;
  if (tally.moved > 0) log(`Thumbnails: moved ${tally.moved} into the store by checksum; ${kept} stay in their job folders (no checksum)`);
  if (tally.failed > 0) log(`Thumbnails: ${tally.failed} could not be moved into the store and will be tried again at the next start: ${tally.firstReason}`);
  return { moved: tally.moved, kept };
}

/** Removes every thumbnail and marks every file as having none. */
export async function clearThumbs(db: Db, configDir: string): Promise<void> {
  await rm(path.join(configDir, 'thumbs'), { recursive: true, force: true });
  db.update(jobFiles).set({ thumb: 0 }).run();
}
