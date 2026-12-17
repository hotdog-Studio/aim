import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { STATUS_CODES } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  AssetMediaStatus,
  AssetVisibility,
  addAssetsToAlbum,
  checkBulkUpload,
  createAlbum,
  getAllAlbums,
  getMyUser,
  getServerVersion,
  isHttpError,
  isMalformedResponseError,
  uploadAsset,
} from '@immich/sdk';
import type { AssetMediaCreateDto } from '@immich/sdk';
import pLimit from 'p-limit';
import type { LimitFunction } from 'p-limit';
import { z } from 'zod';
import { wallClockFromEpoch, wallClockFromIso } from '@aim/core/layout';
import type { WallClock } from '@aim/core/layout';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type { ExportContext, ExporterType, FileResult, MediaFile, TestResult } from '@aim/core/plugins';
import { asCompleted } from '../arrivals.ts';
import { messageOf } from '../errors.ts';
import { httpUrl, scrubUserinfo } from '../http-url.ts';
import { hashFile } from '../hash.ts';
import { HeaderValueSchema } from '../notifiers/http.ts';
import { albumOf, immichApiUrl } from './immich-shared.ts';
import { hardCancelled, hardSignalOf } from './hard.ts';

export const ImmichConfigSchema = z.object({
  url: httpUrl(),
  // A header value (x-api-key): trimmed, and with no line break, which fetch's Headers would repeat in its error (C3-05).
  api_key: HeaderValueSchema.min(1).meta({ secret: true }),
  album_template: z.string().default(''),
  concurrency: z.number().int().min(1).max(16).default(4),
  visibility: z.enum(['timeline', 'archive']).default('timeline'),
});
export type ImmichConfig = z.infer<typeof ImmichConfigSchema>;

/** Files per `checkBulkUpload` call. */
const CHECK_BATCH = 1000;
const INVALID_KEY = 'Invalid API key';
const VISIBILITY = { timeline: AssetVisibility.Timeline, archive: AssetVisibility.Archive } as const;

/** `'2.3.1'` → 2, `'v1.136.0'` → 1; NaN for text that does not start with a number. */
export function majorOf(version: string): number {
  const m = /^v?(\d+)/.exec(version.trim());
  return m === null ? Number.NaN : Number(m[1]);
}

interface PackageJson {
  name?: unknown;
  version?: unknown;
}

/** The version in the nearest package.json named `@immich/sdk` at or above `dir`. */
function sdkVersionFrom(dir: string): string {
  const file = path.join(dir, 'package.json');
  const pkg = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as PackageJson) : undefined;
  if (pkg?.name === '@immich/sdk' && typeof pkg.version === 'string') return pkg.version;
  const parent = path.dirname(dir);
  if (parent === dir) throw new Error('Cannot find the package.json of @immich/sdk');
  return sdkVersionFrom(parent);
}

/**
 * Major version of the installed `@immich/sdk`. Its `exports` map hides `./package.json`, so the
 * walk starts at the resolved entry point.
 */
export const IMMICH_SDK_MAJOR: number = majorOf(
  sdkVersionFrom(path.dirname(createRequire(import.meta.url).resolve('@immich/sdk'))),
);

/** One `checkBulkUpload` result, as far as AIM reads it. */
export interface BulkCheckResult {
  id: string;
  action: 'accept' | 'reject';
  reason?: string;
  assetId?: string;
  /** The asset Immich already holds is in its trash. */
  isTrashed?: boolean;
}

export interface BulkCheck {
  duplicate: boolean;
  assetId?: string;
  /** For a duplicate: its asset is in Immich's trash. */
  trashed?: boolean;
}

/** Result id → whether Immich already holds the file, under which asset id, and whether that asset is in its trash. */
export function mapBulkCheck(resp: { results: BulkCheckResult[] }): Map<string, BulkCheck> {
  return new Map(
    resp.results.map((r): [string, BulkCheck] => [
      r.id,
      r.action === 'reject' && r.assetId !== undefined
        ? { duplicate: true, assetId: r.assetId, trashed: r.isTrashed === true }
        : { duplicate: false },
    ]),
  );
}

