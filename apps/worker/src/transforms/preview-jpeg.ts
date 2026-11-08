import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import type { ExportContext, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import { getExiftool } from '../dates.ts';
import { jpegImages, largestPreview, orientationOf, PREVIEW_TAGS, UPRIGHT } from '../previews.ts';
import type { PreviewSource } from '../previews.ts';

/**
 * The built-in RAW and MPO transform (Task 105). Not a RAW decoder: a RAW file already holds the camera's own JPEG
 * rendering, and the transform hands that on, the largest embedded one (the thumbnailer's extraction, `previews.ts`), upright
 * and with the RAW's metadata. A preview too small to be worth it (`min_long_edge`) is not used and the RAW passes through. An
 * MPO (a 3D camera's file, two JPEGs in one) gives its left eye as it is and, if asked, its right eye. What each maker
 * embeds is in `docs/operations.md`.
 */

export const PREVIEW_JPEG_TYPE = 'preview-jpeg';

export const PreviewJpegConfigSchema = z.object({
  min_long_edge: z
    .number()
    .int()
    .min(1)
    .default(1600)
    .meta({
      title: 'Smallest preview, long edge in pixels',
      description: 'A RAW whose largest embedded preview is shorter than this passes through as it is; many cameras embed only a small preview.',
    }),
  both_eyes: z
    .boolean()
    .default(false)
    .meta({ title: 'Keep both eyes of a 3D photo', description: 'An MPO gives its left eye as a JPEG; with this on, its right eye is added as a second file.' }),
});
export type PreviewJpegConfig = z.infer<typeof PreviewJpegConfigSchema>;

/** The JPEG quality of a preview turned upright (the one case where it is encoded again; an upright one is copied byte for byte). */
const TURNED_QUALITY = 95;
/** The most an MPO is read whole: a 3D photo is a few megabytes. */
const MPO_MAX_BYTES = 256 * 1024 * 1024;

const extOf = (relpath: string): string => path.posix.extname(relpath).slice(1).toLowerCase();
export const isRaw = (relpath: string): boolean => RAW_EXTENSIONS.has(extOf(relpath));
export const isMpo = (relpath: string): boolean => extOf(relpath) === 'mpo';

// --- The arguments ---------------------------------------------------------------------------------------

/** `-x <tag>` for each: the embedded previews exiftool must not copy across (the JPEG already is the picture, and a RAW's thumbnail is not upright). */
const exclude = (tags: readonly string[]): string[] => tags.flatMap((tag) => ['-x', tag]);

/**
 * exiftool's arguments to give the preview the RAW's metadata (EXIF with the capture time and camera, XMP, maker notes where
 * a JPEG can hold them): everything but the embedded images, then `Orientation` 1 after the copy, because the pixels are
 * upright (the RAW's turn, or failing that the preview's own, was applied to them) and the tag would turn them again. The preview's own ICC profile stays (the RAW's is not copied over it).
 */
export const rawCopyArgs = (src: string): string[] => ['-TagsFromFile', src, '-all:all', ...exclude(PREVIEW_TAGS), '-Orientation#=1', '-overwrite_original'];

/** exiftool's arguments to give the right eye the left eye's metadata, its own thumbnail kept. */
export const eyeCopyArgs = (left: string): string[] => ['-TagsFromFile', left, '-all:all', ...exclude(PREVIEW_TAGS), '-overwrite_original'];

// --- The transformer -------------------------------------------------------------------------------------

/** The things tests replace: where the previews come from, the RAW's orientation and the exiftool write. */
export interface PreviewJpegDeps {
  previews?: PreviewSource;
  orientationOf(file: string): Promise<number | undefined>;
  /** The worker's exiftool writing `args` to `file`. */
  exiftoolWrite(file: string, args: string[]): Promise<void>;
}

const defaultDeps: PreviewJpegDeps = {
  orientationOf,
  async exiftoolWrite(file, args) {
    // A RAW carries tags a JPEG cannot hold: those are warnings that must not fail the photo.
    await getExiftool().write(file, {}, { writeArgs: args, ignoreMinorErrors: true });
  },
};

/** What one transformer instance, which lives for one job, shares between its files. */
interface Job {
  instanceId: string;
  config: PreviewJpegConfig;
  deps: PreviewJpegDeps;
  /** The log lines already said this job. */
  said: Set<string>;
}

function sayOnce(job: Job, ctx: ExportContext, key: string, line: string): void {
  if (job.said.has(key)) return;
  job.said.add(key);
  ctx.log('info', line);
}

/** A path segment safe inside the work dir. */
const slug = (text: string): string => text.replaceAll(/[^\w.-]+/g, '_');

/**
 * Where a file derived from `file` goes: `<workDir>/preview-jpeg-<instance>/<the source's folders>/<EXT>/<stem><suffix>`. The
 * same every run (overwritten, never suffixed), apart per instance, per folder and per source extension, while the name keeps
 * the stem so editing software relinks.
 */
function outputPath(file: MediaFile, ctx: ExportContext, instanceId: string, suffix: string): string {
  const parts = file.relpath.split('/').filter((p) => p !== '' && p !== '.' && p !== '..');
  const { name: stem, ext } = path.parse(parts.pop() ?? 'image');
  return path.join(ctx.workDir, `${PREVIEW_JPEG_TYPE}-${slug(instanceId)}`, ...parts.map(slug), slug(ext.slice(1)) || 'noext', `${stem}${suffix}`);
}

/** The camera a log line names. */
const cameraOf = (file: MediaFile): string => file.camera ?? file.make ?? 'an unknown camera';

/** A cancel is a throw (the stage counts it as the cancel, not as a failure). */
function checkCancelled(ctx: ExportContext): void {
  if (ctx.cancelled()) throw new Error('preview-jpeg cancelled');
}

/** The file is left alone: the original flows on, no failure, the bar moves by its size. */
function passThrough(file: MediaFile, ctx: ExportContext): undefined {
  ctx.progress(file.size, file.relpath);
  return undefined;
}

/** The turn the preview JPEG at `file` carries in its own EXIF (1-8); undefined when it has none or cannot be read. */
async function ownOrientation(file: string): Promise<number | undefined> {
  try {
    return (await sharp(await readFile(file), { failOn: 'none' }).metadata()).orientation;
  } catch {
    return undefined;
  }
}

/** Writes the preview at `from` to `out` upright by the RAW's `orientation`: copied as it is when it already is, else encoded again. */
async function writeUpright(from: string, out: string, orientation: number | undefined): Promise<void> {
  const turn = UPRIGHT.get(orientation ?? 1);
  const image = await readFile(from);
  if (turn === undefined || (!turn.flop && turn.angle === 0)) {
    await writeFile(out, image);
    return;
  }
  const turned = await sharp(image, { failOn: 'none' })
    .flop(turn.flop)
    .rotate(turn.angle)
    .keepIccProfile()
    .jpeg({ quality: TURNED_QUALITY, chromaSubsampling: '4:4:4' })
    .toBuffer();
  await writeFile(out, turned);
}

/** The JPEG made from a RAW's preview into `out`; false, with `out` not made, when the file passes through. */
async function convertRaw(job: Job, file: MediaFile, out: string, ctx: ExportContext): Promise<boolean> {
  const temp = `${out}.preview`;
  try {
    const found = await largestPreview(file.path, temp, job.deps.previews);
    if (found === undefined) {
      sayOnce(job, ctx, 'none', `${cameraOf(file)}: no embedded JPEG preview in ${file.relpath}; RAW files without one pass through unconverted`);
      return false;
    }
    if (Math.max(found.width, found.height) < job.config.min_long_edge) {
      const edge = `${found.width}x${found.height} (${found.tag})`;
      sayOnce(job, ctx, 'short', `${cameraOf(file)}: the largest embedded preview of ${file.relpath} is ${edge}, under ${job.config.min_long_edge} px on its long edge; such RAW files pass through unconverted`);
      return false;
    }
    checkCancelled(ctx);
    // The RAW's turn wins; a RAW with none leaves the preview's own, if it has one, to apply.
    await writeUpright(temp, out, (await job.deps.orientationOf(file.path)) ?? (await ownOrientation(temp)));
    checkCancelled(ctx);
    await job.deps.exiftoolWrite(out, rawCopyArgs(file.path));
    return true;
  } finally {
    await rm(temp, { force: true });
  }
}

/** The JPEG of a RAW, or undefined when it is left alone. */
async function deriveRaw(job: Job, file: MediaFile, ctx: ExportContext): Promise<MediaFile | undefined> {
  const out = outputPath(file, ctx, job.instanceId, '.jpg');
  await mkdir(path.dirname(out), { recursive: true });
  await rm(out, { force: true });
  let finished = false;
  try {
    finished = await convertRaw(job, file, out, ctx);
  } finally {
    // A cancel or a failure leaves a half-made file; it is never offered to the exporters.
    if (!finished) await rm(out, { force: true });
  }
  if (!finished) return passThrough(file, ctx);
  ctx.progress(file.size, file.relpath);
  return { ...file, path: out, size: (await stat(out)).size, variant: 'jpeg' };
}

/** The relpath of the right eye: the source's folder and stem with `.right.jpg`. */
const rightRelpath = (relpath: string): string => `${relpath.slice(0, relpath.length - path.posix.extname(relpath).length)}.right.jpg`;

/** Writes the right eye `image` to `out` with the left eye's metadata; nothing is left at `out` when that fails. */
async function writeRightEye(job: Job, image: Buffer, left: string, out: string): Promise<void> {
  let finished = false;
  try {
    await writeFile(out, image);
    await job.deps.exiftoolWrite(out, eyeCopyArgs(left));
    finished = true;
  } finally {
    if (!finished) await rm(out, { force: true });
  }
}

/** Writes the left eye `image` to `out`; nothing is left at `out` when that fails or the job is cancelled first. */
async function writeLeftEye(image: Buffer, out: string, ctx: ExportContext): Promise<void> {
  checkCancelled(ctx);
  let finished = false;
  try {
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, image);
    finished = true;
  } finally {
    if (!finished) await rm(out, { force: true });
  }
}

