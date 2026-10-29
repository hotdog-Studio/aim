import type { ExportContext, ExporterType, FileResult, MediaFile, TestResult } from '@aim/core/plugins';
import { errorMessage } from '../plugins/registry.ts';
import { commandExists, run, SysError } from '../sys.ts';
import { ImmichConfigSchema, validateImmich } from './immich.ts';
import type { ImmichConfig } from './immich.ts';

const IMMICH = 'immich';
/** Files per `immich upload` call, which keeps its argv short. */
const CHUNK = 100;
/** What a file the CLI uploaded reports as its location: the CLI does not say which asset it became. */
const UPLOADED = 'uploaded';

type Lookup = typeof commandExists;
let lookup: Lookup | null = null;

/** Test seam: replace the PATH lookup `validate()` makes; null restores `commandExists`. */
export function setCommandExists(fn: Lookup | null): void {
  lookup = fn;
}

/** One `immich upload` call's argv. The URL and key travel in `cliEnv`, never here, and `--delete` never does. */
export function cliArgs(config: ImmichConfig, paths: string[], album?: string): string[] {
  return ['upload', '--concurrency', String(config.concurrency), ...(album ? ['--album-name', album] : []), ...paths];
}

/**
 * Env twins of `immich upload` options that delete files on the card, never exit, or upload
 * nothing. The CLI turns such an option on when its variable merely exists, so each is unset
 * rather than blanked (R97).
 */
const UNSET_ENV = ['IMMICH_DELETE_ASSETS', 'IMMICH_DELETE_DUPLICATES', 'IMMICH_WATCH_CHANGES', 'IMMICH_DRY_RUN'];
const VISIBILITY_WARNING = 'Immich (CLI) cannot set visibility; files land in the timeline';

type CliEnv = Record<string, string | undefined>;

/**
 * Every `immich` call's environment: the server and key, so neither shows in argv, a `SysError`
 * or the job log, and `UNSET_ENV` unset whatever the worker inherited.
 */
function cliEnv(cfg: ImmichConfig): CliEnv {
  const root = cfg.url.endsWith('/') ? cfg.url.slice(0, -1) : cfg.url;
  const unset: CliEnv = Object.fromEntries(UNSET_ENV.map((key) => [key, undefined]));
  return { ...unset, IMMICH_INSTANCE_URL: `${root}/api`, IMMICH_API_KEY: cfg.api_key };
}

const lines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** The CLI's last stderr line; without one, the exit code (a `SysError` message would list every path). */
function failureOf(err: unknown): string {
  if (!(err instanceof SysError)) return errorMessage(err);
  const last = lines(err.stderr).at(-1);
  if (last !== undefined) return last;
  const head = `${err.cmd} ${err.args[0]}`;
  return err.code === null ? `${head} failed` : `${head} exited with code ${err.code}`;
}

async function validateCli(cfg: ImmichConfig): Promise<string[]> {
  const problems = await validateImmich(cfg);
  if (!(await (lookup ?? commandExists)(IMMICH))) problems.push('immich CLI not found on PATH');
  return problems;
}

async function testCli(cfg: ImmichConfig): Promise<TestResult> {
  try {
    const { stdout } = await run(IMMICH, ['server-info'], { env: cliEnv(cfg) });
    return { ok: true, message: lines(stdout)[0] ?? 'immich CLI reachable' };
  } catch (err) {
    return { ok: false, message: failureOf(err) };
  }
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

/** Runs one `immich upload`; the reason it failed, or undefined when it exited 0. */
async function uploadFailure(args: string[], env: CliEnv): Promise<string | undefined> {
  try {
    await run(IMMICH, args, { env, timeoutMs: 0 });
    return undefined;
  } catch (err) {
    return failureOf(err);
  }
}

/** One chunk's results: every file `done` when the CLI exited 0, else every file `failed` with its reason. */
async function* chunkResults(cfg: ImmichConfig, chunk: MediaFile[], album: string, ctx: ExportContext): AsyncGenerator<FileResult> {
  const error = await uploadFailure(cliArgs(cfg, chunk.map((file) => file.path), album), cliEnv(cfg));
  for (const file of chunk) {
    if (error === undefined) {
      ctx.progress(file.size, file.relpath);
      yield { file, status: 'done', location: UPLOADED };
    } else {
      yield { file, status: 'failed', error };
    }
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
