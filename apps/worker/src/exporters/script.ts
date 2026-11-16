import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ExportContext, Exporter, ExporterType, FileResult, MediaFile, SourceConfigProblem, TestResult } from '@aim/core/plugins';
import { publicBase } from '@aim/core/notifications';
import { configDirOf, currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { messageOf } from '../errors.ts';
import { underAllowedRoots } from '../fsdirs.ts';
import { pathFor } from '../root-compare.ts';
import { stream, SysError } from '../sys.ts';
import { buildManifest, nameOf } from './manifest-data.ts';
import type { JobManifest } from './manifest-data.ts';

/** How many of the script's last stderr lines a failure carries. */
const STDERR_LINES = 10;

/** Run under the worker's own Node (R604); any other file is run directly and must be executable. */
const NODE_SCRIPT = /\.(?:mjs|cjs|js)$/i;

let platformOverride: Platform | null = null;

/** Test seam: the platform the hook rules (the extension rule, the execute bit) apply for, so both are tested on both machines; null restores the host's. */
export function setScriptPlatform(platform: Platform | null): void {
  platformOverride = platform;
}

const hostPlatform = (): Platform => platformOverride ?? currentPlatform();

/** The folder scripts live in: `scripts/` beside `aim.db` on the config volume, read when a job runs, so a script can be dropped in while AIM is up. */
export function scriptsDir(env: NodeJS.ProcessEnv = process.env, platform: Platform = currentPlatform()): string {
  return pathFor(platform).join(configDirOf(env, platform), 'scripts');
}

/** The scripts folder as the Script field names it: the real path for this platform and environment, or its place when a system has no default config folder (macOS). */
export function scriptsFolderText(env: NodeJS.ProcessEnv, platform: Platform): string {
  try {
    return scriptsDir(env, platform);
  } catch {
    return "the scripts folder in AIM's config folder";
  }
}

export const ScriptConfigSchema = z.object({
  script: z
    .string()
    .trim()
    .min(1)
    .meta({ title: 'Script', description: `A file in ${scriptsFolderText(process.env, currentPlatform())}, by its name or its path below that folder` }),
  timeout_s: z.number().min(10).max(3600).default(600).meta({ title: 'Timeout (s)' }),
});
export type ScriptConfig = z.infer<typeof ScriptConfigSchema>;

/** What a script on Windows may end in: the three Node extensions (run under AIM's Node) and `.exe`. A `.cmd` or `.bat` is never run (design 5.4). */
const WINDOWS_HOOK = /\.(?:mjs|cjs|js|exe)$/i;

/** Why a script of this name cannot run on `platform`, or undefined: on Windows only the extensions of `WINDOWS_HOOK`; elsewhere the execute bit decides, later. */
export function hookProblem(script: string, platform: Platform): string | undefined {
  if (platform !== 'win32' || WINDOWS_HOOK.test(script)) return undefined;
  return `On Windows a script must be a .mjs, .cjs, .js or .exe file; ${script} is not one`;
}

/** An absolute path in any notation: rooted, a drive letter or a UNC share. */
const isAbsolute = (script: string): boolean => path.isAbsolute(script) || /^[\\/]|^[A-Za-z]:/.test(script);

/**
 * Why `script` is not a path under the scripts folder, or undefined when it is one (R588). Syntax first (no absolute path, no `..`),
 * then the real path: a symlink in the folder that leads out of it is outside. The file need not exist yet.
 */
export function outsideProblem(script: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = scriptsDir(env);
  const rule = `The script must be a file in ${dir}`;
  if (isAbsolute(script)) return `${rule}, named by its path below that folder, not an absolute path`;
  if (script.split(/[\\/]/).includes('..')) return `${rule}: a path with ".." is not allowed`;
  return underAllowedRoots(path.join(dir, script), [dir]) ? undefined : `${rule}, and ${script} resolves outside it`;
}

type Resolved = { file: string } | { problem: string };

/** The script's file, checked to be where the config says, a regular file, and (when it runs directly) executable. */
async function resolveScript(script: string, env: NodeJS.ProcessEnv = process.env): Promise<Resolved> {
  const outside = outsideProblem(script, env) ?? hookProblem(script, hostPlatform());
  if (outside !== undefined) return { problem: outside };
  const file = path.join(scriptsDir(env), script);
  const info = await stat(file).catch(() => undefined);
  if (info === undefined) return { problem: `No script ${script} in ${scriptsDir(env)}` };
  if (!info.isFile()) return { problem: `${script} is not a file` };
  if (hostPlatform() !== 'win32' && !NODE_SCRIPT.test(script) && (info.mode & 0o111) === 0) {
    return { problem: `${script} is not executable (chmod +x it)` };
  }
  return { file };
}

/**
 * The worker's variables a hook keeps (R609), by upper-cased name: where to find programs and temp space, the time zone and the
 * locale, who runs it, the proxy and CA settings a hook's own HTTPS calls need, and AIM's public URL. Never the whole environment:
 * `NODE_OPTIONS`, `AIM_PASSWORD` and `AIM_USERNAME` stay out.
 */
const KEPT_ENV = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TZ',
  'LANG',
  'USER',
  'LOGNAME',
  'SHELL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'NODE_USE_ENV_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'AIM_PUBLIC_URL',
]);

