import { access, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import type { ExportContext, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import { getExiftool } from '../dates.ts';
import { messageOf } from '../errors.ts';
import { largestPreview } from '../previews.ts';
import type { ExtractedPreview } from '../previews.ts';
import { SysError } from '../sys.ts';
import { extOf, onePerStem, stemKey } from './frames.ts';
import { ALIGN_TIMEOUT_MS, copyArgs } from './hdr.ts';
import { runTool } from './tools.ts';

/**
 * The built-in focus stack (Task 112): one picture, sharp all through, from a focus bracket (the same scene shot with the focus
 * moved a step each time, as macro and landscape shooters do). `align_image_stack -m` lines the frames up and corrects the
 * change of magnification a focus step causes ("focus breathing"); `enfuse` then blends them by contrast with hard masks, so
 * every part of the picture comes whole from the one frame in which it is sharpest. It is the HDR merge's twin (Task 110) with
 * other tool settings: a grouped transform (R538) that hands the stage one bracket per call, the stack sits on the first file's
 * row, and with `keep_original` off the frames it used are dropped for it (R570).
 *
 * `enfuse` reads JPEG, TIFF and PNG, never RAW, so each shot contributes one such picture (R539): the JPEG of a RAW+JPEG pair,
 * else the largest JPEG embedded in the RAW (Task 105's extractor). The job log says which it used.
 */

export const FOCUS_STACK_TYPE = 'focus-stack';
export const FOCUS_STACK_VARIANT = 'stacked';

export const FocusStackConfigSchema = z.object({
  format: z
    .enum(['jpeg', 'tiff'])
    .default('jpeg')
    .meta({ title: 'Format', description: 'JPEG (small, 8-bit) or TIFF (large, 16-bit, for editing the stack further).' }),
  quality: z.number().int().min(1).max(100).default(92).meta({ title: 'JPEG quality', description: 'For the JPEG format, 1 to 100. A TIFF is not compressed lossily.' }),
});
export type FocusStackConfig = z.infer<typeof FocusStackConfigSchema>;

/** The pictures `align_image_stack` and `enfuse` read. */
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'png', 'tif', 'tiff']);
/** How much of the job's bytes the alignment and extraction count for; the blend counts the rest. */
const ALIGN_SHARE = 0.6;

const isRaw = (relpath: string): boolean => RAW_EXTENSIONS.has(extOf(relpath));

// --- The arguments ---------------------------------------------------------------------------------------

/**
 * `align_image_stack`'s arguments: aligned TIFFs `<prefix>0000.tif`..., `-m` to optimise the field of view of every frame but
 * the first (the magnification change between focus steps), cropped to the area every frame covers, 16 control points per cell.
 */
export const alignArgs = (prefix: string, images: readonly string[]): string[] => ['-m', '-a', prefix, '-C', '-c', '16', ...images];

/**
 * `enfuse`'s arguments: only the contrast weight counts (the sharpest frame wins at each pixel), the window it judges contrast in
 * is 5 pixels, and `--hard-mask` takes each pixel whole from one frame instead of averaging neighbours (an average of a sharp and a
 * blurred frame is half blurred). The extension of `out` picks the format; a TIFF is 16-bit and Deflate-compressed.
 */
export const enfuseArgs = (aligned: readonly string[], out: string, config: FocusStackConfig): string[] => [
  '-o',
  out,
  '--exposure-weight=0',
  '--saturation-weight=0',
  '--contrast-weight=1',
  '--hard-mask',
  '--contrast-window-size=5',
  ...(config.format === 'tiff' ? ['--depth=16', '--compression=deflate'] : [`--compression=${config.quality}`]),
  ...aligned,
];

// --- The transformer -------------------------------------------------------------------------------------

/** The things tests replace: a RAW's embedded preview and the exiftool write. */
export interface FocusStackDeps {
  preview(src: string, dest: string): Promise<ExtractedPreview | undefined>;
  /** The worker's exiftool writing `args` to `file`. */
  exiftoolWrite(file: string, args: string[]): Promise<void>;
}

const defaultDeps: FocusStackDeps = {
  preview: (src, dest) => largestPreview(src, dest),
  async exiftoolWrite(file, args) {
    // A RAW carries tags a JPEG or TIFF cannot hold: those are warnings that must not fail the stack.
    await getExiftool().write(file, {}, { writeArgs: args, ignoreMinorErrors: true });
  },
};

/** What one transformer instance, which lives for one job, shares between its brackets. */
interface Job {
  instanceId: string;
  config: FocusStackConfig;
  deps: FocusStackDeps;
}

/** A path segment safe inside the work dir. */
const slug = (text: string): string => text.replaceAll(/[^\w.-]+/g, '_');

/** The stack's extension for the format. */
const extensionOf = (config: FocusStackConfig): string => (config.format === 'tiff' ? 'tif' : 'jpg');

