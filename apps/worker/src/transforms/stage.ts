import { stat } from 'node:fs/promises';
import path from 'node:path';
import { extOf, mediaKindOf } from '@aim/core/media';
import { isSidecarOutput } from '@aim/core/plugins';
import type { ExportContext, MediaFile, Transformer } from '@aim/core/plugins';
import type { TransformInstance } from '@aim/core/settings';
import { invalidSettings, messageOf } from '../errors.ts';
import type { PluginRegistry } from '../plugins/registry.ts';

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

export interface TransformOutcome {
  files: MediaFile[];
  failures: TransformFailure[];
  broken: BrokenTransform[];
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
 * (R125), so a throw is that file's failure and its original flows on. With nothing to do,
 * `files` itself comes back and the work dir is never touched.
 */
export async function runTransforms(
  instances: TransformInstance[],
  registry: PluginRegistry,
  files: MediaFile[],
  ctx: ExportContext,
): Promise<TransformOutcome> {
  const outcome: TransformOutcome = { files, failures: [], broken: [] };
  for (const instance of instances) {
    if (ctx.cancelled()) break;
    if (instance.enabled) outcome.files = await runInstance(instance, registry, outcome, ctx);
  }
  return outcome;
}

/** The files after one instance: each source it derived files from is followed by them, or replaced (`keep_original` off). */
async function runInstance(
  instance: TransformInstance,
  registry: PluginRegistry,
  outcome: TransformOutcome,
  ctx: ExportContext,
): Promise<MediaFile[]> {
  const { files } = outcome;
  const input = files.filter((f) => appliesTo(instance, f));
  if (input.length === 0) return files;
  const fail = (file: MediaFile, error: string): void => {
    outcome.failures.push({ relpath: file.relpath, variant: file.variant, instance: instance.id, error });
  };
  const transformer = transformerFor(instance, registry);
  if (typeof transformer === 'string') {
    outcome.broken.push({ instance: instance.id, error: transformer });
    for (const file of input) fail(file, transformer);
    return files;
  }
  const derived = new Map<MediaFile, MediaFile[]>();
  const fallback = variantOfId(instance.id);
  let warned = false;
  for (const file of input) {
    if (ctx.cancelled()) break;
    ctx.progress(0, file.relpath);
    try {
      const made = await transformFile(transformer, file, ctx);
      if (nameUnnamed(made, fallback) && !warned) {
        warned = true;
        ctx.log('warn', `Transform "${instance.name}" (${instance.id}) gave a derived file no variant; using "${fallback}"`);
      }
      derived.set(file, made);
    } catch (e) {
      // Under a cancel, a throw (an aborted ffmpeg, a pulled card) is the cancel itself, not the file's failure.
      if (ctx.cancelled()) break;
      fail(file, messageOf(e));
    }
  }
  return files.flatMap((f) => {
    const made = derived.get(f) ?? [];
    if (made.length === 0) return [f];
    return instance.keep_original ? [f, ...made] : made;
  });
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
    return type.create(instance.id, parsed.data);
  } catch (e) {
    return messageOf(e);
  }
}

/**
 * The files derived from `source`. Its input is read-only to the plugin, which gets a deep copy
 * (sidecars and capture time included), so nothing it writes there reaches the original; what it
 * hands back at the source's relpath and path is the original itself, which the stage keeps or
 * drops by `keep_original` (R125). Any other output is a derived file, even under the same relpath
 * (a derived file differs by path). A `{ path, role: 'sidecar' }` output is no file (R537): it is
 * recorded on the real `source` once the plugin has finished without a throw, so a failed file
 * keeps none of them.
 */
async function transformFile(transformer: Transformer, source: MediaFile, ctx: ExportContext): Promise<MediaFile[]> {
  const derived: MediaFile[] = [];
  const sidecars: string[] = [];
  for await (const out of transformer.transform([structuredClone(source)], ctx)) {
    if (isSidecarOutput(out)) {
      sidecars.push(await sidecarPath(out));
      continue;
    }
    if (out.relpath === source.relpath && out.path === source.path) continue;
    derived.push(await adopt(out, source));
  }
  for (const sidecar of sidecars) attachSidecar(source, sidecar);
  return derived;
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
    source.sidecars = source.sidecars.filter((relpath) => path.posix.basename(relpath).toLowerCase() !== name);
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