/** The eyes of an MPO: the left as it is, then (with `both_eyes`) the right. */
async function* deriveMpo(job: Job, file: MediaFile, ctx: ExportContext): AsyncGenerator<MediaFile> {
  if (file.size > MPO_MAX_BYTES) throw new Error(`${file.relpath} is too large for an MPO (${file.size} bytes)`);
  const data = await readFile(file.path);
  const [leftSpan, rightSpan] = jpegImages(data);
  if (leftSpan === undefined) {
    sayOnce(job, ctx, 'mpo-none', `${file.relpath} holds no whole JPEG image; it passes through unconverted`);
    passThrough(file, ctx);
    return;
  }
  const left = outputPath(file, ctx, job.instanceId, '.jpg');
  await writeLeftEye(data.subarray(leftSpan.start, leftSpan.end), left, ctx);
  ctx.progress(file.size, file.relpath);
  yield { ...file, path: left, size: leftSpan.end - leftSpan.start, variant: 'jpeg' };
  if (!job.config.both_eyes) return;
  if (rightSpan === undefined) {
    sayOnce(job, ctx, 'mpo-one', `${file.relpath} holds one image only; there is no right eye to add`);
    return;
  }
  checkCancelled(ctx);
  const right = outputPath(file, ctx, job.instanceId, '.right.jpg');
  await rm(right, { force: true });
  await writeRightEye(job, data.subarray(rightSpan.start, rightSpan.end), left, right);
  yield { ...file, path: right, relpath: rightRelpath(file.relpath), size: (await stat(right)).size, variant: 'jpeg-right' };
}

