import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import pLimit from 'p-limit';
import { z } from 'zod';
import { formatBytes } from '@aim/core/notifications';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import type { ExportContext, ExporterType, FileResult, MediaFile, TestResult } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { freeBytes, WORK_RESERVE_BYTES } from '../fsutil.ts';
import { hashingCopy, isSourceError } from '../hash.ts';
import { exitedWithCode } from '../exit-words.ts';
import { commandExists, run, SysError } from '../sys.ts';
import type { RunResult } from '../sys.ts';
import { nodeEntryOf, resolveTool, shimRefusal } from '../tools.ts';
import type { ResolvedTool } from '../tools.ts';
import { cliFailure, findJson, meaningful, rawLines } from './cli-output.ts';
import { ImmichConfigSchema, instantOf, isRedirect, needsJobStartMtime, redirectMessage, validateImmich } from './immich.ts';
import type { ImmichConfig } from './immich.ts';
import { albumOf, immichApiUrl } from './immich-shared.ts';

const IMMICH = 'immich';
/** Files per `immich upload` call, which keeps its argv short. */
const CHUNK = 100;
/** The ping before a job gives up after this long; a server that does not answer it is the CLI's to report. */
const PING_TIMEOUT_MS = 10_000;
/** `test()` gives up on a server that accepts the connection and never answers. */
const TEST_TIMEOUT_MS = 30_000;
const NOT_INSTALLED = 'immich CLI not found: it ships with AIM, but this install has no copy, and none is in the tools folder or on PATH';
const NO_JSON = 'immich-cli gave no JSON result';
const NO_ASSET_ID = 'immich-cli gave no asset id';
const NOT_UPLOADED = 'Not uploaded by immich-cli';
/** The directory under the job's work dir that holds a chunk's staged copies (R150). */
const STAGING_DIR = 'immich-cli';
/** Copies staged at a time: a camera whose clock was never set dates a whole chunk before 1990. */
const STAGE_CONCURRENCY = 4;

type Lookup = typeof commandExists;
let lookup: Lookup | null = null;

/** Test seam: replace the PATH lookup `validate()` makes; null restores `commandExists`. */
export function setCommandExists(fn: Lookup | null): void {
  lookup = fn;
}

type FreeBytes = (dir: string) => Promise<number>;
let freeSpace: FreeBytes | null = null;

/** Test seam: replace the free-space reading of the work dir; null restores `freeBytes`. */
export function setFreeBytes(fn: FreeBytes | null): void {
  freeSpace = fn;
}

/**
 * One `immich upload` call's argv; `-j` makes the CLI print where each file landed, and
 * `--no-progress` keeps its progress bars out of stderr, which nobody watches. The visibility goes
 * as configured: the image's CLI (3.3.5) takes `timeline` and `archive` as they are (R98). The URL
 * and key travel in `cliEnv`, never here, and `--delete` never does.
 */
export function cliArgs(config: ImmichConfig, paths: string[], album?: string): string[] {
  const options = ['-j', '--no-progress', '--concurrency', String(config.concurrency), '--visibility', config.visibility];
  return ['upload', ...options, ...(album ? ['--album-name', album] : []), ...paths];
}

type CliEnv = Record<string, string | undefined>;

/**
 * Every `immich` call's environment. Each inherited `IMMICH_*` variable is unset: the CLI reads
 * its options from them, and turns a flag such as `--delete` on when its variable merely exists
 * (R97). Then the server and key, so neither shows in argv, an error or the job log.
 */
function cliEnv(cfg: ImmichConfig): CliEnv {
  const env: CliEnv = {};
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase().startsWith('IMMICH_')) env[key] = undefined;
  }
  return { ...env, IMMICH_INSTANCE_URL: immichApiUrl(cfg.url), IMMICH_API_KEY: cfg.api_key };
}

/**
 * A `-j` list of files, lenient so that one odd entry never costs the chunk: an entry without an
 * id fails its own file, and one without a path (it names no file) is dropped.
 */
const CliAssetsSchema = z.array(z.object({ filepath: z.string(), id: z.string().optional() }).nullable().catch(null));
/** What `immich upload -j` prints once its batch is done (`uploadBatch` in @immich/cli 2.x); `newFiles` is not read. */
const CliResultSchema = z.object({ newAssets: CliAssetsSchema, duplicates: CliAssetsSchema });
type CliResult = z.infer<typeof CliResultSchema>;

/** What a file reads when the job's cancel ended its upload or its staging copy. */
const CANCELLED = 'Cancelled';