/**
 * What a hook on Windows also keeps: the system's root (a program that loads a system DLL needs it), where a program keeps its settings
 * (`APPDATA`, `LOCALAPPDATA`) and what finds a program by its name (`COMSPEC`, `PATHEXT`). The POSIX "who runs it" names above have
 * no Windows twin of their own: Node copies `USERPROFILE`, `USERNAME` and the like from the worker's environment into any process it starts.
 */
const WINDOWS_KEPT_ENV = ['SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT'] as const;

const keptEnv = (platform: Platform): ReadonlySet<string> => (platform === 'win32' ? new Set([...KEPT_ENV, ...WINDOWS_KEPT_ENV]) : KEPT_ENV);

/**
 * The environment of a hook (R609): the worker's own `env` reduced to `KEPT_ENV` (and on Windows `WINDOWS_KEPT_ENV`) and every `LC_*`, then `AIM_CONFIG_DIR`, the
 * job's idempotency key (R606) and `AIM_JOB_ID`. `stream` overlays what it is given on `process.env`, so every other inherited
 * variable is unset (`undefined`, as `cliEnv` does): a hook never sees `AIM_PASSWORD`, `AIM_USERNAME` or anything else the
 * worker was started with.
 */
export function scriptEnv(env: NodeJS.ProcessEnv, idempotencyKey: string, jobId: number, platform: Platform = currentPlatform()): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  const kept = keptEnv(platform);
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    // AIM_PUBLIC_URL reaches a hook as the parsed base (origin + path prefix), and not at all when it is not a full
    // http(s) address without userinfo, as if unset (R792).
    if (name === 'AIM_PUBLIC_URL') {
      const base = publicBase(env[key]);
      if (base !== env[key]) out[key] = base; // an already-clean value stays inherited
    } else if (!kept.has(name) && !name.startsWith('LC_')) out[key] = undefined;
  }
  return { ...out, AIM_CONFIG_DIR: configDirOf(env, platform), AIM_IDEMPOTENCY_KEY: idempotencyKey, AIM_JOB_ID: String(jobId) };
}

/** The command and arguments that run `file`: a `.mjs`, `.cjs` or `.js` under this Node, anything else directly (never a shell). */
const commandFor = (file: string): [string, string[]] => (NODE_SCRIPT.test(file) ? [process.execPath, [file]] : [file, []]);

/** One per-file line a script prints on stdout: `{ relpath, status, location?, error?, variant? }`. */
interface ScriptLine {
  relpath: string;
  variant?: string;
  status: FileResult['status'];
  location?: string;
  error?: string;
}

const STATUSES: ReadonlySet<string> = new Set(['done', 'skipped', 'failed']);

const optionalString = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** A stdout line as a per-file line; anything else a script prints (progress, chatter, a JSON line that is no verdict) is not one. */
function parseLine(text: string): ScriptLine | undefined {
  if (!text.trimStart().startsWith('{')) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const o = value as Record<string, unknown>;
  const relpath = optionalString(o.relpath);
  if (relpath === undefined || typeof o.status !== 'string' || !STATUSES.has(o.status)) return undefined;
  return {
    relpath,
    variant: optionalString(o.variant),
    status: o.status as ScriptLine['status'],
    location: optionalString(o.location),
    error: optionalString(o.error),
  };
}

/** What the script said about each file: by `relpath/variant` when the line names a variant, by `relpath` for every entry of that name otherwise. */
class Verdicts {
  private readonly byName = new Map<string, ScriptLine>();

  add(line: ScriptLine): void {
    this.byName.set(nameOf(line), line);
  }

  of(file: MediaFile): ScriptLine | undefined {
    return (file.variant === undefined ? undefined : this.byName.get(nameOf(file))) ?? this.byName.get(file.relpath);
  }
}

/** How the script ended, for the files it named no verdict for: `done` on exit 0, else the reason. */
type Ending = { ok: true } | { ok: false; error: string };