const utcOf = (w: WallClock): number => Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);

/** The instant `w` shows in `tz` (process zone when omitted); the second pass settles a DST change. */
export function instantOf(w: WallClock, tz?: string): number {
  const asUtc = utcOf(w);
  const offsetAt = (ms: number): number => utcOf(wallClockFromEpoch(ms, tz)) - ms;
  return asUtc - offsetAt(asUtc - offsetAt(asUtc));
}

/**
 * True when `file`'s mtime is no usable date (its year in `tz` is before 1990, as for the folder
 * layout), so Immich gets the job's start instead (R150): both Immich exporters ask this.
 */
export function needsJobStartMtime(file: MediaFile, tz?: string): boolean {
  return wallClockFromEpoch(file.mtime, tz).year < 1990;
}

/**
 * The mtime, unless it is no usable date: then `imported`, the job's start, so a camera file
 * without a date never reaches Immich as 1970 (R150).
 */
function usableMtime(file: MediaFile, tz?: string, imported?: WallClock): number {
  return imported !== undefined && needsJobStartMtime(file, tz) ? instantOf(imported, tz) : file.mtime;
}

/** The capture wall clock (`taken`, else `taken_at`) read in `tz`, else the process zone; without one, the usable mtime. */
export function fileCreatedAt(file: MediaFile, tz?: string, imported?: WallClock): Date {
  const taken = file.taken ?? (file.taken_at === undefined ? undefined : wallClockFromIso(file.taken_at));
  return new Date(taken === undefined ? usableMtime(file, tz, imported) : instantOf(taken, tz));
}

/** The usable mtime (R150). */
export function fileModifiedAt(file: MediaFile, tz?: string, imported?: WallClock): Date {
  return new Date(usableMtime(file, tz, imported));
}

type RequestOpts = NonNullable<Parameters<typeof getServerVersion>[0]>;

/**
 * Per-call options: the SDK's process-wide `init()` would let two instances clobber each other (R92). The SDK hands `redirect` on to
 * fetch: a redirect is not followed, since `x-api-key` would go to another origin (R756, C3-02); describeError turns the 3xx into the
 * message the notifiers give.
 */
function requestOpts(cfg: ImmichConfig): RequestOpts {
  return { baseUrl: immichApiUrl(cfg.url), headers: { 'x-api-key': cfg.api_key }, redirect: 'manual' };
}

/** The text of a 3xx answer, which is not followed (R756): the status line and where to go from here, the notifiers' wording. */
export const redirectMessage = (status: number): string => `${status} ${STATUS_CODES[status] ?? 'Redirect'} — set the final address`;
export const isRedirect = (status: number): boolean => status >= 300 && status < 400;

const isUnauthorized = (err: unknown): boolean => isHttpError(err) && err.status === 401;

/** The server's own message: a string, or a list of validation messages. */
function serverMessage(data: unknown): string | undefined {
  const message = (data as { message?: unknown } | null | undefined)?.message;
  if (typeof message === 'string') return message;
  return Array.isArray(message) ? message.join('; ') : undefined;
}

/** A refused key; an HTTP error as its status and status text plus the server's message; else the error and its cause, without a login the address held. */
function describeError(err: unknown): string {
  return scrubUserinfo(describedError(err));
}

function describedError(err: unknown): string {
  if (isUnauthorized(err)) return INVALID_KEY;
  // The SDK reads a redirect as a body that is not the JSON it expected; a 3xx handler it has none for is an HttpError.
  const status = isHttpError(err) || isMalformedResponseError(err) ? err.status : undefined;
  if (status !== undefined && isRedirect(status)) return redirectMessage(status);
  if (isHttpError(err)) {
    const head = `HTTP ${err.status} ${STATUS_CODES[err.status] ?? 'Error'}`;
    const detail = serverMessage(err.data);
    return detail === undefined || detail === '' ? head : `${head}: ${detail}`;
  }
  // The cause's own message already names its code: messageOf's `(CODE)` would repeat it.
  if (err instanceof Error && err.cause instanceof Error) return `${err.message}: ${err.cause.message}`;
  return messageOf(err);
}

