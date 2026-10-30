import path from 'node:path';
import { z } from 'zod';
import type { ExportContext, ExporterType, FileResult, MediaFile, TestResult } from '@aim/core/plugins';
import { errorMessage } from '../plugins/registry.ts';
import { commandExists, run, SysError } from '../sys.ts';
import type { RunResult } from '../sys.ts';
import { cliFailure, findJson, meaningful, rawLines } from './cli-output.ts';
import { ImmichConfigSchema, validateImmich } from './immich.ts';
import type { ImmichConfig } from './immich.ts';
import { albumOf, immichApiUrl } from './immich-shared.ts';

const IMMICH = 'immich';
/** Files per `immich upload` call, which keeps its argv short. */
const CHUNK = 100;
/** `test()` gives up on a server that accepts the connection and never answers. */
const TEST_TIMEOUT_MS = 30_000;
const NO_JSON = 'immich-cli gave no JSON result';
const NO_ASSET_ID = 'immich-cli gave no asset id';
const NOT_UPLOADED = 'Not uploaded by immich-cli';
const VISIBILITY_WARNING = 'Immich (CLI) cannot set visibility; files land in the timeline';

type Lookup = typeof commandExists;
let lookup: Lookup | null = null;

/** Test seam: replace the PATH lookup `validate()` makes; null restores `commandExists`. */
export function setCommandExists(fn: Lookup | null): void {
  lookup = fn;
}

/**
 * One `immich upload` call's argv; `-j` makes the CLI print where each file landed, and
 * `--no-progress` keeps its progress bars out of stderr, which nobody watches. The URL and key
 * travel in `cliEnv`, never here, and `--delete` never does.
 */
export function cliArgs(config: ImmichConfig, paths: string[], album?: string): string[] {
  const options = ['-j', '--no-progress', '--concurrency', String(config.concurrency), ...(album ? ['--album-name', album] : [])];
  return ['upload', ...options, ...paths];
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

/** A run that never finished (spawn failure, kill, timeout), or a stub's error. */
function thrownFailure(sub: string, err: unknown, timeoutMs: number): string {
  if (!(err instanceof SysError)) return errorMessage(err);
  const said = cliFailure(err.stderr, '');
  if (said !== undefined) return said;
  const timedOut = timeoutMs > 0 && err.message.includes(' timed out after ');
  return timedOut ? `${IMMICH} ${sub} timed out after ${timeoutMs}ms` : `${IMMICH} ${sub} failed`;
}

type Ran = { ok: true; stdout: string } | { ok: false; error: string };

/** Runs `immich <args>` (`timeoutMs` 0: no limit); its stdout when it exits 0, else why it failed. */
async function runCli(args: string[], env: CliEnv, timeoutMs: number): Promise<Ran> {
  const sub = args[0];
  let r: RunResult;
  try {
    r = await run(IMMICH, args, { env, timeoutMs, allowNonZero: true });
  } catch (err) {
    return { ok: false, error: thrownFailure(sub, err, timeoutMs) };
  }
  if (r.code === 0) return { ok: true, stdout: r.stdout };
  return { ok: false, error: cliFailure(r.stderr, r.stdout) ?? `${IMMICH} ${sub} exited with code ${r.code}` };
}

async function validateCli(cfg: ImmichConfig): Promise<string[]> {
  const problems = await validateImmich(cfg);
  if (!(await (lookup ?? commandExists)(IMMICH))) problems.push('immich CLI not found on PATH');
  return problems;
}

async function testCli(cfg: ImmichConfig): Promise<TestResult> {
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

/**
 * Each file's result from a finished `immich upload -j`, matched on its resolved path: uploaded
 * is `done` and a duplicate `skipped`, both at the asset id; anything else did not make it.
 */
function landing(result: CliResult, log: string[]): (file: MediaFile) => FileResult {
  const uploaded = byPath(result.newAssets);
  const duplicates = byPath(result.duplicates);
  return (file) => {
    const key = path.resolve(file.path);
    return (
      listed(file, uploaded, key, 'done') ??
      listed(file, duplicates, key, 'skipped') ??
      failure(file, failureText(log, key) ?? NOT_UPLOADED)
    );
  };
}

/** How one chunk's files fared: by file from the `-j` result, or all failed with one reason. */
async function chunkOutcome(args: string[], env: CliEnv): Promise<(file: MediaFile) => FileResult> {
  const ran = await runCli(args, env, 0);
  if (!ran.ok) return (file) => failure(file, ran.error);
  const lines = rawLines(ran.stdout);
  const found = findJson(lines, CliResultSchema);
  if (found === undefined) return (file) => failure(file, NO_JSON);
  return landing(found.value, lines.slice(0, found.at));
}

/** One chunk's results; a file the CLI uploaded or already had counts its bytes as progress. */
async function* chunkResults(cfg: ImmichConfig, chunk: MediaFile[], album: string, ctx: ExportContext): AsyncGenerator<FileResult> {
  const resultOf = await chunkOutcome(cliArgs(cfg, chunk.map((file) => file.path), album), cliEnv(cfg));
  for (const file of chunk) {
    const r = resultOf(file);
    if (r.status !== 'failed') ctx.progress(file.size, file.relpath);
    yield r;
  }
}

async function* exportFiles(cfg: ImmichConfig, files: MediaFile[], ctx: ExportContext): AsyncGenerator<FileResult> {
  if (cfg.visibility !== 'timeline') ctx.log('warn', VISIBILITY_WARNING);
  for (const [album, group] of byAlbum(cfg.album_template, files, ctx)) {
    for (let at = 0; at < group.length; at += CHUNK) {
      if (ctx.cancelled()) return;
      yield* chunkResults(cfg, group.slice(at, at + CHUNK), album, ctx);
    }
  }
}

/** The fallback for when `@immich/sdk` and the server drift apart: the same config, uploaded by the `immich` CLI. */
export const immichCliExporter: ExporterType<typeof ImmichConfigSchema> = {
  pluginKind: 'exporter',
  typeId: 'immich-cli',
  displayName: 'Immich (CLI)',
  config: ImmichConfigSchema,
  supportsTest: true,
  create: (_instanceId, config) => ({
    validate: () => validateCli(config),
    test: () => testCli(config),
    export: (files, ctx) => exportFiles(config, files, ctx),
  }),
};