function endingOf(e: unknown, timeoutS: number): Ending {
  if (!(e instanceof SysError)) return { ok: false, error: `could not run the script: ${messageOf(e)}` };
  if (e.kind === 'timeout') {
    const tail = e.stderr.trim();
    const reason = `script timed out after ${timeoutS} s`;
    return { ok: false, error: tail === '' ? reason : `${reason}: ${tail}` };
  }
  if (e.kind === 'aborted') return { ok: false, error: 'script aborted' };
  return { ok: false, error: `could not run the script: ${e.message}` };
}

async function runScript(config: ScriptConfig, file: string, manifest: JobManifest, ctx: ExportContext, verdicts: Verdicts): Promise<Ending> {
  const [cmd, args] = commandFor(file);
  try {
    const { code, stderrTail } = await stream(cmd, args, {
      cwd: scriptsDir(),
      env: scriptEnv(process.env, manifest.job.idempotency_key, ctx.jobId, hostPlatform()),
      stdin: JSON.stringify(manifest),
      timeoutMs: config.timeout_s * 1000,
      signal: ctx.signal,
      stderrTailLines: STDERR_LINES,
      allowNonZero: true,
      // How the hook was ended (a process list that could not be read: its children may still run) goes to the job's log.
      onNote: (line) => ctx.log('warn', line),
      onStdoutLine: (text) => {
        const line = parseLine(text);
        if (line !== undefined) verdicts.add(line);
      },
    });
    if (code === 0) return { ok: true };
    return { ok: false, error: stderrTail.length === 0 ? `exit ${code}` : `exit ${code}: ${stderrTail.join('\n')}` };
  } catch (e) {
    return endingOf(e, config.timeout_s);
  }
}

function resultOf(file: MediaFile, line: ScriptLine | undefined, ending: Ending, fallback: string): FileResult {
  if (line === undefined) {
    return ending.ok ? { file, status: 'done', location: fallback } : { file, status: 'failed', error: ending.error };
  }
  if (line.status === 'failed') return { file, status: 'failed', error: line.error ?? 'the script reported a failure' };
  return { file, status: line.status, location: line.location ?? fallback };
}

async function* exportAll(config: ScriptConfig, files: MediaFile[], ctx: ExportContext): AsyncGenerator<FileResult> {
  if (files.length === 0 || ctx.cancelled()) return;
  const resolved = await resolveScript(config.script);
  const verdicts = new Verdicts();
  const manifest = buildManifest(files, ctx);
  const ending: Ending = 'problem' in resolved ? { ok: false, error: resolved.problem } : await runScript(config, resolved.file, manifest, ctx, verdicts);
  const fallback = `script:${config.script}`;
  for (const file of files) {
    if (ctx.cancelled()) return;
    const result = resultOf(file, verdicts.of(file), ending, fallback);
    if (result.status !== 'failed') ctx.progress(file.size, file.relpath);
    yield result;
  }
}

async function testScript(config: ScriptConfig): Promise<TestResult> {
  const resolved = await resolveScript(config.script);
  if ('problem' in resolved) return { ok: false, message: resolved.problem };
  const how = NODE_SCRIPT.test(config.script) ? "runs under AIM's Node" : 'runs directly';
  return { ok: true, message: `Found ${config.script}, which ${how}. Nothing was run.` };
}

/** Save-time check (R588): the script is named inside the scripts folder. */
function problemsOf(config: ScriptConfig): SourceConfigProblem[] {
  const problem = outsideProblem(config.script) ?? hookProblem(config.script, hostPlatform());
  return problem === undefined ? [] : [{ path: 'script', message: problem }];
}

/**
 * Runs an executable from the scripts folder (`scriptsDir`: `/config/scripts` in the container) once per job (Task 113): the job manifest on its stdin, the job's idempotency key in
 * `AIM_IDEMPOTENCY_KEY`. Exit 0 marks every file done; a script may instead print one JSON line per file to say `skipped` or
 * `failed` or give a location. A non-zero exit, or a timeout, fails the files it named no verdict for, with the last stderr lines.
 */
export const scriptExporter: ExporterType<typeof ScriptConfigSchema> = {
  pluginKind: 'exporter',
  typeId: 'script',
  displayName: 'Script',
  config: ScriptConfigSchema,
  takes: ['photo', 'video', 'audio'],
  // The manifest on the script's stdin lists each file's `hashes.sha1` when it has one (R657).
  wantsSha1: true,
  supportsTest: true,
  validate: problemsOf,
  create: (_instanceId, config): Exporter => ({
    validate: async () => {
      const resolved = await resolveScript(config.script);
      return 'problem' in resolved ? [resolved.problem] : [];
    },
    test: () => testScript(config),
    export: (files, ctx) => exportAll(config, files, ctx),
  }),
};