/** The codes of a file that cannot be read: gone, unreadable, or its device removed. */
const READ_FAILURE_CODES: ReadonlySet<string> = new Set(['ENOENT', 'EIO', 'EACCES', 'ENXIO', 'ENODEV', 'EBADF']);

/** Bytes per read of an upload body. */
const UPLOAD_CHUNK = 256 * 1024;

/** True for an upload body's read that failed as a file that cannot be read fails (R130). */
function isLazyReadError(err: Error): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code !== undefined && READ_FAILURE_CODES.has(code);
}

/** A failed read of `file`'s upload body: a card read error, unless the file is derived and so not on the card. */
function readFailure(file: MediaFile, err: Error): string {
  return (file.derivedFrom === undefined && isLazyReadError(err) ? READ_ERROR_PREFIX : '') + messageOf(err);
}

/** An upload body's stream, and how to let go of it whether or not its reader did. */
interface FileChunks {
  stream: ReadableStream<Uint8Array>;
  /** Stops reading and closes the file, once a read in flight is done. Never rejects. */
  release(): Promise<void>;
}

/**
 * `file`'s `size` bytes, read from disk only as they are asked for. A failed read, or a file that
 * ends early or runs on past `size`, goes to `onError` and ends the stream: undici loses an error a
 * FormData part's stream raises (an unhandled rejection, and a request that hangs). A cancel, or
 * `release()`, closes the file quietly.
 */
function fileChunks(file: MediaFile, onError: (err: Error) => void): FileChunks {
  let handle: FileHandle | undefined;
  let at = 0;
  let stopped = false;
  let pulling: Promise<void> | undefined;
  const close = async (): Promise<void> => {
    const open = handle;
    handle = undefined;
    await open?.close();
  };
  const next = async (): Promise<Uint8Array | undefined> => {
    handle ??= await fs.promises.open(file.path, 'r');
    const want = Math.min(UPLOAD_CHUNK, file.size - at);
    if (want === 0) {
      // A byte past `size`: the file grew since the scan, and would land cut short.
      if ((await handle.read(Buffer.alloc(1), 0, 1, at)).bytesRead > 0) {
        throw new Error(`${file.path} is longer than the ${file.size} bytes it had when scanned`);
      }
      return undefined;
    }
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(want), 0, want, at);
    if (bytesRead === 0) throw new Error(`${file.path} ended after ${at} of ${file.size} bytes`);
    at += bytesRead;
    return buffer.subarray(0, bytesRead);
  };
  const pull = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    let chunk: Uint8Array | undefined;
    try {
      chunk = stopped ? undefined : await next();
    } catch (err) {
      if (!stopped) onError(err instanceof Error ? err : new Error(String(err)));
    }
    if (stopped) {
      await close();
    } else if (chunk === undefined) {
      await close();
      controller.close();
    } else {
      controller.enqueue(chunk);
    }
  };
  const stop = async (): Promise<void> => {
    stopped = true;
    await pulling;
    await close();
  };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulling = pull(controller);
      return pulling;
    },
    cancel: stop,
  });
  return { stream, release: () => stop().catch(() => undefined) };
}

interface UploadBody {
  body: File;
  /** Aborts the upload once a read of the body fails. */
  signal: AbortSignal;
  /** The first read of the body that failed. */
  readError(): Error | undefined;
  /** Closes the file every stream of the body read, once its read in flight is done. */
  release(): Promise<void>;
}

/**
 * The upload body for `file` (R130), read from disk only while the request is sent, so a card
 * pulled meanwhile shows as the read it fails. That read error is kept (`readError`) and aborts
 * the upload at once (`signal`). The body is a File, so the SDK's FormData sends it as is.
 */
