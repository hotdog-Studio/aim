import path from 'node:path';
import { z } from 'zod';
import type { ExportContext, ExporterType, FileResult, MediaFile, TestResult } from '@aim/core/plugins';
import { errorMessage } from '../plugins/registry.ts';
import { commandExists, run, SysError } from '../sys.ts';
import type { RunResult } from '../sys.ts';
import { ImmichConfigSchema, validateImmich } from './immich.ts';
import type { ImmichConfig } from './immich.ts';

const IMMICH = 'immich';
/** Files per `immich upload` call, which keeps its argv short. */
const CHUNK = 100;
/** `test()` gives up on a server that accepts the connection and never answers. */
const TEST_TIMEOUT_MS = 30_000;
const NO_JSON = 'immich-cli gave no JSON result';
const NOT_UPLOADED = 'Not uploaded by immich-cli';
const VISIBILITY_WARNING = 'Immich (CLI) cannot set visibility; files land in the timeline';

type Lookup = typeof commandExists;
let lookup: Lookup | null = null;

/** Test seam: replace the PATH lookup `validate()` makes; null restores `commandExists`. */
export function setCommandExists(fn: Lookup | null): void {
  lookup = fn;
}

/**
 * One `immich upload` call's argv; `-j` makes the CLI print where each file landed. The URL and
 * key travel in `cliEnv`, never here, and `--delete` never does.
 */
export function cliArgs(config: ImmichConfig, paths: string[], album?: string): string[] {
  return ['upload', '-j', '--concurrency', String(config.concurrency), ...(album ? ['--album-name', album] : []), ...paths];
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
  const root = cfg.url.endsWith('/') ? cfg.url.slice(0, -1) : cfg.url;
  return { ...env, IMMICH_INSTANCE_URL: `${root}/api`, IMMICH_API_KEY: cfg.api_key };
}

const CliAssetSchema = z.object({ id: z.string(), filepath: z.string() });
/** What `immich upload -j` prints once its batch is done (`uploadBatch` in @immich/cli 2.x); `newFiles` is not read. */
const CliResultSchema = z.object({ newAssets: z.array(CliAssetSchema), duplicates: z.array(CliAssetSchema) });
type CliResult = z.infer<typeof CliResultSchema>;
/** The body the CLI's `logError` prints under the status line of an HTTP error. */
const HttpBodySchema = z.object({ message: z.union([z.string(), z.array(z.string())]) });

const rawLines = (text: string): string[] => text.split(/\r?\n/);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The object `schema` accepts that starts on line `at` and ends on a later line ending in `}`. */
function objectFrom<T>(lines: string[], at: number, schema: z.ZodType<T>): T | undefined {
  for (let end = at; end < lines.length; end++) {
    if (!lines[end].trimEnd().endsWith('}')) continue;
    const parsed = schema.safeParse(parseJson(lines.slice(at, end + 1).join('\n')));
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

/**
 * The first JSON object `schema` accepts among other output, and the line it starts on. The CLI
 * prints its objects with their braces at the start of a line, so only such a line can open one.
 */
function findJson<T>(lines: string[], schema: z.ZodType<T>): { value: T; at: number } | undefined {
  for (const [at, line] of lines.entries()) {
    if (!line.startsWith('{')) continue;
    const value = objectFrom(lines, at, schema);
    if (value !== undefined) return { value, at };
  }
  return undefined;
}

const STACK_FRAME = /^\s+at /;
const CAUSE = '[cause]: ';

/** Says nothing about the failure: blank, a bare brace or caret, a stack frame, Node's banner, execFile's argv. */
function isNoise(line: string): boolean {
  const text = line.trim();
  return (
    text === '' ||
    text === '}' ||
    text === '^' ||
    STACK_FRAME.test(line) ||
    text.startsWith('Node.js v') ||
    text.startsWith('Command failed:')
  );
}

const meaningful = (text: string): string[] =>
  rawLines(text)
    .filter((line) => !isNoise(line))
    .map((line) => line.trim());

/** `<status line>: <message>` from the status line and JSON body the CLI prints for an HTTP error. */
function httpFailure(stderr: string): string | undefined {
  const lines = rawLines(stderr);
  const found = findJson(lines, HttpBodySchema);
  if (found === undefined) return undefined;
  const { message } = found.value;
  const text = Array.isArray(message) ? message.join('; ') : message;
  const head = found.at > 0 ? lines[found.at - 1].trim() : '';
  return head === '' ? text : `${head}: ${text}`;
}

/**
 * What the CLI said went wrong (R100): the deepest `[cause]` of a crash, an HTTP error's message,
 * the last `Error:` line, the last stderr line, then the last stdout line; undefined when silent.
 */
function cliFailure(stderr: string, stdout: string): string | undefined {
  const lines = meaningful(stderr);
  const cause = lines.findLast((line) => line.startsWith(CAUSE));
  if (cause !== undefined) return cause.slice(CAUSE.length);
  return httpFailure(stderr) ?? lines.findLast((line) => line.includes('Error:')) ?? lines.at(-1) ?? meaningful(stdout).at(-1);
}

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

/** The file's album name; '' for none. A name that cannot be rendered, or renders empty, is warned about. */
function albumOf(template: string, file: MediaFile, ctx: ExportContext): string {
  if (template === '') return '';
  try {
    const name = ctx.render(template, file).trim();
    if (name === '') ctx.log('warn', `${file.relpath}: not added to an Immich album: the album name renders empty`);
    return name;
  } catch (err) {
    ctx.log('warn', `${file.relpath}: not added to an Immich album: ${errorMessage(err)}`);
    return '';
  }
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

/** Resolved path → asset id. */
const byPath = (assets: CliResult['newAssets']): Map<string, string> =>
  new Map(assets.map((asset) => [path.resolve(asset.filepath), asset.id]));

/** The CLI's own `- <path> - <error>` line for a file it could not hash or upload. */
function failureLine(lines: string[], resolved: string): string | undefined {
  const prefix = `- ${resolved} - `;
  return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length).trim();
}

/**
 * Each file's result from a finished `immich upload -j`, matched on its resolved path: uploaded
 * is `done` and a duplicate `skipped`, both at the asset id; anything else did not make it.
 */
function landing(result: CliResult, stdout: string): (file: MediaFile) => FileResult {
  const uploaded = byPath(result.newAssets);
  const duplicates = byPath(result.duplicates);
  const lines = rawLines(stdout);
  return (file) => {
    const key = path.resolve(file.path);
    const id = uploaded.get(key);
    if (id !== undefined) return { file, status: 'done', location: id };
    const existing = duplicates.get(key);
    if (existing !== undefined) return { file, status: 'skipped', location: existing };
    return failure(file, failureLine(lines, key) ?? NOT_UPLOADED);
  };
}

/** How one chunk's files fared: by file from the `-j` result, or all failed with one reason. */
async function chunkOutcome(args: string[], env: CliEnv): Promise<(file: MediaFile) => FileResult> {
  const ran = await runCli(args, env, 0);
  if (!ran.ok) return (file) => failure(file, ran.error);
  const result = findJson(rawLines(ran.stdout), CliResultSchema)?.value;
  if (result === undefined) return (file) => failure(file, NO_JSON);
  return landing(result, ran.stdout);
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