/** The first file's relpath with its extension swapped for `.stacked.jpg|.tif` (the exporters and layouts name the stack by this). */
const relpathOf = (first: MediaFile, config: FocusStackConfig): string => `${first.relpath.slice(0, first.relpath.length - path.posix.extname(first.relpath).length)}.stacked.${extensionOf(config)}`;

/**
 * Where the stack goes: `<workDir>/focus-stack-<instance>/<the first file's folders>/<EXT>/<variant or original>/<stem>.stacked.<jpg|tif>`,
 * the same every run (overwritten), apart per instance, folder, source extension and variant (R564).
 */
function outputPath(first: MediaFile, ctx: ExportContext, job: Job): string {
  const parts = first.relpath.split('/').filter((p) => p !== '' && p !== '.' && p !== '..');
  const { name: stem, ext } = path.parse(parts.pop() ?? 'image');
  const folder = path.join(ctx.workDir, `${FOCUS_STACK_TYPE}-${slug(job.instanceId)}`, ...parts.map(slug), slug(ext.slice(1)) || 'noext', slug(first.variant ?? '') || 'original');
  return path.join(folder, `${stem}.stacked.${extensionOf(job.config)}`);
}

/** One shot of the bracket as a picture the tools read, and the member of the group its pixels come from (R570). */
interface Shot {
  member: MediaFile;
  image: string;
  from: 'jpeg' | 'preview';
}

/** Why the bracket is not one to stack (so passes through), or undefined when it has every shot it should. */
function notStackable(group: readonly MediaFile[], stems: number): string | undefined {
  const declared = Math.max(0, ...group.map((f) => f.bracket?.size ?? 0));
  if (declared > stems) return `the camera's bracket has ${declared} shots and ${stems} are here`;
  if (stems < 2) return 'a bracket needs at least two shots';
  // The groups of a bracket are all of one kind (the makers' tags or none), so one shot says it for the bracket.
  if (group.some((f) => f.bracket?.kind === 'exposure')) return 'it is an exposure bracket (for the HDR merge), not a focus bracket';
  return undefined;
}

/** The picture of one shot: its JPEG (the first of its members the tools read), else the largest JPEG embedded in its RAW; undefined when it has neither. */
async function shotOf(job: Job, members: readonly MediaFile[], scratch: string, at: number): Promise<Shot | undefined> {
  const jpeg = onePerStem(members, IMAGE_EXTENSIONS)[0];
  if (jpeg !== undefined) return { member: jpeg, image: jpeg.path, from: 'jpeg' };
  const raw = members.find((f) => f.kind === 'photo' && isRaw(f.relpath));
  if (raw === undefined) return undefined;
  const image = path.join(scratch, `preview-${at}.jpg`);
  return (await job.deps.preview(raw.path, image)) === undefined ? undefined : { member: raw, image, from: 'preview' };
}

/** The shots in the bracket's order (one picture per stem, R539), or the relpaths of the shots that give no picture. */
async function shotsOf(job: Job, stems: ReadonlyMap<string, MediaFile[]>, scratch: string, ctx: ExportContext): Promise<{ shots: Shot[]; unusable: string[] }> {
  // One shot after the other: each RAW's extraction runs exiftool, and the shots keep the bracket's order.
  const found = await [...stems.values()].reduce<Promise<Array<Shot | string>>>(async (done, members, at) => {
    const so = await done;
    if (ctx.cancelled()) throw new Error('focus stack cancelled');
    return [...so, (await shotOf(job, members, scratch, at)) ?? members[0]!.relpath];
  }, Promise.resolve([]));
  return { shots: found.filter((s) => typeof s !== 'string'), unusable: found.filter((s) => typeof s === 'string') };
}

/** A tool that ran and failed (or ran out of time) gives its own message; a missing binary or any other error is undefined: that fails the bracket. */
function toolSaid(error: unknown): string | undefined {
  if (!(error instanceof Error) || !(error.cause instanceof SysError)) return undefined;
  return error.cause.code !== null || error.message.includes('timed out') ? error.message : undefined;
}

/** Runs `align_image_stack -m`; the aligned TIFFs in order, or what the tool said when it could not align. A cancel or a missing tool throws. */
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
  ctx.log('info', `Focus stack: ${group[0]!.relpath} and ${group.length - 1} more are left as they are: ${reason}`);
  advance(bar, ctx, 1);
  return undefined;
}

/** The log line that records which pictures a stack used. */
function usedLine(first: MediaFile, shots: readonly Shot[]): string {
  const previews = shots.filter((s) => s.from === 'preview').length;
  const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const from = previews === 0 ? 'camera JPEGs' : `${count(shots.length - previews, 'camera JPEG')} and ${count(previews, 'RAW preview')}`;
  return `Focus stack: ${first.relpath} from ${shots.length} shots (${from})`;
}

