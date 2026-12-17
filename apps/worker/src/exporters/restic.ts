import { stat } from 'node:fs/promises';
import path from 'node:path';
import pLimit from 'p-limit';
import { z } from 'zod';
import { configDirOf, currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { LayoutError, SAMPLE_FILES, malformedTokens, renderTemplate } from '@aim/core/layout';
import type { ExportContext, Exporter, ExporterType, FileResult, MediaFile, SourceConfigProblem, TestResult } from '@aim/core/plugins';
import { READ_ERROR_PREFIX } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { underAllowedFolders } from '../fsdirs.ts';
import { exitWordsAfter } from '../exit-words.ts';
import { commandExists, run, stream, SysError } from '../sys.ts';
import { leftOutWords, notInstalledWords, resolveTool, shimRefusal } from '../tools.ts';
import { pathFor } from '../root-compare.ts';
import { REMOTE_NAME } from './rclone.ts';

const RESTIC = 'restic';
export const NOT_INSTALLED = 'restic is not installed';
const OUTSIDE_ROOTS = 'A local repository must be under AIM_ALLOWED_ROOTS';
const SHAPES = 'Use an absolute folder path, or s3:, b2:, rest: or rclone:<remote>:<path>';
export const SFTP_REFUSED = 'sftp: repositories need an ssh client the image does not have — use an rclone: repository over an rclone sftp remote';
export const RCLONE_REMOTE_REFUSED =
  'An rclone: repository is rclone:<remote>:<path> with the name of a remote from rclone.conf; a connection string (rclone:name,option=value: or rclone::backend:) is not accepted';
export const USERINFO_REFUSED = 'put REST credentials in the REST user and password fields';
/**
 * The most `restic cat config` may take to answer (a repository that does not answer in this time is not reachable) and the most
 * `restic init` may take (it writes the repository's first files, over a slow link). Either also ends when the job is cancelled.
 */
const OPEN_TIMEOUT_MS = 30_000;
const INIT_TIMEOUT_MS = 120_000;
/** Files `stat`ed at a time before the backup: a job can hold thousands, and queueing one `stat` per file at once would swamp the thread pool. */
export const STAT_CONCURRENCY = 16;
/** How many of restic's last stderr lines a failed backup carries. */
const STDERR_LINES = 10;
/** The short snapshot id restic itself shows. */
const SHORT_ID = 8;
/** restic's exit codes for a repository that is not there (10, since 0.17.0) and a wrong password (12, since 0.17.1). */
const EXIT_NO_REPOSITORY = 10;
const EXIT_WRONG_PASSWORD = 12;
/** The RCLONE_* settings restic's rclone keeps from the worker: an encrypted rclone.conf needs them (as for rcd). */
const KEPT_RCLONE_ENV = new Set(['RCLONE_CONFIG_PASS', 'RCLONE_PASSWORD_COMMAND']);

type Lookup = typeof commandExists;
let lookup: Lookup | null = null;

/** Test seam: replace the PATH lookup for `restic`; null restores `commandExists`. */
export function setCommandExists(fn: Lookup | null): void {
  lookup = fn;
}

const resticInstalled = (): Promise<boolean> => (lookup ?? commandExists)(RESTIC);

/** The repositories restic can open that AIM accepts: a local folder, or one of these backends (rclone's needs `<remote>:<path>`). */
const REMOTE_REPOSITORY = /^(?:(?:s3|b2|rest):\S+|rclone:[^:]*:\S+)$/;
/** The part of `rclone:<remote>:<path>` before its second colon: `REMOTE_NAME` judges it, so no connection string gets through (C3-01). */
const RCLONE_REPOSITORY = /^rclone:([^:]*):/;
/** A `rest:`, `s3:` or `b2:` URL whose authority (right after the scheme's `//`) carries `user:pass@`; an `@` further on is just part of a path or a key. */
const USERINFO = /^(?:rest|s3|b2):(?:[a-z][a-z0-9+.-]*:)?\/\/[^/@\s]*@/i;
const isLocalRepository = (repository: string): boolean => path.isAbsolute(repository) || /^[A-Za-z]:[\\/]/.test(repository);
const isRemoteRepository = (repository: string): boolean => REMOTE_REPOSITORY.test(repository);

/** Why `repository` is not one AIM accepts (R627: no `sftp:`; R628: no credentials in the string), or undefined when it is. */
export function repositoryProblem(repository: string): string | undefined {
  if (repository.startsWith('sftp:')) return SFTP_REFUSED;
  if (isLocalRepository(repository)) return undefined;
  if (!isRemoteRepository(repository)) return SHAPES;
  if (usesRclone({ repository }) && !REMOTE_NAME.test(RCLONE_REPOSITORY.exec(repository)?.[1] ?? '')) return RCLONE_REMOTE_REFUSED;
  return USERINFO.test(repository) ? USERINFO_REFUSED : undefined;
}

/** What is wrong with a tag template that could not be rendered with any file: a malformed or unknown token. */
function templateProblem(template: string): string | undefined {
  const malformed = malformedTokens(template);
  if (malformed.length > 0) return `Unbalanced or malformed token near "${malformed[0]}"`;
  try {
    renderTemplate(template, SAMPLE_FILES[0]!);
    return undefined;
  } catch (e) {
    if (e instanceof LayoutError) return e.message;
    throw e;
  }
}

export const ResticConfigSchema = z.object({
  repository: z
    .string()
    .trim()
    .min(1)
    .superRefine((value, ctx) => {
      const problem = repositoryProblem(value);
      if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
    })
    .meta({
      title: 'Repository',
      // A hint for the page only: the desktop app offers its folder dialog for a local repository. The value still takes a URL, which is
      // typed and saved as typed; `locationProblem` judges it exactly as before, and no folder check of the page's applies (design 6.5).
      widget: 'dir',
      description: 'A folder (under AIM_ALLOWED_ROOTS), or s3:, b2:, rest: or rclone:<remote>:<path>. The credentials of s3: and b2: come from the worker\'s environment, those of rest: go in the REST fields',
    }),
  password: z.string().min(1).meta({ secret: true, title: 'Password', description: 'The repository password; restic cannot open the data without it' }),
  rest_user: z.string().optional().meta({ title: 'REST user', description: 'For a rest: repository that asks for a login' }),
  rest_password: z.string().optional().meta({ secret: true, title: 'REST password', description: 'The password of the REST user' }),
  tags: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .superRefine((template, ctx) => {
          const problem = templateProblem(template);
          if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
        }),
    )
    .default(['job-{job}', '{card}'])
    .meta({ title: 'Tags', description: 'Snapshot tags, one per line; {job} and {card} (the nickname) work here' }),
  init_if_missing: z.boolean().default(false).meta({ title: 'Create the repository if it does not exist', description: 'Runs restic init when the location holds no repository' }),
});
export type ResticConfig = z.infer<typeof ResticConfigSchema>;