function uploadBody(file: MediaFile): UploadBody {
  const sending = new AbortController();
  const streams: FileChunks[] = [];
  let failed: Error | undefined;
  const onError = (err: Error): void => {
    failed ??= err;
    sending.abort(err);
  };
  const stream = (): ReadableStream<Uint8Array> => {
    const chunks = fileChunks(file, onError);
    streams.push(chunks);
    return chunks.stream;
  };
  const body = Object.defineProperties(new File([], path.posix.basename(file.relpath)), {
    size: { value: file.size },
    stream: { value: stream },
  });
  return {
    body,
    signal: sending.signal,
    readError: () => failed,
    release: async () => {
      await Promise.all(streams.map((s) => s.release()));
    },
  };
}

/**
 * The URL and key checks both Immich exporters make in validate(); never contacts the server. The message never names the address: one
 * that does not parse may still hold a password the scrub cannot find (R774); the field in Settings shows what was typed.
 */
export function validateImmich(cfg: ImmichConfig): Promise<string[]> {
  const problems: string[] = [];
  if (!URL.canParse(cfg.url)) problems.push('The Immich URL does not parse');
  if (cfg.api_key.trim() === '') problems.push('The Immich API key is empty');
  return Promise.resolve(problems);
}

async function testImmich(cfg: ImmichConfig): Promise<TestResult> {
  const opts = requestOpts(cfg);
  try {
    const [version, user] = await Promise.all([getServerVersion(opts), getMyUser(opts)]);
    // A server every job would fail is not a green Test (R819): the sentence is the job's (D19).
    if (version.major !== IMMICH_SDK_MAJOR) return { ok: false, message: majorMismatch(version.major) };
    return { ok: true, message: `Immich ${version.major}.${version.minor}.${version.patch} as ${user.name}` };
  } catch (err) {
    return { ok: false, message: describeError(err) };
  }
}

/** A file whose SHA-1 is known, ready for the duplicate check. */
interface Hashed {
  file: MediaFile;
  sha1: string;
}

/** A call the server failed; `refused` when it refused the key. */
interface CallFailure {
  error: string;
  refused: boolean;
}

type Checked = { skipped: FileResult[]; uploads: Hashed[] } | CallFailure;

/** What a job on a server of another major is told (D19): the CLI exporter carries its own, matching, client. */
export const majorMismatch = (server: number): string =>
  `Immich server major ${server} differs from AIM's SDK major ${IMMICH_SDK_MAJOR}; use the Immich (CLI) exporter`;

/** The tail of each server's album step, keyed by server and key: two jobs' list-then-create steps run one after the other (C3-06). */
const albumSteps = new Map<string, Promise<unknown>>();
const noop = (): undefined => undefined;

/**
 * Runs `step` after every album step already queued for `key` (exported for its test). Immich allows two albums of one name, so two concurrent jobs that
 * each listed the albums, found none and created it would split a shoot over two; one after the other, the second job's list holds
 * the first's album. The map keeps only the tail.
 */
export async function inAlbumQueue<T>(key: string, step: () => Promise<T>): Promise<T> {
  const run = (albumSteps.get(key) ?? Promise.resolve()).then(step);
  const tail = run.then(noop, noop); // the caller sees a failure of its own step; the next in line only waits for it to end
  albumSteps.set(key, tail);
  try {
    return await run;
  } finally {
    if (albumSteps.get(key) === tail) albumSteps.delete(key);
  }
}

const callFailure = (err: unknown): CallFailure => ({ error: describeError(err), refused: isUnauthorized(err) });
const failure = (file: MediaFile, error: string): FileResult => ({ file, status: 'failed', error });
const CANCELLED = 'Cancelled';
/** The job's cancel ended this file: the importer leaves it unreported (`FileResult.aborted`). */
const cancelled = (file: MediaFile): FileResult => ({ file, status: 'failed', error: CANCELLED, aborted: true });
const isAbortError = (err: unknown): boolean => (err as { name?: unknown } | null)?.name === 'AbortError';

