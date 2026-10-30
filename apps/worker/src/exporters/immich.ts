import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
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
import { hashFile } from '../hash.ts';
import { errorMessage } from '../plugins/registry.ts';

export const ImmichConfigSchema = z.object({
  url: z.url({ protocol: /^https?$/ }),
  api_key: z.string().min(1).meta({ secret: true }),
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
}

export interface BulkCheck {
  duplicate: boolean;
  assetId?: string;
}

/** Result id → whether Immich already holds the file, and under which asset id. */
export function mapBulkCheck(resp: { results: BulkCheckResult[] }): Map<string, BulkCheck> {
  return new Map(
    resp.results.map((r): [string, BulkCheck] => [
      r.id,
      r.action === 'reject' && r.assetId !== undefined ? { duplicate: true, assetId: r.assetId } : { duplicate: false },
    ]),
  );
}

const utcOf = (w: WallClock): number => Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);

/** The instant `w` shows in `tz` (process zone when omitted); the second pass settles a DST change. */
function instantOf(w: WallClock, tz?: string): number {
  const asUtc = utcOf(w);
  const offsetAt = (ms: number): number => utcOf(wallClockFromEpoch(ms, tz)) - ms;
  return asUtc - offsetAt(asUtc - offsetAt(asUtc));
}

/**
 * The mtime, unless it is no usable date (before 1990, as for the folder layout): then `imported`,
 * the job's start, so a camera file without a date never reaches Immich as 1970 (R150).
 */
function usableMtime(file: MediaFile, tz?: string, imported?: WallClock): number {
  const usable = wallClockFromEpoch(file.mtime, tz).year >= 1990;
  return usable || imported === undefined ? file.mtime : instantOf(imported, tz);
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

/** Per-call options: the SDK's process-wide `init()` would let two instances clobber each other (R92). */
function requestOpts(cfg: ImmichConfig): RequestOpts {
  const root = cfg.url.endsWith('/') ? cfg.url.slice(0, -1) : cfg.url;
  return { baseUrl: `${root}/api`, headers: { 'x-api-key': cfg.api_key } };
}

const isUnauthorized = (err: unknown): boolean => isHttpError(err) && err.status === 401;

/** The server's own message: a string, or a list of validation messages. */
function serverMessage(data: unknown): string | undefined {
  const message = (data as { message?: unknown } | null | undefined)?.message;
  if (typeof message === 'string') return message;
  return Array.isArray(message) ? message.join('; ') : undefined;
}

/** A refused key; an HTTP error as its status and status text plus the server's message; else the error and its cause. */
function describeError(err: unknown): string {
  if (isUnauthorized(err)) return INVALID_KEY;
  if (isHttpError(err)) {
    const head = `HTTP ${err.status} ${STATUS_CODES[err.status] ?? 'Error'}`;
    const detail = serverMessage(err.data);
    return detail === undefined || detail === '' ? head : `${head}: ${detail}`;
  }
  // The cause's own message already names its code: errorMessage's `(CODE)` would repeat it.
  if (err instanceof Error && err.cause instanceof Error) return `${err.message}: ${err.cause.message}`;
  return errorMessage(err);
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
  return (file.derivedFrom === undefined && isLazyReadError(err) ? READ_ERROR_PREFIX : '') + errorMessage(err);
}

/**
 * `file`'s `size` bytes, read from disk only as they are asked for. A failed read, or a file that
 * ends early, goes to `onError` and ends the stream: undici loses an error a FormData part's stream
 * raises (an unhandled rejection, and a request that hangs). A cancel closes the file quietly.
 */
function fileChunks(file: MediaFile, onError: (err: Error) => void): ReadableStream<Uint8Array> {
  let handle: FileHandle | undefined;
  let at = 0;
  let cancelled = false;
  const close = async (): Promise<void> => {
    const open = handle;
    handle = undefined;
    await open?.close();
  };
  const next = async (): Promise<Uint8Array | undefined> => {
    handle ??= await fs.promises.open(file.path, 'r');
    const want = Math.min(UPLOAD_CHUNK, file.size - at);
    if (want === 0) return undefined;
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(want), 0, want, at);
    if (bytesRead === 0) throw new Error(`${file.path} ended after ${at} of ${file.size} bytes`);
    at += bytesRead;
    return buffer.subarray(0, bytesRead);
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: Uint8Array | undefined;
      try {
        chunk = await next();
      } catch (err) {
        if (!cancelled) onError(err instanceof Error ? err : new Error(String(err)));
      }
      if (cancelled) {
        await close();
      } else if (chunk === undefined) {
        await close();
        controller.close();
      } else {
        controller.enqueue(chunk);
      }
    },
    async cancel() {
      cancelled = true;
      await close();
    },
  });
}