type ResticEnv = Record<string, string | undefined>;

/** What restic is told to open: a local folder as the absolute, `..`-free path the root check judged, so it cannot check as one path and open as another. */
const repositoryArg = (repository: string, platform: Platform): string => {
  const paths = pathFor(platform);
  return paths.isAbsolute(repository) ? paths.resolve(repository) : repository;
};

/** `<AIM_CONFIG_DIR>/rclone/rclone.conf`, the config the worker's own rclone uses (app.ts). */
const rcloneConfigPath = (env: NodeJS.ProcessEnv, platform: Platform): string => pathFor(platform).join(configDirOf(env, platform), 'rclone', 'rclone.conf');

/**
 * Every restic call's environment. Each inherited `RESTIC_*` and `RCLONE_*` setting is unset (the ones an encrypted rclone.conf needs
 * stay): restic and the rclone it starts read their options from them, and a stray `RESTIC_PASSWORD_FILE` or `RCLONE_DRY_RUN` would
 * change what a call does. Then the repository and password, so neither shows in argv, an error or the job log; the cache on the
 * config volume (the worker's HOME may not be writable); and for `rclone:` the config the worker's rclone uses. `AWS_*`, `B2_*` and
 * the like stay inherited: they are how `s3:` and `b2:` repositories get their credentials.
 */