/** A run that never finished (spawn failure, kill, timeout, the job's cancel), or a stub's error. */
function thrownFailure(sub: string, err: unknown, timeoutMs: number): string {
  if (!(err instanceof SysError)) return messageOf(err);
  if (err.kind === 'aborted') return CANCELLED;
  const said = cliFailure(err.stderr, '');
  if (said !== undefined) return said;
  const timedOut = timeoutMs > 0 && err.kind === 'timeout';
  return timedOut ? `${IMMICH} ${sub} timed out after ${timeoutMs}ms` : `${IMMICH} ${sub} failed`;
}

/**
 * What starts the CLI: `immich` by its name (the system's run resolves it) for a program found in the tools folder or on PATH; AIM's own Node
 * on the package's JavaScript entry for the copy that ships with AIM, and, where only npm's `.cmd` shim was found (Windows), for the package
 * beside it (design 5.4). A shim with no such package is refused with the shim message.
 */
export type CliCommand = { cmd: string; lead: string[] } | { problem: string };

/** What starts the CLI given where `immich` was found; the one decision, which the tools report asks too so the two never disagree. */
export function cliCommandFor(found: ResolvedTool | undefined): CliCommand {
  if (found?.runnable && found.entry === true) return { cmd: process.execPath, lead: [found.path] };
  if (found === undefined || found.runnable) return { cmd: IMMICH, lead: [] };
  const entry = nodeEntryOf(found.path);
  return entry === undefined ? { problem: shimRefusal(found) } : { cmd: process.execPath, lead: [entry] };
}

async function cliCommand(): Promise<CliCommand> {
  return cliCommandFor(await resolveTool(IMMICH));
}

type Ran = { ok: true; stdout: string } | { ok: false; error: string; aborted?: true };

/**
 * Runs `immich <args>` (`timeoutMs` 0: no limit); its stdout when it exits 0, else why it failed. The job's cancel (`signal`) ends the
 * CLI and what it started, as it does restic's backup (D8, C3-03).
 */
async function runCli(args: string[], env: CliEnv, timeoutMs: number, signal?: AbortSignal): Promise<Ran> {
  const sub = args[0];
  const command = await cliCommand();
  if ('problem' in command) return { ok: false, error: command.problem };
  let r: RunResult;
  try {
    r = await run(command.cmd, [...command.lead, ...args], { env, timeoutMs, allowNonZero: true, signal });
  } catch (err) {
    return { ok: false, error: thrownFailure(sub, err, timeoutMs), ...(err instanceof SysError && err.kind === 'aborted' ? { aborted: true as const } : {}) };
  }
  if (r.code === 0) return { ok: true, stdout: r.stdout };
  return { ok: false, error: cliFailure(r.stderr, r.stdout) ?? `${IMMICH} ${sub} ${exitedWithCode(r.code)}` };
}

async function validateCli(cfg: ImmichConfig): Promise<string[]> {
  const problems = await validateImmich(cfg);
  if (!(await (lookup ?? commandExists)(IMMICH))) {
    problems.push(NOT_INSTALLED);
  } else {
    const command = await cliCommand();
    if ('problem' in command) problems.push(command.problem);
  }
  return problems;
}

/**
 * The redirect text when the server answers its public ping (`GET /api/server/ping`, sent without the key) with a 3xx, else undefined.
 * The CLI is an external program that follows redirects with `x-api-key` (R756, C3-02): it must not start against an address that
 * redirects. A ping that fails or times out says nothing here; the CLI reports what it sees.
 */
