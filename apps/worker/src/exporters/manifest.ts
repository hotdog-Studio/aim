import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { renameRetry } from '../fsutil.ts';
import path from 'node:path';
import { z } from 'zod';
import { LayoutError, SAMPLE_FILES, malformedTokens, renderTemplate, sanitizeSegment, splitTemplate } from '@aim/core/layout';
import type { TokenContext } from '@aim/core/layout';
import { currentPlatform, defaultImportRoot } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { ExportContext, Exporter, ExporterType, FileResult, MediaFile, SourceConfigProblem, TestResult } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { underAllowedFolders, underAllowedRoots } from '../fsdirs.ts';
import { partPathFor } from '../hash.ts';
import { dedupeRoots } from '../root-compare.ts';
import { manifestToCsv, parseManifestCsv } from './manifest-csv.ts';
import { buildManifest, idempotencyKey, nameOf } from './manifest-data.ts';
import type { JobManifest, ManifestFile } from './manifest-data.ts';

/** `{job}` is the job's id; the date is the first file's capture date (its modification time when it has none). */
const DEFAULT_NAME = '{YYYY}-{MM}-{DD} {card} job-{job}';
const OUTSIDE_ROOTS = 'Must be under AIM_ALLOWED_ROOTS';

/** What is wrong with a name template that could not be rendered with any file: a malformed or unknown token. */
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

export const ManifestConfigSchema = z.object({
  root: z
    .string()
    .trim()
    .min(1)
    .default(() => defaultImportRoot(process.env))
    .meta({ widget: 'dir', title: 'Folder', description: 'Where the manifests are written; it must exist, under AIM_ALLOWED_ROOTS' }),
  format: z.enum(['json', 'csv', 'both']).default('json').meta({ title: 'Format', description: 'JSON, CSV, or both files side by side' }),
  name_template: z
    .string()
    .trim()
    .min(1)
    .superRefine((template, ctx) => {
      const problem = templateProblem(template);
      if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
    })
    .default(DEFAULT_NAME)
    .meta({
      title: 'File name',
      description: 'The file name without its extension (.json or .csv is added); {job}, {card}, {import_date} and the date tokens of the first file work here, and a / makes a subfolder',
    }),
});
export type ManifestConfig = z.infer<typeof ManifestConfigSchema>;

/** The roots of the enabled Manifest instances, each once: its `.part` files are swept at the next start after a crash (C3-04). */
export function manifestRoots(instances: ReadonlyArray<{ type: string; enabled: boolean; config: unknown }>, platform: Platform = currentPlatform()): string[] {
  const roots = instances
    .filter((i) => i.enabled && i.type === 'manifest')
    .flatMap((i) => {
      const parsed = ManifestConfigSchema.safeParse(i.config);
      return parsed.success ? [parsed.data.root] : [];
    });
  return dedupeRoots(roots, platform);
}

/** The manifest on disk as far as this exporter relies on it: its job and its entries, read by the second export. */
const StoredFileSchema = z.looseObject({
  relpath: z.string().min(1),
  size: z.number(),
  mtime: z.string(),
  kind: z.enum(['photo', 'video', 'audio']),
  hashes: z.looseObject({}),
  locations: z.array(z.looseObject({})),
});
const StoredManifestSchema = z.looseObject({
  schema_version: z.literal(1),
  job: z.looseObject({ id: z.number().int() }),
  files: z.array(StoredFileSchema),
});

/** What an earlier export of this job left at the manifest's path. */
interface Stored {
  files: ManifestFile[];
  /** The job block of a JSON manifest; a CSV one has none. */
  job?: JobManifest['job'];
}

/** The roots policy of `root`, which needs no folder on disk: an absolute path under `AIM_ALLOWED_ROOTS` (any absolute path when any folder is allowed). */
function rootPolicyProblem(root: string): string | undefined {
  if (!path.isAbsolute(root)) return 'Must be an absolute path';
  return underAllowedFolders(root, process.env) ? undefined : OUTSIDE_ROOTS;
}

/** Why `root` cannot take a manifest now, or undefined: the policy, then a folder that exists. It is never created. */
async function rootProblem(root: string): Promise<string | undefined> {
  const policy = rootPolicyProblem(root);
  if (policy !== undefined) return policy;
  try {
    const info = await fs.stat(root);
    return info.isDirectory() ? undefined : `Root is not a directory: ${root}`;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? `Root does not exist: ${root}` : `Cannot use root ${root}: ${messageOf(e)}`;
  }
}

/**
 * The name's folders and file, each rendered on its own and made safe as one path segment (no separator, no `..`), from the first
 * file's tokens. The date tokens use its modification time when it has no capture date, so a name never fails on a missing one.
 */