export function resticEnv(config: ResticConfig, env: NodeJS.ProcessEnv = process.env, platform: Platform = currentPlatform()): ResticEnv {
  const out: ResticEnv = {};
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if ((name.startsWith('RESTIC_') || name.startsWith('RCLONE_')) && !KEPT_RCLONE_ENV.has(name)) out[key] = undefined;
  }
  return {
    ...out,
    RESTIC_REPOSITORY: repositoryArg(config.repository, platform),
    RESTIC_PASSWORD: config.password,
    RESTIC_CACHE_DIR: pathFor(platform).join(configDirOf(env, platform), 'restic-cache'),
    ...(usesRclone(config) ? { RCLONE_CONFIG: rcloneConfigPath(env, platform) } : {}),
    ...(config.rest_user ? { RESTIC_REST_USERNAME: config.rest_user } : {}),
    ...(config.rest_password ? { RESTIC_REST_PASSWORD: config.rest_password } : {}),
  };
}

/**
 * `file` as restic reads the value of `rclone.program`. restic splits that value like a shell (`SplitShellStrings`): outside quotes a
 * backslash and any white space separate the words, a quote mark that does not follow a backslash opens or closes a quoted run (and is
 * itself a separator), and inside a run every character, a backslash and a space included, is kept as it is. So a path with a space
 * or a Windows path with backslashes breaks when bare, and is whole inside double quotes. A path holding a double quote goes in single
 * quotes; one holding both kinds cannot be written, and neither can one ending in a backslash (it would escape the closing quote), nor
 * one holding a line break (the CSV reading of `-o` before the split is by line, and a folder named so is not worth a guess): those come
 * back undefined.
 */
export function quoteForRestic(file: string): string | undefined {
  if (file === '' || file.endsWith('\\') || /[\r\n]/.test(file)) return undefined;
  const double = file.includes('"');
  if (double && file.includes("'")) return undefined;
  const mark = double ? "'" : '"';
  return `${mark}${file}${mark}`;
}

/** Whether restic starts rclone for this repository: an `rclone:` one. Also the tools report's test of whether a restic instance needs rclone. */
export function usesRclone(config: { repository?: unknown }): boolean {
  return typeof config.repository === 'string' && config.repository.startsWith('rclone:');
}

/**
 * The argument after `-o` that makes restic start `file` as its rclone. Two readers see it, one after the other, which the real restic
 * showed (`bare " in non-quoted-field`): `-o` is a list flag, so restic's flag library first reads the argument as one line of CSV
 * (a comma separates values, a `"` must be doubled inside a quoted field), and only then is the part after `rclone.program=` split
 * like a shell would (`quoteForRestic`). Both layers are always applied, so any path restic can be given comes back whole.
 * Undefined when `quoteForRestic` has no form for it.
 */
export function rcloneProgramOption(file: string): string | undefined {
  const quoted = quoteForRestic(file);
  if (quoted === undefined) return undefined;
  const setting = `rclone.program=${quoted}`;
  return `"${setting.replaceAll('"', '""')}"`;
}

/**
 * The global options that make restic start the rclone AIM found in the tools folder or the bundled folder for an `rclone:` repository:
 * `-o <rcloneProgramOption>`, ahead of the subcommand. An rclone on PATH is left to restic, which finds it itself exactly as it
 * always did, so nothing is added for it; nothing for any other repository, and nothing when rclone is nowhere (restic then reports its
 * own failure). A `.cmd` shim is refused wherever it was found: restic's own lookup would run it through a shell (design 5.4).
 */
async function rcloneOptions(config: ResticConfig): Promise<string[]> {
  if (!usesRclone(config)) return [];
  const found = await resolveTool('rclone');
  if (found === undefined) {
    // A tool the installer left out is said so here, before restic is run: restic would only fail on its own program lookup.
    const left = leftOutWords('rclone');
    if (left !== undefined) throw new SysError('rclone', [], null, '', left, 'failed');
    return [];
  }
  if (!found.runnable) throw new SysError('rclone', [], null, '', shimRefusal(found), 'failed');
  if (found.via === 'path') return [];
  const option = rcloneProgramOption(found.path);
  if (option === undefined) {
    const why = 'its path holds both kinds of quote mark or a line break, or ends in a backslash';
    throw new SysError('rclone', [], null, '', `The rclone at ${found.path} cannot be given to restic: ${why}. Move it to a folder without them.`, 'failed');
  }
  return ['-o', option];
}