/** Copies the first frame's metadata onto the stack; exiftool failing is a warning, and the good stack stays without the metadata. */
async function copyMetadata(job: Job, first: MediaFile, out: string, ctx: ExportContext): Promise<void> {
  try {
    await job.deps.exiftoolWrite(out, copyArgs(first.path));
  } catch (e) {
    ctx.log('warn', `Focus stack: the metadata of ${first.relpath} could not be copied onto the stack, which has none of it: ${messageOf(e)}`);
  }
}

/** Aligns and blends the shots into `out`; the reason when they cannot be aligned (nothing is left at `out`), undefined when it is done. */
async function stack(job: Job, first: MediaFile, shots: readonly Shot[], out: string, scratch: string, bar: Bar, ctx: ExportContext): Promise<string | undefined> {
  const result = await align(shots, scratch, ctx);
  if ('said' in result) return result.said;
  advance(bar, ctx, ALIGN_SHARE);
  await runTool('enfuse', enfuseArgs(result.aligned, out, job.config), { ctx });
  if (!(await stat(out).catch(() => undefined))?.isFile()) throw new Error('enfuse wrote no picture');
  await copyMetadata(job, first, out, ctx);
  ctx.log('info', usedLine(first, shots));
  return undefined;
}

/** What a stack made: the picture, and the members of the group it used (R570). */
interface Stacked {
  file: MediaFile;
  used: MediaFile[];
}

/** The stack of the bracket and the members it used, or undefined when the bracket passes through. */
async function derive(job: Job, group: readonly MediaFile[], ctx: ExportContext): Promise<Stacked | undefined> {
  const first = group[0]!;
  const bar: Bar = { total: group.reduce((sum, f) => sum + f.size, 0), reported: 0, current: first.relpath };
  const stems = Map.groupBy(group, (f) => stemKey(f.relpath));
  const reason = notStackable(group, stems.size);
  if (reason !== undefined) return passThrough(group, reason, bar, ctx);
  // The tools skip nothing quietly, but a frame that is gone should fail the bracket with the file's name, not a tool's message.
  await Promise.all(group.map((f) => access(f.path)));
  const out = outputPath(first, ctx, job);
  const scratch = `${out}.work`;
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true });
  await rm(out, { force: true });
  let used: MediaFile[] | undefined;
  try {
    const { shots, unusable } = await shotsOf(job, stems, scratch, ctx);
    if (unusable.length > 0) return passThrough(group, `${unusable.join(', ')} gives no picture the tools read (a RAW with no embedded JPEG, or a format they cannot decode)`, bar, ctx);
    const refused = await stack(job, first, shots, out, scratch, bar, ctx);
    if (refused !== undefined) return passThrough(group, refused, bar, ctx);
    used = shots.map((shot) => shot.member);
  } finally {
    // A cancel, a refusal or a failure leaves no half-made picture to be offered to the exporters; the intermediates always go.
    await rm(scratch, { recursive: true, force: true });
    if (used === undefined) await rm(out, { force: true });
  }
  advance(bar, ctx, 1);
  const { size } = await stat(out);
  const file: MediaFile = { ...first, path: out, relpath: relpathOf(first, job.config), size, kind: 'photo', variant: FOCUS_STACK_VARIANT, taken: first.taken, taken_at: first.taken_at };
  return { file, used };
}

/**
 * What the bracket gives back: the members the stack used (the JPEG of a RAW+JPEG pair, the RAW whose preview was taken), then the
 * stack. The stage keeps or drops exactly those by `keep_original` (R570): a member not handed back (the RAW beside a used JPEG, a
 * bracket that passes through) is left as it is. A throw before that leaves every original flowing on.
 */
async function* transformGroup(job: Job, group: MediaFile[], ctx: ExportContext): AsyncGenerator<MediaFile> {
  if (group.length === 0 || ctx.cancelled()) return;
  const stacked = await derive(job, group, ctx);
  if (stacked === undefined) return;
  yield* stacked.used;
  if (ctx.cancelled()) {
    await rm(stacked.file.path, { force: true });
    return;
  }
  yield stacked.file;
}

export type FocusStackTransformerType = TransformerType<typeof FocusStackConfigSchema>;

/** The focus stack; `overrides` replace what a unit test cannot have (a RAW with an embedded preview, exiftool on a stub file). */
export function createFocusStackTransformer(overrides: Partial<FocusStackDeps> = {}): FocusStackTransformerType {
  const deps: FocusStackDeps = { ...defaultDeps, ...overrides };
  return {
    pluginKind: 'transformer',
    typeId: FOCUS_STACK_TYPE,
    displayName: 'Focus stacking',
    config: FocusStackConfigSchema,
    groups: { by: 'bracket', min_files: 3 },
    create: (instanceId, config): Transformer => {
      const job: Job = { instanceId, config, deps };
      return { transform: (files, ctx) => transformGroup(job, files, ctx) };
    },
  };
}

export const focusStackTransformer: FocusStackTransformerType = createFocusStackTransformer();