/**
 * One `export()` call: card reads for SHA-1 and uploads share one concurrency limit, and the
 * albums the files belong in are collected for `finish()`. Exported for the tests: `exportFiles` drops every result once the job is
 * cancelled, so only `results()` shows the `aborted` mark an exporter puts on the files a cancel ended.
 */
export class ImmichExport {
  private readonly abort = new AbortController();
  private readonly limit: LimitFunction;
  private readonly started: Array<Promise<unknown>> = [];
  /** A file that joined an album: named again while the albums are filled, so a stop that waits for it knows it is still being finished. */
  private albumFile: string | undefined;
  /** Album name → ids of the assets that belong in it, duplicates included. */
  private readonly albums = new Map<string, Set<string>>();
  /** Without the abort signal of finish(): the albums are filled after an orderly stop and after the uploads were aborted; only a hard cancel ends them (its signal is in here). */
  private readonly albumOpts: RequestOpts;
  private readonly opts: RequestOpts;
  private readonly cfg: ImmichConfig;
  private readonly ctx: ExportContext;
  /** Whether the sidecars of a kind Immich takes none of were already said. */
  private saidOther = false;

  constructor(cfg: ImmichConfig, ctx: ExportContext) {
    this.cfg = cfg;
    this.ctx = ctx;
    this.limit = pLimit(cfg.concurrency);
    // The album calls end at once on a hard cancel, and run on at a soft stop and after the uploads were aborted by finish(): what landed joins its album.
    this.albumOpts = { ...requestOpts(cfg), ...(ctx.hardSignal === undefined ? {} : { signal: ctx.hardSignal }) };
    this.opts = { ...this.albumOpts, signal: this.abort.signal };
  }

  /**
   * Every file's result, `CHECK_BATCH` files at a time. A server of another major (D19) or one that cannot answer the version call
   * fails every file, before any is read; a refused key fails every file left.
   */
  async *results(files: MediaFile[]): AsyncGenerator<FileResult> {
    const unfit = files.length === 0 ? undefined : await this.versionProblem();
    if (unfit !== undefined) {
      yield* files.map((file) => failure(file, unfit));
      return;
    }
    for (let at = 0; at < files.length && !this.stopped(); at += CHECK_BATCH) {
      const refused = yield* this.batch(files.slice(at, at + CHECK_BATCH));
      if (refused) {
        yield* files.slice(at + CHECK_BATCH).map((file) => failure(file, INVALID_KEY));
        return;
      }
    }
  }

  /** Why this job cannot use the server: its major is not the SDK's, or the version call failed; undefined when it fits. Asked once per job (D19). */
  private async versionProblem(): Promise<string | undefined> {
    if (this.stopped()) return undefined;
    try {
      const { major } = await getServerVersion(this.opts);
      if (major === IMMICH_SDK_MAJOR) return undefined;
      const message = majorMismatch(major);
      this.ctx.log('warn', message); // the files fail one by one: the job log says why once
      return message;
    } catch (err) {
      return describeError(err);
    }
  }

  /** Stops what is still running, waits for it, then fills the albums. */
  async finish(): Promise<void> {
    this.abort.abort();
    await Promise.allSettled(this.started);
    await this.fillAlbums();
  }

  private stopped(): boolean {
    return this.abort.signal.aborted || this.ctx.cancelled();
  }

  /** Runs `task` under the concurrency limit; `finish()` waits for every task started. */
  private track<T>(task: () => Promise<T>): Promise<T> {
    const p = this.limit(task);
    this.started.push(p);
    return p;
  }