/** A password shorter than this is not replaced in a shown text: a 1-3 character one would mangle unrelated words. URL credentials are always masked. */
const MIN_SCRUBBED = 4;

/** `text` without the passwords (of at least `MIN_SCRUBBED` characters) and without credentials in a URL (`rest:https://user:pass@host`), for anything that is shown. */
export function scrub(text: string, config: Pick<ResticConfig, 'password' | 'rest_password'>): string {
  const secrets = [config.password, config.rest_password].filter((secret): secret is string => secret !== undefined && secret.length >= MIN_SCRUBBED);
  const bare = secrets.reduce((shown, secret) => shown.split(secret).join('***'), text);
  return bare.replace(/\/\/[^/@\s]*@/g, '//***@');
}

/**
 * The arguments of the job's one `restic backup`. The files go on stdin, each path NUL-terminated (`--files-from-raw -`): a job can hold
 * thousands, more than argv carries. `--host` is the card, so one card's snapshots group together, and `--group-by host` picks the
 * latest of them as the parent whatever files it held; `--ignore-inode` because a card's FAT and exFAT inode numbers change from
 * one mount to the next, and restic would otherwise read every file again as changed.
 */
export function backupArgs(host: string, tags: readonly string[]): string[] {
  const tagArgs = tags.flatMap((tag) => ['--tag', tag]);
  return ['backup', '--json', '--verbose=2', '--host', host, '--group-by', 'host', '--ignore-inode', ...tagArgs, '--files-from-raw', '-'];
}

/** The tags of the job: each template rendered with the job's first file (the job and card tokens do not depend on the file), cleaned, once each. */
export function tagsOf(config: ResticConfig, files: readonly MediaFile[], ctx: Pick<ExportContext, 'render'>): string[] {
  const first = files[0];
  if (first === undefined) return [];
  const rendered = config.tags.map((template) => ctx.render(template, first).replaceAll(',', '_').trim());
  return [...new Set(rendered.filter((tag) => tag !== ''))];
}

// ── Repository: open it, make it ─────────────────────────────────────────────────────────────────────────────────────────────

interface Answer {
  code: number | null;
  text: string;
}

/**
 * One restic call to its end; a call that could not run, ran out of time or was cancelled answers `code: null` and says why. The
 * job's cancel (`signal`) ends the call and what restic started, so a cancel never waits out the 30 s open or the 120 s init.
 */