/** The original first, then what is made of it: a failure after the original still leaves the original flowing on. */
async function* transformOne(job: Job, file: MediaFile, ctx: ExportContext): AsyncGenerator<MediaFile> {
  yield file;
  if (ctx.cancelled()) return;
  if (isRaw(file.relpath)) {
    const made = await deriveRaw(job, file, ctx);
    if (made !== undefined) yield made;
  } else if (isMpo(file.relpath)) {
    yield* deriveMpo(job, file, ctx);
  }
}

function makeTransformer(instanceId: string, config: PreviewJpegConfig, deps: PreviewJpegDeps): Transformer {
  const job: Job = { instanceId, config, deps, said: new Set() };
  return {
    async *transform(files, ctx) {
      for (const file of files) yield* transformOne(job, file, ctx);
    },
  };
}

export type PreviewJpegTransformerType = TransformerType<typeof PreviewJpegConfigSchema>;

/** The RAW and MPO transform; `overrides` replace what a unit test cannot have (a RAW with a chosen set of previews). */
export function createPreviewJpegTransformer(overrides: Partial<PreviewJpegDeps> = {}): PreviewJpegTransformerType {
  const deps: PreviewJpegDeps = { ...defaultDeps, ...overrides };
  return {
    pluginKind: 'transformer',
    typeId: PREVIEW_JPEG_TYPE,
    displayName: 'RAW/MPO to JPEG',
    config: PreviewJpegConfigSchema,
    create: (instanceId, config) => makeTransformer(instanceId, config, deps),
  };
}

export const previewJpegTransformer: PreviewJpegTransformerType = createPreviewJpegTransformer();