  /**
   * One duplicate check's worth of files; returns true when the server refused the key. A cheap
   * `users/me` comes first: a refused key or a server that cannot answer fails the batch before
   * its files are read from the card.
   */
  private async *batch(files: MediaFile[]): AsyncGenerator<FileResult, boolean> {
    const unasked = await this.probe();
    if (unasked !== undefined) {
      yield* files.map((file) => failure(file, unasked.error));
      return unasked.refused;
    }
    const hashed: Hashed[] = [];
    for (const r of await Promise.all(files.map((file) => this.track(() => this.hash(file))))) {
      if ('status' in r) yield r;
      else hashed.push(r);
    }
    if (hashed.length === 0 || this.stopped()) return false;
    const checked = await this.check(hashed);
    if ('error' in checked) {
      yield* hashed.map((h) => failure(h.file, checked.error));
      return checked.refused;
    }
    yield* checked.skipped;
    yield* asCompleted(checked.uploads.map((h) => this.track(() => this.upload(h))));
    return false;
  }

  /** Why the server cannot take a batch now, or undefined when it answers to the key. */
  private async probe(): Promise<CallFailure | undefined> {
    try {
      await getMyUser(this.opts);
      return undefined;
    } catch (err) {
      // A key scoped without `user.read` still authenticated: its batch goes ahead.
      return isHttpError(err) && err.status === 403 ? undefined : callFailure(err);
    }
  }

  /** `file.sha1`, read from the card when no earlier exporter left it; a failed read is a card read error. */
  private async hash(file: MediaFile): Promise<Hashed | FileResult> {
    if (file.sha1 !== undefined) return { file, sha1: file.sha1 };
    if (this.stopped()) return cancelled(file);
    try {
      // Nothing is sent yet, so a hash ends with any stop, soft or hard (the job's signal): the file stays to be imported next time.
      const hashes = await hashFile(file.path, { sha1: true, signal: AbortSignal.any([this.abort.signal, ...(this.ctx.signal === undefined ? [] : [this.ctx.signal])]) });
      const sha1 = hashes.sha1!;
      file.sha1 = sha1;
      // The same read gives the xxh128 the dedupe index keeps (Decision 5), so the finish need not read the file again.
      file.checksum ??= hashes.xxh128;
      return { file, sha1 };
    } catch (err) {
      if (this.stopped() && isAbortError(err)) return cancelled(file);
      return failure(file, READ_ERROR_PREFIX + messageOf(err));
    }
  }

  /**
   * Files Immich already holds become `skipped` at their asset id; the rest are to upload. Each
   * item's id is its index in the batch, so a derived file sharing its original's relpath keeps
   * its own result (R96).
   */
  private async check(hashed: Hashed[]): Promise<Checked> {
    let found: Map<string, BulkCheck>;
    try {
      const assets = hashed.map(({ sha1 }, i) => ({ id: String(i), checksum: sha1 }));
      found = mapBulkCheck(await checkBulkUpload({ assetBulkUploadCheckDto: { assets } }, this.opts));
    } catch (err) {
      return callFailure(err);
    }
    const skipped: FileResult[] = [];
    const uploads: Hashed[] = [];
    for (const [i, h] of hashed.entries()) {
      const hit = found.get(String(i));
      if (hit?.duplicate === true && hit.assetId !== undefined) skipped.push(this.held(h.file, hit.assetId, hit.trashed === true));
      else uploads.push(h);
    }
    return { skipped, uploads };
  }

  /** A file Immich already holds is `skipped`; one in its trash shows in no timeline until restored, so it is warned about. */
  private held(file: MediaFile, assetId: string, trashed: boolean): FileResult {
    if (trashed) this.ctx.log('warn', `${file.relpath}: not uploaded: Immich already has it as asset ${assetId}, which is in its trash`);
    return this.landed(file, assetId, 'skipped');
  }

