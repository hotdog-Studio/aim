import { stat } from 'node:fs/promises';
import path from 'node:path';
import { extOf, mediaKindOf } from '@aim/core/media';
import { isSidecarOutput, resolveGroup } from '@aim/core/plugins';
import type { ExportContext, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import type { TransformInstance } from '@aim/core/settings';
import { invalidSettings, messageOf } from '../errors.ts';
import type { PluginRegistry } from '../plugins/registry.ts';
import { addParentLinks, originalsByStem, sameShotOf } from './same-shot.ts';
import type { OriginalsByStem, ParentLinks } from './same-shot.ts';
import { formGroups } from './groups.ts';

/** A file one instance could not transform: it flows on to the exporters as it was. */
export interface TransformFailure {
  relpath: string;
  /** The file's variant when an earlier instance derived it; none for an original. */
  variant?: string;
  /** The instance id. */
  instance: string;
  error: string;
}

/** An instance that could not run at all (R126): no plugin provides its type, its settings are invalid or `create()` threw. */
export interface BrokenTransform {
  instance: string;
  error: string;
}

/** A group member whose original a grouped transform replaced (`keep_original` off): it settles `skipped` / `merged`, naming `into`. */
export interface MergedMember {
  member: MediaFile;
  /** The row of the group's first file, which the merged file sits on. */
  row: number;
  /** The merged file as the Jobs page names it: its relpath and, in brackets, its variant. */
  into: string;
}

export interface TransformOutcome {
  files: MediaFile[];
  failures: TransformFailure[];
  broken: BrokenTransform[];
  /** Set only when a group's merge dropped members (R538); the importer settles those rows before export. */
  merged?: MergedMember[];
}

/** The extension of the bytes: a derived file's own path (a relpath its plugin set may say otherwise), else the relpath. */
const extOfFile = (file: MediaFile): string => extOf(file.derivedFrom === undefined ? file.relpath : path.basename(file.path));

const bareExt = (ext: string): string => ext.trim().replace(/^\./, '').toLowerCase();

/** Whether `instance` takes `file`: one of its kinds and, when it lists extensions, one of those. */
export function appliesTo(instance: TransformInstance, file: MediaFile): boolean {
  const { kinds, extensions } = instance.apply_to;
  if (!kinds.includes(file.kind)) return false;
  if (extensions === undefined || extensions.length === 0) return true;
  const ext = extOfFile(file);
  return extensions.some((e) => bareExt(e) === ext);
}

/**
 * Runs the enabled `instances` in order over `files`, each on the files it applies to, a later
 * one taking what an earlier one derived. Each file goes to its own `transform([file], ctx)` call
 * (R125), so a throw is that file's failure and its original flows on; a type that takes groups
 * (R538) gets one call per group of the files its instance applies to, and a throw fails the
 * whole group. With nothing to do, `files` itself comes back and the work dir is never touched.
 *
 * `originalOnly` holds the `fileRowId`s of the files a retry exports as the originals they are (O10: a merged group's first file and
 * its members): a type that takes groups forms none over them and so neither merges them again nor calls the plugin for them, as for a
 * file the instance does not apply to; a type that takes single files still applies to them.
 */
export async function runTransforms(
  instances: TransformInstance[],
  registry: PluginRegistry,
  files: MediaFile[],
  ctx: ExportContext,
  originalOnly: ReadonlySet<number> = new Set(),
): Promise<TransformOutcome> {
  const outcome: TransformOutcome = { files, failures: [], broken: [] };
  const originals = originalsByStem(files);
  // Indexed across the whole run, so a derived file a later instance drops (`keep_original` off) still joins the chain to its root (R731).
  const parents = addParentLinks(new Map(), files);
  for (const instance of instances) {
    if (ctx.cancelled()) break;
    if (!instance.enabled) continue;
    outcome.files = await runInstance(instance, registry, outcome, ctx, { originalOnly, originals, parents }); // NOSONAR: instances run in order, each over what the earlier ones derived
    addParentLinks(parents, outcome.files);
  }
  return outcome;
}

/** What one instance's pass over the files shares between its units (a file, or a group). */
interface InstanceRun {
  instance: TransformInstance;
  transformer: Transformer;
  outcome: TransformOutcome;
  ctx: ExportContext;
  /** What each unit's first file derived. */
  derived: Map<MediaFile, MediaFile[]>;
  /** The group members a merge replaced: they leave the files when `keep_original` is off. */
  dropped: Set<MediaFile>;
  /** The members a group call yielded back (R570): the group's consumed set. A member it did not yield is left as it is. */
  consumed: Set<MediaFile>;
  /** The job's originals by stem, indexed once per run: the other files of a single file's shot (`ExportContext.sameShot`, R686). */
  originals: OriginalsByStem;
  /** Where each file an earlier instance derived came from, by its relpath: how a derived file's root original is found (R731). */
  parents: ParentLinks;
  /** The variant of a derived file that named none. */
  fallback: string;
  warned: boolean;
  grouped: boolean;
}

/** The files after one instance: each source it derived files from is followed by them, or replaced (`keep_original` off). */
async function runInstance(
  instance: TransformInstance,
  registry: PluginRegistry,
  outcome: TransformOutcome,
  ctx: ExportContext,
  { originalOnly, originals, parents }: { originalOnly: ReadonlySet<number>; originals: OriginalsByStem; parents: ParentLinks },
): Promise<MediaFile[]> {
  const { files } = outcome;
  const input = files.filter((f) => appliesTo(instance, f));
  if (input.length === 0) return files;
  const transformer = transformerFor(instance, registry);
  if (typeof transformer === 'string') {
    outcome.broken.push({ instance: instance.id, error: transformer });
    for (const file of input) failFile(outcome, instance, file, transformer);
    return files;
  }
  const groups = registry.transformers.get(instance.type)?.groups;
  const run: InstanceRun = {
    instance,
    transformer,
    outcome,
    ctx,
    derived: new Map(),
    dropped: new Set(),
    consumed: new Set(),
    originals,
    parents,
    fallback: variantOfId(instance.id),
    warned: false,
    grouped: groups !== undefined,
  };
  for (const unit of unitsOf(input, groups, instance, originalOnly)) {
    if (ctx.cancelled()) break;
    if (!(await runUnit(run, unit))) break;
  }
  return files.flatMap((f) => {
    if (run.dropped.has(f)) return [];
    const made = run.derived.get(f) ?? [];
    if (made.length === 0) return [f];
    // A group's member the transform did not yield was not used: it stays whatever `keep_original` says (R570).
    return instance.keep_original || (run.grouped && !run.consumed.has(f)) ? [f, ...made] : made;
  });
}

/**
 * What the transform is called with, one call each: a file, or for a grouped type a group (R538). A group is formed from
 * originals alone: a file an earlier instance derived is never a member, nor is one a retry exports as it is (`originalOnly`, O10).
 */
function unitsOf(
  input: MediaFile[],
  groups: TransformerType['groups'],
  instance: TransformInstance,
  originalOnly: ReadonlySet<number>,
): MediaFile[][] {
  if (groups === undefined) return input.map((f) => [f]);
  return formGroups(
    input.filter((f) => f.derivedFrom === undefined && !originalOnly.has(f.fileRowId)),
    resolveGroup(groups, instance.group),
  );
}

/**
 * The files `instance` will hand to its transform when it runs first over `files`: those it applies to and, for a type that takes
 * groups, only those a group forms over (the very planner the stage runs: not the `originalOnly` files, not a lone shot, not a
 * group below `min_files`). The progress total counts these bytes (132b M-5). A later instance that groups what an earlier one
 * dropped (`keep_original` off) cannot be known before the earlier one has run, so it is counted over the same originals.
 */
export function filesTransformed(
  instance: TransformInstance,
  registry: PluginRegistry,
  files: readonly MediaFile[],
  originalOnly: ReadonlySet<number>,
): MediaFile[] {
  const input = files.filter((f) => appliesTo(instance, f));
  const groups = registry.transformers.get(instance.type)?.groups;
  return groups === undefined ? input : unitsOf(input, groups, instance, originalOnly).flat();
}

function failFile(outcome: TransformOutcome, instance: TransformInstance, file: MediaFile, error: string): void {
  outcome.failures.push({ relpath: file.relpath, variant: file.variant, instance: instance.id, error });
}

/** The job-log line that lists a group (its first and last file in capture order). */
const groupLine = (instance: TransformInstance, unit: readonly MediaFile[]): string =>
  `Transform "${instance.name}" (${instance.id}): group of ${unit.length}, ${unit[0]!.relpath} to ${unit.at(-1)!.relpath}`;

/**
 * One unit: a file for a single-file type, a group for a grouped one. What it derived goes on the unit's first file (the merged
 * file sits on the first file's row); a throw fails every file of the unit and their originals flow on. False when the job was cancelled.
 */
async function runUnit(run: InstanceRun, unit: MediaFile[]): Promise<boolean> {
  const { ctx, instance } = run;
  const first = unit[0]!;
  ctx.progress(0, first.relpath);
  if (run.grouped) ctx.log('info', groupLine(instance, unit));
  try {
    const { derived: made, yielded } = await transformFiles(run.transformer, unit, run.grouped ? ctx : { ...ctx, sameShot: sameShotOf(first, run.originals, run.parents) });
    for (const member of yielded) run.consumed.add(member);
    if (nameUnnamed(made, run.fallback) && !run.warned) {
      run.warned = true;
      ctx.log('warn', `Transform "${instance.name}" (${instance.id}) gave a derived file no variant; using "${run.fallback}"`);
    }
    run.derived.set(first, made);
    if (run.grouped && !instance.keep_original && made.length > 0) dropMembers(run, unit, made[0]!);
  } catch (e) {
    // Under a cancel, a throw (an aborted ffmpeg, a pulled card) is the cancel itself, not the file's failure.
    if (ctx.cancelled()) return false;
    for (const file of unit) failFile(run.outcome, instance, file, messageOf(e));
  }
  return true;
}

/**
 * The members after the first that the transform yielded back (its consumed set, R570) are replaced by the merged file `into`:
 * they leave the files and are recorded for the importer. A member it did not yield (a RAW it had no use for) is not touched.
 */
function dropMembers(run: InstanceRun, unit: readonly MediaFile[], into: MediaFile): void {
  const name = into.variant === undefined ? into.relpath : `${into.relpath} (${into.variant})`;
  const merged = (run.outcome.merged ??= []);
  for (const member of unit.slice(1).filter((m) => run.consumed.has(m))) {
    run.dropped.add(member);
    merged.push({ member, row: unit[0]!.fileRowId, into: name });
  }
}

/**
 * R138: a derived file without a variant takes `variant`, its instance's id as a token, so its
 * location is still stored as `<variant>:…` and `{variant}` renders in layouts. True when one had none.
 */
function nameUnnamed(derived: MediaFile[], variant: string): boolean {
  let named = false;
  for (const file of derived) {
    if (file.variant) continue;
    file.variant = variant;
    named = true;
  }
  return named;
}

/** R144: what a variant is, lower-cased; the web reads exactly this token set as a stored location's `<variant>:` prefix. */
const VARIANT_TOKEN = /^[a-z0-9_-]+$/;

/** R138, R144: an instance's id as a variant: lower-cased, each run of characters outside the token set a `-`. */
const variantOfId = (id: string): string => id.toLowerCase().replaceAll(/[^a-z0-9_-]+/g, '-');

/**
 * R144: a derived file's variant, lower-cased. It prefixes the stored location and names the
 * `{variant}` folder, so one that is no plain token fails its source file. None stays none (R138).
 */
function variantOf(out: Partial<MediaFile>): string | undefined {
  if (!out.variant) return undefined;
  const variant = String(out.variant).toLowerCase();
  if (!VARIANT_TOKEN.test(variant)) throw new Error(`invalid variant "${out.variant}"`);
  return variant;
}

/** The instance's transformer, or what keeps it from running. */
function transformerFor(instance: TransformInstance, registry: PluginRegistry): Transformer | string {
  const type = registry.transformers.get(instance.type);
  if (type === undefined) return `Unknown transformer type "${instance.type}"`;
  const parsed = type.config.safeParse(instance.config);
  if (!parsed.success) return invalidSettings(parsed.error.issues);
  try {
    const group = type.groups === undefined ? undefined : resolveGroup(type.groups, instance.group);
    return type.create(instance.id, parsed.data, group);
  } catch (e) {
    return messageOf(e);
  }
}

/**
 * The files derived from `sources`: one file, or a group (R538). Its input is read-only to the plugin, which gets deep copies
 * (sidecars and capture time included), so nothing it writes there reaches the originals; what it hands back at a member's
 * relpath and path is that original itself, which the stage keeps or drops by `keep_original` (R125). Any other output is a
 * derived file, even under the same relpath (a derived file differs by path), and sits on the first source's row. A
 * `{ path, role: 'sidecar' }` output is no file (R537): it is recorded on the real first source once the plugin has finished
 * without a throw, so a failed unit keeps none of them. `yielded` is the sources the plugin handed back as originals: for a
 * group, the members it consumed (R570); a member it did not hand back is left as it is.
 */
async function transformFiles(
  transformer: Transformer,
  sources: readonly MediaFile[],
  ctx: ExportContext,
): Promise<{ derived: MediaFile[]; yielded: Set<MediaFile> }> {
  const first = sources[0]!;
  const derived: MediaFile[] = [];
  const sidecars: string[] = [];
  const yielded = new Set<MediaFile>();
  const originalOf = (out: Partial<MediaFile>): MediaFile | undefined => sources.find((s) => out.relpath === s.relpath && out.path === s.path);
  for await (const out of transformer.transform(sources.map((s) => structuredClone(s)), ctx)) {
    if (isSidecarOutput(out)) {
      sidecars.push(await sidecarPath(out));
      continue;
    }
    const original = originalOf(out);
    if (original !== undefined) {
      yielded.add(original);
      continue;
    }
    derived.push(await adopt(out, first));
  }
  for (const sidecar of sidecars) attachSidecar(first, sidecar);
  return { derived, yielded };
}

/** The path of a sidecar output, which must be a file that exists (drop-ins are plain JavaScript: any field may be missing). */
async function sidecarPath(out: { path?: unknown }): Promise<string> {
  if (typeof out.path !== 'string' || out.path === '') throw new TypeError('A sidecar has no path');
  const st = await stat(out.path);
  if (!st.isFile()) throw new Error(`The sidecar ${out.path} is not a file`);
  return out.path;
}

/**
 * Records `sidecar` as one the exporters copy beside `source` (R537). It replaces a card sidecar of the same name (whatever the
 * case), so the copy set holds one file under that name, and so a sidecar already recorded under that name (the transform ran
 * again, or another instance made one: the last wins).
 */
function attachSidecar(source: MediaFile, sidecar: string): void {
  const name = path.basename(sidecar).toLowerCase();
  if (source.sidecars !== undefined) {
    const named = (relpath: string): boolean => path.posix.basename(relpath).toLowerCase() === name;
    // The card's file stays in the drop folder (it is not copied), so the exporters are told it was taken out: a linked clip must not leave it alone there (D48, D56).
    const replaced = source.sidecars.filter((relpath) => named(relpath));
    if (replaced.length > 0) source.replacedSidecars = [...(source.replacedSidecars ?? []), ...replaced];
    source.sidecars = source.sidecars.filter((relpath) => !named(relpath));
    if (source.sidecars.length === 0) delete source.sidecars;
  }
  // One file per name: a second instance's `<stem>.xmp` replaces the first's (they would race for one destination), a rerun's its own.
  const kept = (source.derivedSidecars ?? []).filter((p) => path.basename(p).toLowerCase() !== name);
  source.derivedSidecars = [...kept, sidecar];
}

/**
 * A derived file as the exporters get it: on its source's row, from its source, with the source's
 * capture time, camera and mtime unless it has its own. Its size, kind and extension are its own,
 * its variant a lower-case token (R144), and it has no sidecars, camera proxy, source path, checksum or SHA-1,
 * even from a plugin that spread its source into it. Drop-ins are plain JavaScript, so any field
 * may be missing.
 */
async function adopt(out: Partial<MediaFile>, source: MediaFile): Promise<MediaFile> {
  if (typeof out.path !== 'string') throw new TypeError('A derived file has no path');
  const variant = variantOf(out);
  // The capture time goes as a pair: tokens prefer `taken`, so one of the source's must not mask the file's own `taken_at`.
  const time = out.taken === undefined && out.taken_at === undefined ? source : out;
  const file: MediaFile = {
    ...out,
    variant,
    path: out.path,
    relpath: out.relpath === undefined || out.relpath === source.relpath ? relpathFor(source, out.path) : out.relpath,
    size: (await stat(out.path)).size,
    mtime: out.mtime ?? source.mtime,
    kind: mediaKindOf(path.basename(out.path)),
    fileRowId: source.fileRowId,
    derivedFrom: out.derivedFrom ?? source.relpath,
    taken: time.taken,
    taken_at: time.taken_at,
    camera: out.camera ?? source.camera,
    make: out.make ?? source.make,
  };
  // Exporters copy a file's sidecars beside it, from beside its path or its `sourcePath`; the
  // source's belong beside the source.
  delete file.sidecars;
  delete file.derivedSidecars;
  delete file.replacedSidecars;
  delete file.cameraProxy;
  delete file.sourcePath;
  // A hash a plugin hands over is its source's (no plugin knows one for the file it just made);
  // exporters verify copies against a known hash, so the derived file's own is computed on export.
  delete file.checksum;
  delete file.sha1;
  return file;
}

/**
 * R140: a derived file's relpath is its source's with its own extension (its path's), so the
 * folder layout, `{filename}` and an Immich upload name its real format; with the same format
 * (in any case) it is the source's relpath as is.
 */
function relpathFor(source: MediaFile, derivedPath: string): string {
  const ext = path.extname(derivedPath);
  const sourceExt = path.posix.extname(source.relpath);
  if (sourceExt.toLowerCase() === ext.toLowerCase()) return source.relpath;
  return source.relpath.slice(0, source.relpath.length - sourceExt.length) + ext;
}