/**
 * The upload body for `file` (R130), read from disk only while the request is sent, so a card
 * pulled meanwhile shows as the read it fails. That read error is kept (`readError`) and aborts
 * the upload at once (`signal`). The body is a File, so the SDK's FormData sends it as is.
 */
function uploadBody(file: MediaFile): { body: File; signal: AbortSignal; readError: () => Error | undefined } {
  const sending = new AbortController();
  let failed: Error | undefined;
  const onError = (err: Error): void => {
    failed ??= err;
    sending.abort(err);
  };
  const body = Object.defineProperties(new File([], path.posix.basename(file.relpath)), {
    size: { value: file.size },
    stream: { value: () => fileChunks(file, onError) },
  });
  return { body, signal: sending.signal, readError: () => failed };
}

/** The URL and key checks both Immich exporters make in validate(); never contacts the server. */
export function validateImmich(cfg: ImmichConfig): Promise<string[]> {
  const problems: string[] = [];
  if (!URL.canParse(cfg.url)) problems.push(`Immich URL does not parse: ${cfg.url}`);
  if (cfg.api_key.trim() === '') problems.push('The Immich API key is empty');
  return Promise.resolve(problems);
}

async function testImmich(cfg: ImmichConfig): Promise<TestResult> {
  const opts = requestOpts(cfg);
  try {
    const [version, user] = await Promise.all([getServerVersion(opts), getMyUser(opts)]);
    const message = `Immich ${version.major}.${version.minor}.${version.patch} as ${user.name}`;
    if (version.major === IMMICH_SDK_MAJOR) return { ok: true, message };
    return { ok: true, message, warning: `Server major ${version.major} differs from SDK major ${IMMICH_SDK_MAJOR}` };
  } catch (err) {
    return { ok: false, message: describeError(err) };
  }
}

/** A file whose SHA-1 is known, ready for the duplicate check. */
interface Hashed {
  file: MediaFile;
  sha1: string;
}

type Checked = { skipped: FileResult[]; uploads: Hashed[] } | { error: string; refused: boolean };

const failure = (file: MediaFile, error: string): FileResult => ({ file, status: 'failed', error });
const CANCELLED = 'Cancelled';

/** Yields each value as its promise settles, fastest first. The promises never reject. */
async function* asCompleted<T>(promises: Array<Promise<T>>): AsyncGenerator<T> {
  const pending = new Map(promises.map((p, i) => [i, p.then((value) => ({ i, value }))]));
  while (pending.size > 0) {
    const { i, value } = await Promise.race(pending.values());
    pending.delete(i);
    yield value;
  }
}

/**
 * One `export()` call: card reads for SHA-1 and uploads share one concurrency limit, and the
 * albums the files belong in are collected for `finish()`.
 */
class ImmichExport {
  private readonly abort = new AbortController();
  private readonly limit: LimitFunction;
  private readonly started: Array<Promise<unknown>> = [];
  /** Album name → ids of the assets that belong in it, duplicates included. */
  private readonly albums = new Map<string, Set<string>>();
  /** Without the abort signal: the albums are filled after a cancel too. */
  private readonly albumOpts: RequestOpts;
  private readonly opts: RequestOpts;
  private readonly cfg: ImmichConfig;
  private readonly ctx: ExportContext;

  constructor(cfg: ImmichConfig, ctx: ExportContext) {
    this.cfg = cfg;
    this.ctx = ctx;
    this.limit = pLimit(cfg.concurrency);
    this.albumOpts = requestOpts(cfg);
    this.opts = { ...this.albumOpts, signal: this.abort.signal };
  }

