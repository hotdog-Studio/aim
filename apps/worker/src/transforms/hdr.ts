import { access, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import type { ExportContext, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import { getExiftool } from '../dates.ts';
import { messageOf } from '../errors.ts';
import { largestPreview, PREVIEW_TAGS } from '../previews.ts';
import type { ExtractedPreview } from '../previews.ts';
import { SysError } from '../sys.ts';
import { extOf, onePerStem, stemKey } from './frames.ts';
import { runTool } from './tools.ts';

/**
 * The built-in HDR merge (Task 110): one picture from an exposure bracket. `align_image_stack` (Hugin's tool) lines up
 * hand-held frames and `enfuse` blends them by exposure ("exposure fusion": the well-exposed parts of each frame are kept, so
 * there is no separate tone-mapping step). It is a grouped transform (R538): the stage hands it one bracket per call, the merged
 * file sits on the bracket's first file's row, and with `keep_original` off the frames are dropped for it.
 *
 * `enfuse` reads JPEG, TIFF and PNG, never RAW, so each shot contributes one such picture (R539): the JPEG of a RAW+JPEG
 * pair, else the largest JPEG embedded in the RAW (Task 105's extractor). The job log says which it used.
 */

export const HDR_TYPE = 'hdr';
export const HDR_VARIANT = 'hdr';

export const HdrConfigSchema = z.object({
  format: z
    .enum(['jpeg', 'tiff'])
    .default('jpeg')
    .meta({ title: 'Format', description: 'JPEG (small, 8-bit) or TIFF (large, 16-bit, for editing the merge further).' }),
  quality: z.number().int().min(1).max(100).default(92).meta({ title: 'JPEG quality', description: 'For the JPEG format, 1 to 100. A TIFF is not compressed lossily.' }),
});
export type HdrConfig = z.infer<typeof HdrConfigSchema>;

/** The pictures `align_image_stack` and `enfuse` read. */
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'png', 'tif', 'tiff']);
/** The most a bracket may spend aligning before it is given up as an alignment that failed: Hugin can search a featureless scene for minutes. */
export const ALIGN_TIMEOUT_MS = 20 * 60 * 1000;
/** How much of the job's bytes the alignment and extraction count for; the blend counts the rest. */
const ALIGN_SHARE = 0.6;

const isRaw = (relpath: string): boolean => RAW_EXTENSIONS.has(extOf(relpath));

// --- The arguments ---------------------------------------------------------------------------------------

/** `align_image_stack`'s arguments: aligned TIFFs `<prefix>0000.tif`..., cropped to the area every frame covers, 16 control points per grid cell. */
export const alignArgs = (prefix: string, images: readonly string[]): string[] => ['-a', prefix, '-C', '-c', '16', ...images];

/**
 * `enfuse`'s arguments: exposure weighting first (well-exposed pixels), a little saturation, no contrast weight (that is for
 * focus stacks), the output last-but-the-inputs. The extension of `out` picks the format; a TIFF is 16-bit and Deflate-compressed.
 */
export const enfuseArgs = (aligned: readonly string[], out: string, config: HdrConfig): string[] => [
  '-o',
  out,
  '--exposure-weight=1',
  '--saturation-weight=0.2',
  '--contrast-weight=0',
  ...(config.format === 'tiff' ? ['--depth=16', '--compression=deflate'] : [`--compression=${config.quality}`]),
  ...aligned,
];

/**
 * exiftool's arguments to give the merge the first frame's metadata: everything but the embedded images (they show the frame,
 * not the merge) and the pixel dimensions (the merge is cropped to the area every frame covers). The pixels are as the sensor
 * saw them (the tools do not turn them by EXIF, proven in the Linux lane), so `Orientation` is copied as it is.
 */
export const copyArgs = (src: string): string[] => [
  '-TagsFromFile',
  src,
  '-all:all',
  ...PREVIEW_TAGS.flatMap((tag) => ['-x', tag]),
  '-x',
  'ExifImageWidth',
  '-x',
  'ExifImageHeight',
  '-overwrite_original',
];

// --- The transformer -------------------------------------------------------------------------------------

/** The things tests replace: a RAW's embedded preview and the exiftool write. */
export interface HdrDeps {
  preview(src: string, dest: string): Promise<ExtractedPreview | undefined>;
  /** The worker's exiftool writing `args` to `file`. */
  exiftoolWrite(file: string, args: string[]): Promise<void>;
}