function nameSegments(template: string, first: MediaFile, ctx: ExportContext): string[] {
  const tokens: TokenContext = ctx.tokenContext(first);
  const dated: TokenContext = { ...tokens, taken: tokens.taken ?? tokens.mtime };
  return splitTemplate(template).map((piece) => sanitizeSegment(renderTemplate(piece, dated)));
}

/** The files to write and the path every result points at (the JSON when both are written). */
interface Targets {
  json?: string;
  csv?: string;
  location: string;
}

function targetsOf(config: ManifestConfig, segments: string[]): Targets {
  const base = path.join(config.root, ...segments);
  const json = config.format === 'csv' ? undefined : `${base}.json`;
  const csv = config.format === 'json' ? undefined : `${base}.csv`;
  return { json, csv, location: (json ?? csv)! };
}

const pathsOf = (targets: Targets): string[] => [targets.json, targets.csv].filter((p) => p !== undefined);

/** A `.part` beside `file` (named as copies are, so a crash's leftover is swept at the next start), renamed over it. */
async function replaceFile(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const part = partPathFor(file);
  try {
    await fs.writeFile(part, text, { flag: 'wx' });
    await renameRetry(part, file);
  } catch (e) {
    await fs.rm(part, { force: true });
    throw e;
  }
}

/** The manifest at `file`, when it is one of this job's; a file that is missing, unreadable or no manifest is none. */
async function readStored(file: string, jobId: number): Promise<Stored | undefined> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  if (file.endsWith('.csv')) {
    const parsed = parseManifestCsv(text);
    return parsed?.jobId === jobId ? { files: parsed.files } : undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const stored = StoredManifestSchema.safeParse(value);
  if (!stored.success || stored.data.job.id !== jobId) return undefined;
  return { files: stored.data.files as unknown as ManifestFile[], job: stored.data.job as unknown as JobManifest['job'] };
}

/** What a second export finds: the JSON manifest of this job when there is one, else the CSV. */
async function findStored(targets: Targets, jobId: number): Promise<Stored | undefined> {
  for (const file of pathsOf(targets)) {
    const stored = await readStored(file, jobId);
    if (stored !== undefined) return stored;
  }
  return undefined;
}

const exists = (file: string): Promise<boolean> => fs.stat(file).then(() => true, () => false);