  /** Every file's result, `CHECK_BATCH` files at a time. A refused key fails every file left. */
  async *results(files: MediaFile[]): AsyncGenerator<FileResult> {
    for (let at = 0; at < files.length && !this.stopped(); at += CHECK_BATCH) {
      const refused = yield* this.batch(files.slice(at, at + CHECK_BATCH));
      if (refused) {
        yield* files.slice(at + CHECK_BATCH).map((file) => failure(file, INVALID_KEY));
        return;
      }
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

  /** One duplicate check's worth of files; returns true when the server refused the key. */
  private async *batch(files: MediaFile[]): AsyncGenerator<FileResult, boolean> {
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

  /** `file.sha1`, read from the card when no earlier exporter left it; a failed read is a card read error. */
  private async hash(file: MediaFile): Promise<Hashed | FileResult> {
    if (file.sha1 !== undefined) return { file, sha1: file.sha1 };
    if (this.stopped()) return failure(file, CANCELLED);
    try {
      const sha1 = (await hashFile(file.path, { sha1: true, signal: this.abort.signal })).sha1!;
      file.sha1 = sha1;
      return { file, sha1 };
    } catch (err) {
      return failure(file, READ_ERROR_PREFIX + errorMessage(err));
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
      return { error: describeError(err), refused: isUnauthorized(err) };
    }
    const skipped: FileResult[] = [];
    const uploads: Hashed[] = [];
    for (const [i, h] of hashed.entries()) {
      const hit = found.get(String(i));
      if (hit?.duplicate === true && hit.assetId !== undefined) skipped.push(this.landed(h.file, hit.assetId, 'skipped'));
      else uploads.push(h);
    }
    return { skipped, uploads };
  }

  private async upload({ file, sha1 }: Hashed): Promise<FileResult> {
    if (this.stopped()) return failure(file, CANCELLED);
    const { body, signal, readError } = uploadBody(file);
    const opts = { ...this.opts, signal: AbortSignal.any([this.abort.signal, signal]) };
    const sent = await uploadAsset({ xImmichChecksum: sha1, assetMediaCreateDto: this.dto(file, body) }, opts).then(
      (res) => ({ res }),
      (err: unknown) => ({ err }),
    );
    // A failed read decides, whatever the server made of the body sent up to it.
    const failedRead = readError();
    if (failedRead !== undefined) return failure(file, readFailure(file, failedRead));
    if ('err' in sent) return failure(file, describeError(sent.err));
    this.ctx.progress(file.size, file.relpath);
    return this.landed(file, sent.res.id, sent.res.status === AssetMediaStatus.Duplicate ? 'skipped' : 'done');
  }

  private dto(file: MediaFile, assetData: Blob): AssetMediaCreateDto {
    const { imported } = this.ctx.tokenContext(file);
    return {
      assetData,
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

  /** An album name that cannot be rendered leaves the file out of any album, with a warning. */
  private joinAlbum(file: MediaFile, assetId: string): void {
    if (this.cfg.album_template === '') return;
    let name: string;
    try {
      name = this.ctx.render(this.cfg.album_template, file).trim();
    } catch (err) {
      this.ctx.log('warn', `${file.relpath}: not added to an Immich album: ${errorMessage(err)}`);
      return;
    }
    if (name === '') {
      this.ctx.log('warn', `${file.relpath}: not added to an Immich album: the album name renders empty`);
      return;
    }
    const ids = this.albums.get(name) ?? new Set<string>();
    ids.add(assetId);
    this.albums.set(name, ids);
  }

  /** Albums are listed once per call; a missing one is created. Failures are logged and never fail a file. */
  private async fillAlbums(): Promise<void> {
    if (this.albums.size === 0) return;
    let existing: Map<string, string>;
    try {
      existing = new Map((await getAllAlbums({}, this.albumOpts)).map((a) => [a.albumName, a.id]));
    } catch (err) {
      this.ctx.log('warn', `Immich albums could not be listed, so no file was added to one: ${describeError(err)}`);
      return;
    }
    for (const [name, ids] of this.albums) await this.fillAlbum(name, [...ids], existing.get(name));
  }

  private async fillAlbum(name: string, ids: string[], existingId: string | undefined): Promise<void> {
    try {
      const id = existingId ?? (await createAlbum({ createAlbumDto: { albumName: name } }, this.albumOpts)).id;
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
      if (ctx.cancelled()) return;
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
  supportsTest: true,
  create: (_instanceId, config) => ({
    validate: () => validateImmich(config),
    test: () => testImmich(config),
    export: (files, ctx) => exportFiles(config, files, ctx),
  }),
};