const defaultDeps: HdrDeps = {
  preview: (src, dest) => largestPreview(src, dest),
  async exiftoolWrite(file, args) {
    // A RAW carries tags a JPEG or TIFF cannot hold: those are warnings that must not fail the merge.
    await getExiftool().write(file, {}, { writeArgs: args, ignoreMinorErrors: true });
  },
};

/** What one transformer instance, which lives for one job, shares between its brackets. */
interface Job {
  instanceId: string;
  config: HdrConfig;
  deps: HdrDeps;
}

/** A path segment safe inside the work dir. */
const slug = (text: string): string => text.replaceAll(/[^\w.-]+/g, '_');

/** The merged file's extension for the format. */
const extensionOf = (config: HdrConfig): string => (config.format === 'tiff' ? 'tif' : 'jpg');

/**
 * Where the merge goes: `<workDir>/hdr-<instance>/<the first file's folders>/<EXT>/<variant or original>/<stem>.hdr.<jpg|tif>`, the
 * same every run (overwritten), apart per instance, folder, source extension and variant (R564). The first file of the bracket names it.
 */
function outputPath(first: MediaFile, ctx: ExportContext, job: Job): string {
  const parts = first.relpath.split('/').filter((p) => p !== '' && p !== '.' && p !== '..');
  const { name: stem, ext } = path.parse(parts.pop() ?? 'image');
  const folder = path.join(ctx.workDir, `${HDR_TYPE}-${slug(job.instanceId)}`, ...parts.map(slug), slug(ext.slice(1)) || 'noext', slug(first.variant ?? '') || 'original');
  return path.join(folder, `${stem}.hdr.${extensionOf(job.config)}`);
}

/** The merged file's relpath: the first file's folder and stem, `.hdr.jpg|.tif` (the exporters and layouts name it by this). */
const relpathOf = (first: MediaFile, config: HdrConfig): string => `${first.relpath.slice(0, first.relpath.length - path.posix.extname(first.relpath).length)}.hdr.${extensionOf(config)}`;

/** The folder the bracket's intermediates live in, beside the output and removed after. */
const scratchOf = (out: string): string => `${out}.work`;

/** One shot of the bracket as a picture the tools read. */
interface Shot {
  stem: string;
  /** The member of the group the pixels come from (R570: the files a merge yields are the ones it used). */
  member: MediaFile;
  /** The picture the tools read: the member itself (a camera JPEG, PNG or TIFF) or a JPEG extracted from its RAW. */
  image: string;
  from: 'jpeg' | 'preview';
}

/** The bracket's stems in order, each with its members. */
function stemsOf(group: readonly MediaFile[]): Map<string, MediaFile[]> {
  const stems = new Map<string, MediaFile[]>();
  for (const file of group) stems.set(stemKey(file.relpath), [...(stems.get(stemKey(file.relpath)) ?? []), file]);
  return stems;
}

/** What the camera said the bracket has: the largest `size` any shot declares. */
const declaredSize = (group: readonly MediaFile[]): number => Math.max(0, ...group.map((f) => f.bracket?.size ?? 0));

/** Why the bracket is not a whole one (so passes through), or undefined when it has every shot it should. */
function incomplete(stems: number, group: readonly MediaFile[]): string | undefined {
  const declared = declaredSize(group);
  if (declared > stems) return `the camera's bracket has ${declared} shots and ${stems} are here`;
  if (stems < 2) return 'a bracket needs at least two shots';
  return undefined;
}

/** The picture of a shot with no JPEG of its own: the largest embedded in its RAW, extracted into `scratch`; undefined when there is none. */
async function previewShot(job: Job, stem: string, members: readonly MediaFile[], scratch: string, at: number): Promise<Shot | undefined> {
  const raw = members.find((f) => f.kind === 'photo' && isRaw(f.relpath));
  if (raw === undefined) return undefined;
  const image = path.join(scratch, `preview-${at}.jpg`);
  return (await job.deps.preview(raw.path, image)) === undefined ? undefined : { stem, member: raw, image, from: 'preview' };
}