async function write(targets: Targets, manifest: JobManifest, only?: readonly string[]): Promise<void> {
  if (targets.json !== undefined && (only === undefined || only.includes(targets.json))) {
    await replaceFile(targets.json, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  if (targets.csv !== undefined && (only === undefined || only.includes(targets.csv))) {
    await replaceFile(targets.csv, manifestToCsv(manifest));
  }
}

/** Which of `files` an earlier export of the job already listed (by relpath and variant), and what to write. */
interface Plan {
  listed: ReadonlySet<string>;
  /** The document to write; undefined when nothing needs writing. */
  manifest?: JobManifest;
  /** Only these files are written, when the manifest was found whole and only a format of "both" is missing. */
  only?: readonly string[];
}

/** A location as it is compared: the fields a reader sees, whichever format the stored entry was read from. */
const locationKey = (l: ManifestFile['locations'][number]): string => JSON.stringify([l.exporter_id, l.status, l.location ?? null, l.verified ?? null]);
const sameLocations = (a: ManifestFile['locations'], b: ManifestFile['locations']): boolean => a.length === b.length && a.every((l, i) => locationKey(l) === locationKey(b[i]!));

/**
 * A listed entry with the destinations this call knows for the file (deferred 33): the entry's own identity, hashes and times stay as
 * the first write made them, its `locations` become what the instances before this one report now, which may be more than the first
 * write knew. A call that knows of none (this instance ran first, or the file is no longer carried) leaves the entry alone.
 */
function refreshed(entry: ManifestFile, now: ManifestFile | undefined): ManifestFile {
  if (now === undefined || now.locations.length === 0 || sameLocations(entry.locations, now.locations)) return entry;
  return { ...entry, locations: now.locations };
}

/**
 * What to write for `files`: the manifest of the job as it stands, with an entry for each file it does not list yet, and the
 * entries it already has kept as they were, except that their `locations` are refreshed from this call (`refreshed`). A manifest of
 * the job that lists every file with the locations this call knows is left alone, except that a missing second file of "both" is
 * written from it (a crash between the two renames).
 */
async function planFor(files: MediaFile[], targets: Targets, ctx: ExportContext): Promise<Plan> {
  const built = buildManifest(files, ctx);
  const stored = await findStored(targets, ctx.jobId);
  if (stored === undefined) return { listed: new Set(), manifest: built };
  const listed = new Set(stored.files.map((file) => nameOf(file)));
  const now = new Map(built.files.map((f) => [nameOf(f), f]));
  const kept = stored.files.map((f) => refreshed(f, now.get(nameOf(f))));
  const fresh = built.files.filter((f) => !listed.has(nameOf(f)));
  const all = [...kept, ...fresh];
  const manifest: JobManifest = {
    ...built,
    job: { ...(stored.job ?? built.job), idempotency_key: idempotencyKey(ctx.jobId, all) },
    files: all,
  };
  if (fresh.length > 0 || kept.some((f, i) => f !== stored.files[i])) return { listed, manifest };
  // The stats are independent of one another, and Promise.all keeps the paths in order.
  const paths = pathsOf(targets);
  const present = await Promise.all(paths.map((file) => exists(file)));
  const missing = paths.filter((_file, i) => !present[i]);
  return missing.length > 0 ? { listed, manifest, only: missing } : { listed };
}

const failed = (files: MediaFile[], error: string): FileResult[] => files.map((file) => ({ file, status: 'failed', error }));

/** Writes the manifest, or says why not; the results are for the files in the order given. */
async function place(config: ManifestConfig, files: MediaFile[], ctx: ExportContext): Promise<FileResult[] | 'cancelled'> {
  const problem = await rootProblem(config.root);
  if (problem !== undefined) return failed(files, problem);
  try {
    const targets = targetsOf(config, nameSegments(config.name_template, files[0]!, ctx));
    const outside = pathsOf(targets).find((file) => !underAllowedRoots(file, [config.root]));
    if (outside !== undefined) return failed(files, `${outside} is outside ${config.root}`);
    const plan = await planFor(files, targets, ctx);
    if (ctx.cancelled()) return 'cancelled';
    if (plan.manifest !== undefined) await write(targets, plan.manifest, plan.only);
    return files.map((file): FileResult => ({ file, status: plan.listed.has(nameOf(file)) ? 'skipped' : 'done', location: targets.location }));
  } catch (e) {
    return failed(files, messageOf(e));
  }
}

async function* exportAll(config: ManifestConfig, files: MediaFile[], ctx: ExportContext): AsyncGenerator<FileResult> {
  if (files.length === 0 || ctx.cancelled()) return;
  const results = await place(config, files, ctx);
  if (results === 'cancelled') return;
  for (const result of results) {
    if (ctx.cancelled()) return;
    if (result.status !== 'failed') ctx.progress(result.file.size, result.file.relpath);
    yield result;
  }
}

/** The Test button: the root passes the same checks as a job, and a probe file is written and removed in it. */
async function testRoot(config: ManifestConfig): Promise<TestResult> {
  const problem = await rootProblem(config.root);
  if (problem !== undefined) return { ok: false, message: problem };
  const probe = path.join(config.root, `.aim-test-${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.writeFile(probe, 'aim', { flag: 'wx' });
    await fs.rm(probe);
    return { ok: true, message: `${config.root} exists and is writable` };
  } catch (e) {
    await fs.rm(probe, { force: true }).catch(() => undefined);
    return { ok: false, message: `Cannot write to ${config.root}: ${messageOf(e)}` };
  }
}

/** Save-time check (R588): the root is an absolute path under the allowed roots; it need not exist yet. */
function problemsOf(config: ManifestConfig): SourceConfigProblem[] {
  const problem = rootPolicyProblem(config.root);
  return problem === undefined ? [] : [{ path: 'root', message: problem }];
}

/**
 * Writes the job manifest of Task 113 to a folder as JSON, CSV or both (Task 114): one entry per file and per derived variant,
 * each with what the instances before this one reported. It belongs last in the order. A second export of a job whose manifest is
 * already at the path skips the files it lists; a file it does not list is added to it.
 */
export const manifestExporter: ExporterType<typeof ManifestConfigSchema> = {
  pluginKind: 'exporter',
  typeId: 'manifest',
  displayName: 'Manifest',
  hint: "Put this instance last in the order so it can list every earlier destination's results",
  config: ManifestConfigSchema,
  takes: ['photo', 'video', 'audio'],
  // The manifest lists each file's `hashes.sha1` when it has one (R657).
  wantsSha1: true,
  supportsTest: true,
  validate: problemsOf,
  create: (_instanceId, config): Exporter => ({
    validate: async () => {
      const problem = await rootProblem(config.root);
      return problem === undefined ? [] : [problem];
    },
    test: () => testRoot(config),
    export: (files, ctx) => exportAll(config, files, ctx),
  }),
};