  private async upload({ file, sha1 }: Hashed): Promise<FileResult> {
    if (this.stopped()) return cancelled(file);
    // No byte moved yet: it names the file being sent, so a stop that waits for it can say which one it is waiting for (D154).
    this.ctx.progress(0, file.relpath);
    const { body, signal, readError, release } = uploadBody(file);
    // A hard cancel ends the upload in flight now; an orderly stop only starts nothing new (`stopped()`): what is in flight lands and joins its album.
    const opts = { ...this.opts, signal: AbortSignal.any([this.abort.signal, signal, ...hardSignalOf(this.ctx)]) };
    const sidecarData = await this.sidecarOf(file);
    const sent = await uploadAsset({ xImmichChecksum: sha1, assetMediaCreateDto: this.dto(file, body, sidecarData) }, opts).then(
      (res) => ({ res }),
      (err: unknown) => ({ err }),
    );
    // An aborted request may leave its body unread and open: the card file is closed before the
    // upload counts as over, so nothing holds the card once export() ends.
    await release();
    // A failed read decides, whatever the server made of the body sent up to it.
    const failedRead = readError();
    if (failedRead !== undefined) return failure(file, readFailure(file, failedRead));
    if ('err' in sent) {
      const failed = failure(file, describeError(sent.err));
      return this.stopped() && isAbortError(sent.err) ? { ...failed, aborted: true } : failed;
    }
    this.ctx.progress(file.size, file.relpath);
    return this.landed(file, sent.res.id, sent.res.status === AssetMediaStatus.Duplicate ? 'skipped' : 'done');
  }

  /**
   * The `.xmp` a transform made for `file` (R537), sent as the asset's `sidecarData` so Immich reads the stamp's fields. Immich takes one
   * XMP sidecar per asset: another kind is left out (said once), and one that cannot be read is a warning, the file going up without it.
   */
  private async sidecarOf(file: MediaFile): Promise<File | undefined> {
    const made = file.derivedSidecars ?? [];
    const xmp = made.find((p) => path.extname(p).toLowerCase() === '.xmp');
    if (made.length > (xmp === undefined ? 0 : 1) && !this.saidOther) {
      this.saidOther = true;
      this.ctx.log('info', 'Immich takes one XMP sidecar per asset: the sidecars a transform made of another kind are not sent');
    }
    if (xmp === undefined) return undefined;
    try {
      return new File([await readFile(xmp)], path.basename(xmp));
    } catch (err) {
      this.ctx.log('warn', `${file.relpath}: the sidecar ${path.basename(xmp)} could not be read, so it was not sent: ${messageOf(err)}`);
      return undefined;
    }
  }

  /** A key set to undefined would be sent as the text "undefined", so `sidecarData` is only present when there is a sidecar. */
  private dto(file: MediaFile, assetData: Blob, sidecarData?: Blob): AssetMediaCreateDto {
    const { imported } = this.ctx.tokenContext(file);
    return {
      assetData,
      ...(sidecarData === undefined ? {} : { sidecarData }),
      filename: path.posix.basename(file.relpath),
      fileCreatedAt: fileCreatedAt(file, this.ctx.tz, imported).toISOString(),
      fileModifiedAt: fileModifiedAt(file, this.ctx.tz, imported).toISOString(),
      visibility: VISIBILITY[this.cfg.visibility],
    };
  }

  /** The file is in Immich as `assetId`: it joins its album and reports the id as its location. */
  private landed(file: MediaFile, assetId: string, status: 'done' | 'skipped'): FileResult {
    this.joinAlbum(file, assetId);
    return { file, status, location: assetId };
  }

  /** An album name that cannot be rendered, or renders empty, leaves the file out of any album (`albumOf` warns). */
  private joinAlbum(file: MediaFile, assetId: string): void {
    const name = albumOf(this.cfg.album_template, file, this.ctx);
    if (name === '') return;
    this.albumFile = file.relpath;
    const ids = this.albums.get(name) ?? new Set<string>();
    ids.add(assetId);
    this.albums.set(name, ids);
  }