/** The shots of the bracket in order, or the relpaths of the files that give no picture. One picture per stem (R539), the JPEG preferred. */
async function shotsOf(job: Job, group: readonly MediaFile[], stems: Map<string, MediaFile[]>, scratch: string, ctx: ExportContext): Promise<{ shots: Shot[]; unusable: string[] }> {
  const jpegs = new Map(onePerStem(group, IMAGE_EXTENSIONS).map((f) => [stemKey(f.relpath), f]));
  // One shot after the other: each RAW's extraction runs exiftool, and the shots keep the bracket's order.
  const found = await [...stems].reduce<Promise<Array<Shot | string>>>(async (done, [stem, members], at) => {
    const so = await done;
    if (ctx.cancelled()) throw new Error('hdr cancelled');
    const jpeg = jpegs.get(stem);
    const shot = jpeg === undefined ? await previewShot(job, stem, members, scratch, at) : { stem, member: jpeg, image: jpeg.path, from: 'jpeg' as const };
    return [...so, shot ?? members[0]!.relpath];
  }, Promise.resolve([]));
  return { shots: found.filter((s) => typeof s !== 'string'), unusable: found.filter((s) => typeof s === 'string') };
}

/** A tool that ran and failed (or ran out of time) gives its own message; a missing binary or any other error is undefined: that fails the bracket. */
function toolSaid(error: unknown): string | undefined {
  if (!(error instanceof Error) || !(error.cause instanceof SysError)) return undefined;
  return error.cause.code !== null || error.message.includes('timed out') ? error.message : undefined;
}

/** Runs `align_image_stack`; the aligned TIFFs in order, or what the tool said when it could not align. A cancel or a missing tool throws. */
async function align(shots: readonly Shot[], scratch: string, ctx: ExportContext): Promise<{ aligned: string[] } | { said: string }> {
  try {
    await runTool('align_image_stack', alignArgs(path.join(scratch, 'aligned-'), shots.map((s) => s.image)), { ctx, timeoutMs: ALIGN_TIMEOUT_MS });
  } catch (e) {
    const said = ctx.cancelled() ? undefined : toolSaid(e);
    if (said === undefined) throw e;
    return { said };
  }
  const aligned = (await readdir(scratch)).filter((name) => /^aligned-\d{4}\.tif$/.test(name)).sort((a, b) => a.localeCompare(b));
  if (aligned.length !== shots.length) return { said: `align_image_stack wrote ${aligned.length} aligned pictures for ${shots.length}` };
  return { aligned: aligned.map((name) => path.join(scratch, name)) };
}

/** Counts what a bracket has spent against its bytes: the stage counts all its files, so the whole group's size is reported by the end. */
interface Bar {
  total: number;
  reported: number;
  current: string;
}

function advance(bar: Bar, ctx: ExportContext, share: number): void {
  const target = Math.min(bar.total, Math.round(bar.total * share));
  if (target <= bar.reported) return;
  ctx.progress(target - bar.reported, bar.current);
  bar.reported = target;
}

/** The bracket stays as it is: the originals flow on, no failure, the reason in the log, the bar moves by the files' size. */
function passThrough(group: readonly MediaFile[], reason: string, bar: Bar, ctx: ExportContext): undefined {
  ctx.log('info', `HDR merge: ${group[0]!.relpath} and ${group.length - 1} more are left as they are: ${reason}`);
  advance(bar, ctx, 1);
  return undefined;
}

/** The log line that records which pictures a merge used. */
function usedLine(first: MediaFile, shots: readonly Shot[]): string {
  const previews = shots.filter((s) => s.from === 'preview').length;
  const jpegs = shots.length - previews;
  const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
  let from = 'camera JPEGs';
  if (previews > 0) from = `${count(jpegs, 'camera JPEG')} and ${count(previews, 'RAW preview')}`;
  return `HDR merge: ${first.relpath} from ${shots.length} shots (${from})`;
}

/** Copies the first frame's metadata onto the merge; exiftool failing is a warning, and the good merge stays without the metadata. */
async function copyMetadata(job: Job, first: MediaFile, out: string, ctx: ExportContext): Promise<void> {
  try {
    await job.deps.exiftoolWrite(out, copyArgs(first.path));
  } catch (e) {
    ctx.log('warn', `HDR merge: the metadata of ${first.relpath} could not be copied onto the merge, which has none of it: ${messageOf(e)}`);
  }
}