async function resticCall(config: ResticConfig, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<Answer> {
  try {
    const { stdout, stderr, code } = await run(RESTIC, [...(await rcloneOptions(config)), ...args], { env: resticEnv(config), timeoutMs, allowNonZero: true, signal });
    return { code, text: `${stderr}\n${stdout}`.trim() };
  } catch (e) {
    if (e instanceof SysError && e.kind === 'timeout') return { code: null, text: `timed out after ${timeoutMs / 1000} s` };
    if (e instanceof SysError && e.kind === 'aborted') return { code: null, text: 'cancelled' };
    return { code: null, text: messageOf(e) };
  }
}

const firstLines = (text: string, config: ResticConfig): string => scrub(text, config).split('\n').filter((line) => line.trim() !== '').slice(0, 3).join(' ');

const noRepository = (answer: Answer): boolean =>
  answer.code === EXIT_NO_REPOSITORY || /repository does not exist|Is there a repository at the following location/i.test(answer.text);
const wrongPassword = (answer: Answer): boolean => answer.code === EXIT_WRONG_PASSWORD || /wrong password/i.test(answer.text);

type Opened = { ok: true; created: boolean } | { ok: false; message: string };

/** `restic init`, when `init_if_missing` allows it and the location holds no repository. */
async function initRepository(config: ResticConfig, signal?: AbortSignal): Promise<Opened> {
  const made = await resticCall(config, ['init'], INIT_TIMEOUT_MS, signal);
  if (made.code === 0) return { ok: true, created: true };
  return { ok: false, message: `Could not create the repository: ${firstLines(made.text, config)}` };
}

/** Opens the repository with `restic cat config`; with `init_if_missing`, a location that holds none gets one (R598). */
async function openRepository(config: ResticConfig, signal?: AbortSignal): Promise<Opened> {
  const opened = await resticCall(config, ['cat', 'config'], OPEN_TIMEOUT_MS, signal);
  if (opened.code === 0) return { ok: true, created: false };
  if (noRepository(opened)) {
    return config.init_if_missing
      ? initRepository(config, signal)
      : { ok: false, message: 'There is no repository at that location (turn on "Create the repository if it does not exist" to make one)' };
  }
  if (wrongPassword(opened)) return { ok: false, message: 'Wrong password for the repository' };
  return { ok: false, message: `Could not open the repository: ${firstLines(opened.text, config)}` };
}

/** Opens the repository the way `openRepository` does. */
type Open = (signal?: AbortSignal) => Promise<Opened>;

/**
 * An instance's open, made once (M-8): the importer creates an exporter per instance per job and calls its `validate` (at prepare),
 * `validate` again (a later instance's recheck, after the earlier ones ran) and `export` on it, and each would otherwise open the
 * repository, with a `cat config` (and an `init`) that costs a round trip to a remote one. They share the first one's answer for as long
 * as the exporter lives, which is one job: the next job creates its own, and Test never uses this. An open that failed is forgotten, so
 * a later call asks the repository again (a cancel, a repository that was down a moment ago).
 */
function openOnce(config: ResticConfig): Open {
  let opening: Promise<Opened> | undefined;
  return (signal) => {
    opening ??= openRepository(config, signal).then((opened) => {
      if (!opened.ok) opening = undefined;
      return opened;
    });
    return opening;
  };
}

/**
 * Why the repository cannot be used, checked at save, at job start and by Test: a shape AIM refuses (`sftp:`, credentials in the string;
 * the schema refuses them too, this covers a config that did not go through it), or a local folder outside the allowed roots (R588).
 * Remote repositories have no path to check.
 */
export function locationProblem(repository: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const refused = repositoryProblem(repository);
  if (refused !== undefined) return refused;
  if (!isLocalRepository(repository)) return undefined;
  return underAllowedFolders(repository, env) ? undefined : OUTSIDE_ROOTS;
}

async function validateInstance(config: ResticConfig, open: Open, signal?: AbortSignal): Promise<string[]> {
  if (!(await resticInstalled())) return [notInstalledWords('restic')];
  const outside = locationProblem(config.repository);
  if (outside !== undefined) return [outside];
  const opened = await open(signal);
  return opened.ok ? [] : [opened.message];
}

async function testInstance(config: ResticConfig): Promise<TestResult> {
  if (!(await resticInstalled())) return { ok: false, message: notInstalledWords('restic') };
  const outside = locationProblem(config.repository);
  if (outside !== undefined) return { ok: false, message: outside };
  const opened = await openRepository(config);
  if (!opened.ok) return { ok: false, message: opened.message };
  return { ok: true, message: opened.created ? 'There was no repository there, so a new one was created.' : 'Opened the repository.' };
}

/** Save-time check (R588): a local repository is under the allowed roots. */
function problemsOf(config: ResticConfig): SourceConfigProblem[] {
  const problem = locationProblem(config.repository);
  return problem === undefined ? [] : [{ path: 'repository', message: problem }];
}

// ── Backup: restic's JSON lines ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A `verbose_status` (and `current_files`) item of restic's as the path of the file on this machine. restic prints these as SNAPSHOT paths,
 * which on Windows are not the paths it was given: the volume becomes a top folder and every separator a slash, so `C:\Users\me\a.jpg` is
 * `/C/Users/me/a.jpg`, `\\host\share\a.jpg` is `/\\host\share/a.jpg` and `\\?\C:\a.jpg` is `/\\?\C:/a.jpg` (all measured with restic 0.19.1
 * on Windows 11). An `error` item is the native path. Off Windows the item is the path as it was given and comes back as it is.
 */
export function resticItemPath(item: string, platform: Platform): string {
  if (platform !== 'win32') return item;
  const drive = /^\/([A-Za-z])(?:\/(.*))?$/s.exec(item);
  if (drive !== null) return `${drive[1]}:\\${(drive[2] ?? '').replaceAll('/', '\\')}`;
  return item.startsWith(String.raw`/\\`) ? item.slice(1).replaceAll('/', '\\') : item;
}

/** The two prefixes of a Windows path that name the same file as without them: `\\?\UNC\host\share` is `\\host\share`, `\\?\C:\a` is `C:\a`. */
const EXTENDED_UNC = /^\\\\\?\\UNC\\/;
const EXTENDED = /^\\\\\?\\/;

/**
 * The key two spellings of one file share, to compare a path restic printed with a path AIM sent: absolute and normalized (`path.resolve`,
 * as it always was). On Windows also without the `\\?\` prefix and case-folded, since one file there is one file whatever case a drive
 * letter or a folder is written in.
 */
export function resticFileKey(file: string, platform: Platform): string {
  if (platform !== 'win32') return path.resolve(file);
  return path.win32.resolve(file).replace(EXTENDED_UNC, '\\\\').replace(EXTENDED, '').toLowerCase();
}

/** What restic said about the job, line by line: the file verdicts, the errors, the progress and the snapshot. */
export class BackupLog {
  /** By the item path restic printed (as `resticFileKey` spells it): `new`, `modified` and `changed` are `done`, `unchanged` is `skipped`. */
  readonly actions = new Map<string, 'done' | 'skipped'>();
  readonly errors = new Map<string, string>();
  /** Errors that name no file. */
  readonly general: string[] = [];
  snapshot: string | undefined;
  private readonly onStatus: (bytesDone: number, current: string | undefined) => void;
  private readonly platform: Platform;

  constructor(onStatus: (bytesDone: number, current: string | undefined) => void, platform: Platform = currentPlatform()) {
    this.onStatus = onStatus;
    this.platform = platform;
  }

  /** The key of `file`, a path AIM sent, in the spelling `actions` and `errors` use. */
  keyOf(file: string): string {
    return resticFileKey(file, this.platform);
  }

  private keyOfItem(item: string): string {
    return resticFileKey(resticItemPath(item, this.platform), this.platform);
  }

  /** One line of restic's stdout or stderr; anything that is no JSON object with a `message_type` is not one of its messages. */
  feed(text: string): void {
    if (!text.trimStart().startsWith('{')) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const message = value as Record<string, unknown>;
    switch (message.message_type) {
      case 'verbose_status':
        this.verbose(message);
        break;
      case 'error':
        this.error(message);
        break;
      case 'status':
        this.status(message);
        break;
      case 'summary':
        if (typeof message.snapshot_id === 'string' && message.snapshot_id !== '') this.snapshot = message.snapshot_id;
        break;
      default:
        break;
    }
  }

  private verbose(message: Record<string, unknown>): void {
    if (typeof message.item !== 'string') return;
    const action = message.action;
    if (action === 'new' || action === 'modified' || action === 'changed') this.actions.set(this.keyOfItem(message.item), 'done');
    else if (action === 'unchanged') this.actions.set(this.keyOfItem(message.item), 'skipped');
  }

  private error(message: Record<string, unknown>): void {
    const detail = message.error;
    const text = typeof detail === 'object' && detail !== null && typeof (detail as { message?: unknown }).message === 'string' ? (detail as { message: string }).message : 'unknown error';
    if (typeof message.item === 'string') this.errors.set(this.keyOfItem(message.item), text);
    else this.general.push(text);
  }

  private status(message: Record<string, unknown>): void {
    if (typeof message.bytes_done !== 'number') return;
    const current = Array.isArray(message.current_files) && typeof message.current_files[0] === 'string' ? message.current_files[0] : undefined;
    this.onStatus(message.bytes_done, current === undefined ? undefined : resticItemPath(current, this.platform));
  }
}

/** How the restic process ended. */
type Ending = { code: number; tail: string[] } | { failed: string };

/**
 * Bytes reported to `ctx.progress`: restic's `bytes_done` (which also counts files it only compared) as deltas, never past the job's
 * total, then topped up to the size of every file once its result is known.
 */
class Progress {
  private sent = 0;
  private readonly total: number;
  private readonly ctx: Pick<ExportContext, 'progress'>;
  private readonly names: ReadonlyMap<string, string>;
  private readonly platform: Platform;

  constructor(files: readonly MediaFile[], ctx: Pick<ExportContext, 'progress'>, platform: Platform = currentPlatform()) {
    this.total = files.reduce((sum, file) => sum + file.size, 0);
    this.ctx = ctx;
    this.platform = platform;
    this.names = new Map(files.map((file) => [resticFileKey(file.path, platform), file.relpath]));
  }

  advance(to: number, current?: string): void {
    const delta = Math.min(to, this.total) - this.sent;
    if (delta <= 0) return;
    this.sent += delta;
    this.ctx.progress(delta, current === undefined ? undefined : this.names.get(resticFileKey(current, this.platform)));
  }
}

async function readable(file: MediaFile, statOf: typeof stat): Promise<string | undefined> {
  try {
    const info = await statOf(file.path);
    return info.isFile() ? undefined : `${READ_ERROR_PREFIX}${file.path} is not a file`;
  } catch (e) {
    return `${READ_ERROR_PREFIX}${messageOf(e)}`;
  }
}

/**
 * Each file's read error (undefined when it can be read), in the job's order, from a `stat` of it: at most `STAT_CONCURRENCY` run at
 * once. `statOf` is the filesystem's `stat`; a test passes one that counts the calls in flight (M-6).
 */
export function unreadableFiles(files: readonly MediaFile[], statOf: typeof stat = stat): Promise<Array<string | undefined>> {
  const limit = pLimit(STAT_CONCURRENCY);
  return Promise.all(files.map((file) => limit(() => readable(file, statOf))));
}

/** Runs `restic backup` over `files`; the log holds what it said, the ending how it stopped. */
async function backupRun(config: ResticConfig, files: readonly MediaFile[], ctx: ExportContext, log: BackupLog): Promise<Ending> {
  try {
    const { code, stderrTail } = await stream(RESTIC, [...(await rcloneOptions(config)), ...backupArgs(ctx.volume.id, tagsOf(config, files, ctx))], {
      env: resticEnv(config),
      stdin: files.map((file) => `${file.path}\0`).join(''),
      signal: ctx.signal,
      stderrTailLines: STDERR_LINES,
      allowNonZero: true,
      // How restic was ended (what was left running) goes to the job's log.
      onNote: (line) => ctx.log('warn', line),
      onStdoutLine: (line) => log.feed(line),
      onStderrLine: (line) => log.feed(line),
    });
    return { code, tail: stderrTail };
  } catch (e) {
    if (e instanceof SysError && e.kind === 'aborted') {
      // A snapshot is the unit: an orderly stop ends it as a cancel does (D154). What restic stored before that is deduplicated by the next run.
      ctx.log('info', 'restic was ended by the stop in the middle of its snapshot; what it had already stored stays in the repository, and the next run of this card sends only what is missing');
      return { failed: 'Cancelled' };
    }
    return { failed: messageOf(e) };
  }
}

/** Why the job has no snapshot: how restic ended, with its last stderr lines. Undefined when it made one (exit 0, or 3 for files it could not read). */
function snapshotProblem(log: BackupLog, ending: Ending, config: ResticConfig): string | undefined {
  if ('failed' in ending) return scrub(ending.failed, config);
  if (log.snapshot !== undefined && (ending.code === 0 || ending.code === 3)) return undefined;
  const said = [...log.general, ...ending.tail].map((line) => scrub(line, config)).filter((line) => line !== '');
  const head = ending.code === 0 ? 'restic made no snapshot' : `restic backup failed (exit ${ending.code}${exitWordsAfter(ending.code)})`;
  return said.length === 0 ? head : `${head}: ${said.join('; ')}`;
}

/** One file's result from what restic said. */
function resultOf(file: MediaFile, log: BackupLog, snapshot: string): FileResult {
  const key = log.keyOf(file.path);
  const error = log.errors.get(key);
  if (error !== undefined) return { file, status: 'failed', error: `${READ_ERROR_PREFIX}${error}` };
  const action = log.actions.get(key);
  if (action === undefined) return { file, status: 'failed', error: 'restic did not report this file' };
  return { file, status: action, location: `${snapshot.slice(0, SHORT_ID)}:${file.path}` };
}

const failure = (file: MediaFile, error: string): FileResult => ({ file, status: 'failed', error });

/** The results of the files restic was given: all failed with the reason when there is no snapshot, else each from what restic said. */
function sentResults(config: ResticConfig, sent: readonly MediaFile[], log: BackupLog, ending: Ending): FileResult[] {
  const problem = snapshotProblem(log, ending, config);
  const snapshot = log.snapshot;
  if (problem !== undefined || snapshot === undefined) return sent.map((file) => failure(file, problem ?? 'restic made no snapshot'));
  return sent.map((file) => resultOf(file, log, snapshot));
}

/** One result per file, in the job's order; each settled file counts in the progress, so a job restic reported no status for still shows its bytes. */
async function backupAll(config: ResticConfig, files: MediaFile[], ctx: ExportContext, open: Open): Promise<FileResult[]> {
  const unreadable = await unreadableFiles(files);
  const sent = files.filter((_file, i) => unreadable[i] === undefined);
  const byFile = new Map<MediaFile, FileResult>();
  files.forEach((file, i) => {
    const error = unreadable[i];
    if (error !== undefined) byFile.set(file, failure(file, error));
  });
  // The repository is opened (or, with init_if_missing, created) here unless this instance's validate did it already (M-8), so a job
  // on a never-validated instance works (gate fix 3).
  const opened = sent.length > 0 ? await open(ctx.signal) : undefined;
  if (opened !== undefined && !opened.ok) {
    for (const file of sent) byFile.set(file, failure(file, opened.message));
  } else if (sent.length > 0) {
    const progress = new Progress(sent, ctx);
    const log = new BackupLog((bytesDone, current) => progress.advance(bytesDone, current));
    const ending = await backupRun(config, sent, ctx, log);
    let settled = 0;
    for (const result of sentResults(config, sent, log, ending)) {
      byFile.set(result.file, result);
      if (result.status !== 'failed') {
        settled += result.file.size;
        progress.advance(settled, result.file.path);
      }
    }
  }
  return files.map((file) => byFile.get(file)!);
}

async function* exportAll(config: ResticConfig, files: MediaFile[], ctx: ExportContext, open: Open): AsyncGenerator<FileResult> {
  if (files.length === 0 || ctx.cancelled()) return;
  let results: FileResult[];
  if (!(await resticInstalled())) results = files.map((file) => ({ file, status: 'failed' as const, error: notInstalledWords('restic') }));
  else results = await backupAll(config, files, ctx, open);
  for (const result of results) {
    if (ctx.cancelled()) return;
    yield result;
  }
}

/**
 * One restic snapshot per job (Task 117): `restic backup --json --verbose=2` over the job's files, tagged, under the card's host name.
 * The files settle when the snapshot is saved, since their location names it: `new` and `modified` files are `done`, `unchanged`
 * ones `skipped`, a file restic could not read `failed`. The repository and password travel in the child's environment.
 */
export const resticExporter: ExporterType<typeof ResticConfigSchema> = {
  pluginKind: 'exporter',
  typeId: 'restic',
  displayName: 'Restic',
  config: ResticConfigSchema,
  // A snapshot holds the file's bytes (D1), though Restic makes no local copy.
  keepsBytes: true,
  takes: ['photo', 'video', 'audio'],
  supportsTest: true,
  validate: problemsOf,
  create: (_instanceId, config): Exporter => {
    // One open per instance per job (M-8): the importer creates this exporter for the job, so the memo ends with the job.
    const open = openOnce(config);
    return {
      // The importer hands `validate` the job's whole context, so a cancel reaches the open; the typed shape only promises `bytesTotal`.
      validate: (ctx?: Pick<ExportContext, 'bytesTotal' | 'signal'>) => validateInstance(config, open, ctx?.signal),
      test: () => testInstance(config),
      export: (files, ctx) => exportAll(config, files, ctx, open),
    };
  },
};