  /**
   * Albums are listed once per call and a missing one is created, one job at a time per server (C3-06); then the files are added.
   * Failures are logged and never fail a file.
   */
  private async fillAlbums(): Promise<void> {
    if (this.albums.size === 0 || hardCancelled(this.ctx)) return;
    // The files are out of flight as their results were reported, but they are not finished until they are in their album: a stop waits for this, naming one
    // of them for as long as it takes (D154). A hard stop ends it at once.
    if (this.albumFile !== undefined) this.ctx.progress(0, this.albumFile);
    // A URL holds no space, so the key reads one way.
    const key = `${this.albumOpts.baseUrl} ${this.cfg.api_key}`;
    const ids = await this.untilHard(inAlbumQueue(key, () => this.albumIds()));
    if (ids === undefined) return;
    for (const [name, assets] of this.albums) {
      const id = ids.get(name);
      if (hardCancelled(this.ctx)) return;
      if (id !== undefined) await this.addToAlbum(name, id, [...assets]); // NOSONAR S9382: the adds go one at a time, as the log lines are read in order
    }
  }

  /** `work`'s answer, or undefined once the cancel is hard first (the work is left to end on its own: its calls carry the hard signal). */
  private untilHard<T>(work: Promise<T>): Promise<T | undefined> {
    const hard = this.ctx.hardSignal;
    if (hard === undefined) return work;
    if (hard.aborted) {
      work.catch(noop);
      return Promise.resolve(undefined);
    }
    return new Promise<T | undefined>((resolve, reject) => {
      hard.addEventListener('abort', () => resolve(undefined), { once: true });
      work.then(resolve, reject);
    });
  }

  /** Album name → id for every album this call needs that exists or could be created; undefined when the albums cannot be listed. */
  private async albumIds(): Promise<Map<string, string> | undefined> {
    let existing: Map<string, string>;
    try {
      existing = new Map((await getAllAlbums({}, this.albumOpts)).map((a) => [a.albumName, a.id]));
    } catch (err) {
      this.ctx.log('warn', `Immich albums could not be listed, so no file was added to one: ${describeError(err)}`);
      return undefined;
    }
    for (const name of this.albums.keys()) {
      if (existing.has(name)) continue;
      try {
        existing.set(name, (await createAlbum({ createAlbumDto: { albumName: name } }, this.albumOpts)).id); // NOSONAR S9382: one create at a time, inside the server's queue
      } catch (err) {
        this.ctx.log('warn', `Immich album "${name}" not updated: ${describeError(err)}`);
      }
    }
    return existing;
  }

  private async addToAlbum(name: string, id: string, ids: string[]): Promise<void> {
    try {
      await addAssetsToAlbum({ id, bulkIdsDto: { ids } }, this.albumOpts);
    } catch (err) {
      this.ctx.log('warn', `Immich album "${name}" not updated: ${describeError(err)}`);
    }
  }
}

async function* exportFiles(cfg: ImmichConfig, files: MediaFile[], ctx: ExportContext): AsyncGenerator<FileResult> {
  const run = new ImmichExport(cfg, ctx);
  try {
    for await (const r of run.results(files)) {
      // An orderly stop reports what landed and what it did not start (those are marked aborted, so the importer leaves them unreported).
      if (hardCancelled(ctx)) return;
      yield r;
    }
  } finally {
    // Also on a cancel or a consumer that stops early: nothing is left running, and what landed joins its album.
    await run.finish();
  }
}

export const immichExporter: ExporterType<typeof ImmichConfigSchema> = {
  pluginKind: 'exporter',
  typeId: 'immich',
  displayName: 'Immich',
  config: ImmichConfigSchema,
  // It copies no sidecar files, but sends a transform's `.xmp` as the asset's `sidecarData`: the live byte total counts that file (291).
  sendsDerivedXmp: true,
  // Immich keeps the uploaded bytes as an asset (D1).
  keepsBytes: true,
  // `checkBulkUpload` asks for each file's SHA-1: the Folder exporter's pass over the bytes gives it for free (R657).
  wantsSha1: true,
  // Immich holds photos and videos; an audio recorder's take is not an asset it can show (R474).
  takes: ['photo', 'video'],
  supportsTest: true,
  create: (_instanceId, config) => ({
    validate: () => validateImmich(config),
    test: () => testImmich(config),
    export: (files, ctx) => exportFiles(config, files, ctx),
  }),
};