/** Aligns and blends the shots into `out`; the reason when the bracket cannot be aligned (nothing is left at `out`), undefined when it is done. */
async function merge(job: Job, group: readonly MediaFile[], shots: readonly Shot[], out: string, scratch: string, bar: Bar, ctx: ExportContext): Promise<string | undefined> {
  const first = group[0]!;
  const result = await align(shots, scratch, ctx);
  if ('said' in result) return result.said;
  advance(bar, ctx, ALIGN_SHARE);
  await runTool('enfuse', enfuseArgs(result.aligned, out, job.config), { ctx });
  if (!(await stat(out).catch(() => undefined))?.isFile()) throw new Error('enfuse wrote no picture');
  await copyMetadata(job, first, out, ctx);
  ctx.log('info', usedLine(first, shots));
  return undefined;
}

/** What a merge made: the picture, and the members of the group it used (R570). */
interface Merged {
  file: MediaFile;
  used: MediaFile[];
}

/** The merge of the bracket and the members it used, or undefined when the bracket passes through. */
async function derive(job: Job, group: readonly MediaFile[], ctx: ExportContext): Promise<Merged | undefined> {
  const first = group[0]!;
  const bar: Bar = { total: group.reduce((sum, f) => sum + f.size, 0), reported: 0, current: first.relpath };
  const stems = stemsOf(group);
  const short = incomplete(stems.size, group);
  if (short !== undefined) return passThrough(group, short, bar, ctx);
  // The tools skip nothing quietly, but a frame that is gone should fail the bracket with the file's name, not a tool's message.
  await Promise.all(group.map((f) => access(f.path)));
  const out = outputPath(first, ctx, job);
  const scratch = scratchOf(out);
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true });
  await rm(out, { force: true });
  let made = false;
  let used: MediaFile[] = [];
  try {
    const { shots, unusable } = await shotsOf(job, group, stems, scratch, ctx);
    if (unusable.length > 0) return passThrough(group, `${unusable.join(', ')} gives no picture the tools read (a RAW with no embedded JPEG, or a format they cannot decode)`, bar, ctx);
    const refused = await merge(job, group, shots, out, scratch, bar, ctx);
    if (refused !== undefined) return passThrough(group, refused, bar, ctx);
    used = shots.map((shot) => shot.member);
    made = true;
  } finally {
    // A cancel, a refusal or a failure leaves no half-made picture to be offered to the exporters; the intermediates always go.
    await rm(scratch, { recursive: true, force: true });
    if (!made) await rm(out, { force: true });
  }
  advance(bar, ctx, 1);
  const { size } = await stat(out);
  const file: MediaFile = { ...first, path: out, relpath: relpathOf(first, job.config), size, kind: 'photo', variant: HDR_VARIANT, taken: first.taken, taken_at: first.taken_at };
  return { file, used };
}

/**
 * What the bracket gives back: the members the merge used (the JPEG of a RAW+JPEG pair, the RAW whose preview was taken), then the
 * merge. The stage keeps or drops exactly those by `keep_original` (R570): a member not handed back (the RAW beside a used JPEG, a
 * bracket that passes through) is left as it is. A throw before that leaves every original flowing on.
 */
async function* transformGroup(job: Job, group: MediaFile[], ctx: ExportContext): AsyncGenerator<MediaFile> {
  if (group.length === 0 || ctx.cancelled()) return;
  const merged = await derive(job, group, ctx);
  if (merged === undefined) return;
  yield* merged.used;
  if (ctx.cancelled()) {
    await rm(merged.file.path, { force: true });
    return;
  }
  yield merged.file;
}

function makeTransformer(instanceId: string, config: HdrConfig, deps: HdrDeps): Transformer {
  const job: Job = { instanceId, config, deps };
  return {
    transform: (files, ctx) => transformGroup(job, files, ctx),
  };
}

export type HdrTransformerType = TransformerType<typeof HdrConfigSchema>;

/** The HDR merge; `overrides` replace what a unit test cannot have (a RAW with an embedded preview, exiftool on a stub file). */
export function createHdrTransformer(overrides: Partial<HdrDeps> = {}): HdrTransformerType {
  const deps: HdrDeps = { ...defaultDeps, ...overrides };
  return {
    pluginKind: 'transformer',
    typeId: HDR_TYPE,
    displayName: 'HDR merge',
    config: HdrConfigSchema,
    groups: { by: 'bracket', min_files: 3 },
    create: (instanceId, config) => makeTransformer(instanceId, config, deps),
  };
}

export const hdrTransformer: HdrTransformerType = createHdrTransformer();