async function redirectProblem(cfg: ImmichConfig): Promise<string | undefined> {
  try {
    const res = await fetch(`${immichApiUrl(cfg.url)}/server/ping`, { redirect: 'manual', signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
    void res.body?.cancel().catch(() => undefined);
    return isRedirect(res.status) ? redirectMessage(res.status) : undefined;
  } catch {
    return undefined;
  }
}

async function testCli(cfg: ImmichConfig): Promise<TestResult> {
  const redirected = await redirectProblem(cfg);
  if (redirected !== undefined) return { ok: false, message: redirected };
  const ran = await runCli(['server-info'], cliEnv(cfg), TEST_TIMEOUT_MS);
  if (!ran.ok) return { ok: false, message: ran.error };
  return { ok: true, message: meaningful(ran.stdout)[0] ?? 'immich CLI reachable' };
}

/** Album name ('' for none) → its files, in the order first seen. */
function byAlbum(template: string, files: MediaFile[], ctx: ExportContext): Map<string, MediaFile[]> {
  const groups = new Map<string, MediaFile[]>();
  for (const file of files) {
    const album = albumOf(template, file, ctx);
    const group = groups.get(album) ?? [];
    group.push(file);
    groups.set(album, group);
  }
  return groups;
}

const failure = (file: MediaFile, error: string): FileResult => ({ file, status: 'failed', error });
/** The job's cancel ended this file: the importer leaves it unreported (`FileResult.aborted`). */
const cancelled = (file: MediaFile): FileResult => ({ ...failure(file, CANCELLED), aborted: true });

/** Resolved path → asset id, undefined where the entry gave none. */
const byPath = (assets: CliResult['newAssets']): Map<string, string | undefined> =>
  new Map(assets.filter((asset) => asset !== null).map((asset) => [path.resolve(asset.filepath), asset.id]));

/** `file` at its asset id when a `-j` list names it; failed when that entry gave no id. */
function listed(file: MediaFile, ids: Map<string, string | undefined>, key: string, status: 'done' | 'skipped'): FileResult | undefined {
  if (!ids.has(key)) return undefined;
  const id = ids.get(key);
  return id === undefined ? failure(file, NO_ASSET_ID) : { file, status, location: id };
}

/**
 * How the lines `immich upload` itself prints start (3.3.5's `checkForDuplicates` and
 * `uploadFiles`), and its next `- ` entry: a multi-line error ends at the first of them.
 */
const CLI_LOG_STARTS = ['- ', 'Received ', 'Found ', 'Failed to ', 'All assets were already', 'Uploading ', 'Successfully uploaded ', 'Skipped '];
const isCliLogLine = (line: string): boolean => CLI_LOG_STARTS.some((start) => line.startsWith(start));

/**
 * The CLI's own `- <path> - <error>` entry for a file it could not hash or upload, the error kept
 * whole over the lines after it up to the CLI's next log line or entry. `log` is the output
 * before the `-j` result.
 */
function failureText(log: string[], resolved: string): string | undefined {
  const prefix = `- ${resolved} - `;
  const at = log.findIndex((line) => line.startsWith(prefix));
  if (at === -1) return undefined;
  const next = log.findIndex((line, i) => i > at && isCliLogLine(line));
  return [log[at].slice(prefix.length), ...log.slice(at + 1, next === -1 ? undefined : next)].join('\n').trim();
}

/** A file's result, read from the CLI's output by `key`, the resolved path the file was uploaded from. */
type Outcome = (file: MediaFile, key: string) => FileResult;

/**
 * Each file's result from a finished `immich upload -j`, matched on the resolved path it was
 * uploaded from: uploaded is `done` and a duplicate `skipped`, both at the asset id; anything else
 * did not make it.
 */
function landing(result: CliResult, log: string[]): Outcome {
  const uploaded = byPath(result.newAssets);
  const duplicates = byPath(result.duplicates);
  return (file, key) =>
    listed(file, uploaded, key, 'done') ??
    listed(file, duplicates, key, 'skipped') ??
    failure(file, failureText(log, key) ?? NOT_UPLOADED);
}

/** How one chunk's files fared: by file from the `-j` result, or all failed with one reason. */
async function chunkOutcome(args: string[], env: CliEnv, signal?: AbortSignal): Promise<Outcome> {
  // No time limit (D8): a cancel is how a running chunk ends.
  const ran = await runCli(args, env, 0, signal);
  if (!ran.ok) return (file) => (ran.aborted === true ? cancelled(file) : failure(file, ran.error));
  const lines = rawLines(ran.stdout);
  const found = findJson(lines, CliResultSchema);
  if (found === undefined) return (file) => failure(file, NO_JSON);
  return landing(found.value, lines.slice(0, found.at));
}

/** A file and the path it uploads from: its own, or its staged copy. */
interface Upload {
  file: MediaFile;
  from: string;
}

/** A chunk ready for `immich upload` (R150). */
interface StagedChunk {
  /** The files the CLI is given, each with the path it uploads from, in chunk order. */
  uploads: Upload[];
  /** The files whose copy could not be made, each failed. */
  failed: FileResult[];
  /** Removes the chunk's staged copies. */
  cleanup: () => Promise<void>;
}

/** The directory of a row's staged copies. */
const rowDir = (file: MediaFile, ctx: ExportContext): string => path.join(ctx.workDir, STAGING_DIR, String(file.fileRowId));

/**
 * Where `file`, the `at`th of its chunk, is staged: under its own name, which the CLI names the
 * asset by, in a directory of its own. Files derived from one source share its row and may share
 * a name, within one variant too, so the position in the chunk keeps every copy apart.
 */
const stagedPath = (file: MediaFile, at: number, ctx: ExportContext): string =>
  path.join(rowDir(file, ctx), String(at), path.basename(file.path));

/**
 * Where `file`, the `at`th of its chunk, uploads from. With no usable mtime, a copy in the work dir
 * whose mtime is the job's start, which the CLI sends as the asset's dates (R150). The file itself
 * is never touched: a card is read-only, and the instances after this one read a camera
 * download's own mtime. A copy that fails fails the file, a card read error as a read error.
 */
async function uploadFrom(file: MediaFile, at: number, ctx: ExportContext): Promise<Upload | FileResult> {
  if (!needsJobStartMtime(file, ctx.tz)) return { file, from: file.path };
  const copy = stagedPath(file, at, ctx);
  try {
    await mkdir(path.dirname(copy), { recursive: true });
    await hashingCopy(file.path, copy, { mtime: instantOf(ctx.tokenContext(file).imported, ctx.tz), signal: ctx.signal });
  } catch (err) {
    if (ctx.signal?.aborted === true) return cancelled(file);
    return failure(file, (isSourceError(err) ? READ_ERROR_PREFIX : '') + messageOf(err));
  }
  return { file, from: copy };
}

/**
 * Stages the chunk's files that need it, a few at a time. `cleanup` removes every row directory
 * the chunk staged into, a failed copy's too; one that will not go is left to the job's end, which
 * removes the work dir.
 */
async function stageChunk(chunk: MediaFile[], ctx: ExportContext): Promise<StagedChunk> {
  const limit = pLimit(STAGE_CONCURRENCY);
  const sources = await Promise.all(chunk.map((file, at) => limit(() => uploadFrom(file, at, ctx))));
  const dirs = new Set(chunk.filter((file) => needsJobStartMtime(file, ctx.tz)).map((file) => rowDir(file, ctx)));
  return {
    uploads: sources.filter((s): s is Upload => 'from' in s),
    failed: sources.filter((s): s is FileResult => !('from' in s)),
    cleanup: async () => {
      await Promise.all([...dirs].map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
    },
  };
}

/**
 * One chunk's results, one per file, its staged copies removed whether or not the CLI ran or
 * worked. Each upload is read back by the resolved path it went from, so two files that name one
 * path both get a result.
 */
async function uploadChunk(cfg: ImmichConfig, chunk: MediaFile[], album: string, ctx: ExportContext): Promise<FileResult[]> {
  const staged = await stageChunk(chunk, ctx);
  try {
    if (staged.uploads.length === 0) return staged.failed;
    const resultOf = await chunkOutcome(cliArgs(cfg, staged.uploads.map((u) => u.from), album), cliEnv(cfg), ctx.signal);
    const results = staged.uploads.map((u) => resultOf(u.file, path.resolve(u.from)));
    // A chunk is the unit: an orderly stop ends it as a cancel does (D154), and the files it had uploaded are skipped by the next run.
    if (results.some((r) => r.aborted === true)) {
      ctx.log('info', `the Immich CLI was ended by the stop in the middle of a chunk of ${CHUNK} files; the files it had already uploaded are skipped at the next run, which asks the server for each checksum first`);
    }
    return [...staged.failed, ...results];
  } finally {
    await staged.cleanup();
  }
}

/** One chunk's results; a file the CLI uploaded or already had counts its bytes as progress. */
async function* chunkResults(cfg: ImmichConfig, chunk: MediaFile[], album: string, ctx: ExportContext): AsyncGenerator<FileResult> {
  const results = await uploadChunk(cfg, chunk, album, ctx);
  for (const r of results) {
    if (r.status !== 'failed') ctx.progress(r.file.size, r.file.relpath);
    yield r;
  }
}

/** Whether `file` is copied into the work dir before it uploads (R150). */
const needsStaging = (file: MediaFile, ctx: ExportContext): boolean => needsJobStartMtime(file, ctx.tz);

/**
 * The bytes the work dir has room to stage, beyond the reserve that keeps `aim.db`'s volume from filling (D5, C3-03); unlimited when
 * the reading fails, so a volume `statfs` cannot read stages as it always did.
 */
async function stagingRoom(ctx: ExportContext): Promise<number> {
  try {
    await mkdir(ctx.workDir, { recursive: true });
    return Math.max(0, (await (freeSpace ?? freeBytes)(ctx.workDir)) - WORK_RESERVE_BYTES);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** The next batch of an album's files: at most `CHUNK`, the copies it stages within the room; `refused` are the files that alone do not fit. */
interface Batch {
  files: MediaFile[];
  refused: MediaFile[];
  /** The index in the album's files after the last one this batch took or refused. */
  end: number;
  /** True when a file that fits alone was left for the next batch because the room ran out. */
  cut: boolean;
  /** The room the batch was fitted to (unlimited when it was not read). */
  room: number;
}

/**
 * Fits the batch starting at `from` to the room (D5): files are taken in order while their staged copies, together, fit. A file whose copy
 * alone does not fit is refused; one that does not fit beside the others waits for the next batch, which reads the room again, the
 * copies of this one having been removed by then. A file uploaded in place stages nothing and costs nothing; with none to stage the
 * room is not even read.
 */
async function nextBatch(files: MediaFile[], from: number, ctx: ExportContext): Promise<Batch> {
  const window = files.slice(from, from + CHUNK);
  if (!window.some((file) => needsStaging(file, ctx))) return { files: window, refused: [], end: from + window.length, cut: false, room: Number.POSITIVE_INFINITY };
  const room = await stagingRoom(ctx);
  const batch: Batch = { files: [], refused: [], end: from, cut: false, room };
  let used = 0;
  for (const file of window) {
    const cost = needsStaging(file, ctx) ? file.size : 0;
    if (cost > room) {
      batch.refused.push(file);
    } else if (used + cost > room) {
      batch.cut = true;
      break;
    } else {
      used += cost;
      batch.files.push(file);
    }
    batch.end += 1;
  }
  return batch;
}

/** The result of a file whose staged copy alone does not fit in the room. */
const noRoom = (file: MediaFile, room: number): FileResult => failure(file, `No room to stage: needs ${formatBytes(file.size)}, ${formatBytes(room)} free beyond the reserve`);

/** One album's files, batch by batch; the room is read before each batch that stages, and one line says once that it cut a batch short. */
async function* albumResults(cfg: ImmichConfig, files: MediaFile[], album: string, ctx: ExportContext): AsyncGenerator<FileResult> {
  let said = false;
  for (let at = 0; at < files.length; ) {
    if (ctx.cancelled()) return;
    const batch = await nextBatch(files, at, ctx); // NOSONAR: each batch reads the room its predecessor's removed copies freed
    if (batch.cut && !said) {
      said = true;
      ctx.log('info', `Immich (CLI): staging in smaller batches, the work dir has room for ${formatBytes(batch.room)} of copies beyond its reserve`);
    }
    for (const file of batch.refused) yield noRoom(file, batch.room);
    if (batch.files.length > 0) yield* chunkResults(cfg, batch.files, album, ctx);
    at = batch.end;
  }
}

async function* exportFiles(cfg: ImmichConfig, files: MediaFile[], ctx: ExportContext): AsyncGenerator<FileResult> {
  // `immich upload` takes files only (R537): the sidecars a transform made are not sent; the API exporter sends them as `sidecarData`.
  if (files.some((file) => (file.derivedSidecars ?? []).length > 0)) {
    ctx.log('info', 'Sidecars made by a transform (a metadata stamp) are not sent by the Immich (CLI) exporter; the Immich exporter sends them with the asset');
  }
  // A cancelled job or an empty list asks nothing: the ping can take its 10 s against a server that does not answer.
  if (files.length === 0 || ctx.cancelled()) return;
  // Once per job: the CLI would follow a redirect with the key, so no file goes to it behind one.
  const redirected = await redirectProblem(cfg);
  if (redirected !== undefined) {
    for (const file of files) yield failure(file, redirected);
    return;
  }
  for (const [album, group] of byAlbum(cfg.album_template, files, ctx)) {
    yield* albumResults(cfg, group, album, ctx);
  }
}

/** The fallback for when `@immich/sdk` and the server drift apart: the same config, uploaded by the `immich` CLI. */
export const immichCliExporter: ExporterType<typeof ImmichConfigSchema> = {
  pluginKind: 'exporter',
  typeId: 'immich-cli',
  displayName: 'Immich (CLI)',
  config: ImmichConfigSchema,
  keepsBytes: true,
  takes: ['photo', 'video'],
  supportsTest: true,
  create: (_instanceId, config) => ({
    validate: () => validateCli(config),
    test: () => testCli(config),
    export: (files, ctx) => exportFiles(config, files, ctx),
  }),
};
