import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { ExportContext, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import { getExiftool } from '../dates.ts';
import { renameRetry } from '../fsutil.ts';
import { exclude, STALE_SIZE_TAGS } from './copy-tags.ts';
import { writeTags } from '../exiftool-fmt.ts';
import { createWasmDecoder, decoderKindFor } from './heif-decode.ts';
import type { DecodeNotes, HeifDecoder } from './heif-decode.ts';
import { derivedPath } from './paths.ts';
import { onceKey, sayOnce } from './say-once.ts';
import { runTool } from './tools.ts';

/**
 * The built-in HEIC/HEIF transform (Task 104): a JPEG copy of each phone `.heic`, `.heif` and Canon or Sony `.hif` still.
 * A decoder makes the JPEG and applies the file's rotation and mirror properties itself: on Linux `heif-convert` (Debian's
 * `libheif-examples`), elsewhere the built-in WebAssembly one (`heif-decode.ts`, picked by the platform parameter, never by reading the
 * host here); both are libheif. exiftool then copies the EXIF, XMP and ICC profile across and sets `Orientation` to 1, because the pixels are already
 * upright and the EXIF turn libheif leaves in the JPEG would turn them a second time. 10-bit HDR files (PQ, HLG) are left
 * alone: neither heif-convert nor anything else in the image can tone-map them, and a plain 8-bit copy would look washed
 * out. Which of the two the task chose, and why, is in `docs/operations.md`.
 */

export const HEIF_TYPE = 'heif';

export const HeifConfigSchema = z.object({
  quality: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(90)
    .meta({ title: 'JPEG quality', description: 'From 1 (smallest) to 100 (cleanest). 90 is visually lossless for a phone photo.' }),
});
export type HeifConfig = z.infer<typeof HeifConfigSchema>;

/** The extensions this transform converts; any other file comes back as it is. */
const HEIF_EXTENSIONS: ReadonlySet<string> = new Set(['heic', 'heif', 'hif']);
/** H.273 transfer characteristics of HDR pictures: 16 is PQ (SMPTE ST 2084), 18 is HLG (ARIB STD-B67). */
const HDR_TRANSFERS: ReadonlySet<number> = new Set([16, 18]);
/** What heif-convert writes into the scratch folder: one image `image.jpg`, several `image-1.jpg`, `image-2.jpg` ... */
const SCRATCH_NAME = 'image';
const NUMBERED = /^image-(\d{1,6})\.jpg$/;

export const isHeif = (relpath: string): boolean => HEIF_EXTENSIONS.has(path.posix.extname(relpath).slice(1).toLowerCase());

/** Whether a nclx transfer characteristic (H.273) is an HDR one. */
export const isHdrTransfer = (transfer: number | undefined): boolean => transfer !== undefined && HDR_TRANSFERS.has(transfer);

// --- The arguments ---------------------------------------------------------------------------------------

/** `heif-convert -q <quality> <in> <out>`: the output format comes from the suffix. */
export const heifConvertArgs = (src: string, out: string, quality: number): string[] => ['-q', String(quality), src, out];

/**
 * exiftool's arguments to give the JPEG the source's metadata: everything (EXIF with the capture time, camera and
 * `OffsetTime*`, XMP, maker notes) but the pixel size, and the ICC profile, whatever heif-convert carried over itself; then
 * `Orientation` 1, after the copy so the copy does not bring the source's turn back. The size tags (`ExifImageWidth`/`Height`,
 * `PixelX`/`YDimension`) stay the JPEG's own: a HEIC's are the unrotated grid and the JPEG's pixels are upright (ledger 227).
 * `-overwrite_original` leaves no `_original` file.
 */
export const exiftoolCopyArgs = (src: string): string[] => ['-TagsFromFile', src, '-all:all', ...exclude(STALE_SIZE_TAGS), '-icc_profile', '-Orientation#=1', '-overwrite_original'];

/**
 * Which of the `image:` lines of `heif-info` (the file's top-level images, in the order heif-convert numbers its output
 * files) is the primary one, counted from 1; undefined when none says so.
 */
export function primaryPosition(lines: string[]): number | undefined {
  const images = lines.filter((line) => /^image: /.test(line));
  const at = images.findIndex((line) => /\), primary\s*$/.test(line));
  return at < 0 ? undefined : at + 1;
}

// --- The transformer -------------------------------------------------------------------------------------

/** The things tests replace: exiftool, which a unit test has no real HEIC for, and the decoder. */
export interface HeifDeps {
  /** The worker's exiftool writing `args` to `file`. */
  exiftoolWrite(file: string, args: string[]): Promise<void>;
  /** The numeric transfer characteristic of the file's `nclx` colour description; undefined when it has none. */
  transferOf(file: string): Promise<number | undefined>;
  /** Makes the JPEG: the libheif tools or the built-in decoder, by the platform the transformer was made for. */
  decoder: HeifDecoder;
}

const defaultDeps: Omit<HeifDeps, 'decoder'> = {
  async exiftoolWrite(file, args) {
    await writeTags(file, args);
  },
  async transferOf(file) {
    const tags = (await getExiftool().read(file, { readArgs: ['-n', '-TransferCharacteristics'] })) as unknown as Record<string, unknown>;
    const transfer = tags.TransferCharacteristics;
    return typeof transfer === 'number' ? transfer : undefined;
  },
};

/** What one transformer instance, which lives for one job, shares between its files. */
interface Job {
  instanceId: string;
  config: HeifConfig;
  /** The log lines already said this job. */
  said: Set<string>;
}

/** A tool's stdout lines, for the answers that are read whole (heif-info's listing). */
async function linesOf(tool: string, args: string[], ctx: ExportContext): Promise<string[]> {
  const lines: string[] = [];
  await runTool(tool, args, { ctx, onProgress: (line) => lines.push(line) });
  return lines;
}

/**
 * The JPEG heif-convert made in `scratch`. A file with one image gives `image.jpg`; one with several (a collection)
 * gives `image-1.jpg`, `image-2.jpg` ... and no `image.jpg`: the primary one is taken, found through `heif-info`.
 */
async function chooseImage(notes: DecodeNotes, file: MediaFile, scratch: string, ctx: ExportContext): Promise<string> {
  const names = await readdir(scratch);
  if (names.includes(`${SCRATCH_NAME}.jpg`)) return path.join(scratch, `${SCRATCH_NAME}.jpg`);
  const numbered = names.map((n) => NUMBERED.exec(n)?.[1]).filter((n): n is string => n !== undefined).map(Number).sort((a, b) => a - b);
  if (numbered.length === 0) throw new Error('heif-convert wrote no image');
  const primary = numbered.length > 1 ? primaryPosition(await linesOf('heif-info', [file.path], ctx)) : 1;
  const wanted = primary !== undefined && numbered.includes(primary) ? primary : numbered[0]!;
  // One line per job (ledger 228): a phone's burst of multi-image files would otherwise say it for every file.
  notes.say('images', `${file.relpath} holds ${numbered.length} images; converting the primary one (${wanted}), as for every such file of the job`);
  return path.join(scratch, `${SCRATCH_NAME}-${wanted}.jpg`);
}

/** The libheif tools (Linux): `heif-convert` into a scratch folder, the primary image of it renamed to `out`. */
export const toolsDecoder: HeifDecoder = {
  kind: 'tools',
  async toJpeg(file, out, ctx, notes) {
    const scratch = `${out}.work`;
    await rm(scratch, { recursive: true, force: true });
    await mkdir(scratch, { recursive: true });
    try {
      await runTool('heif-convert', heifConvertArgs(file.path, path.join(scratch, `${SCRATCH_NAME}.jpg`), notes.quality), { ctx });
      await renameRetry(await chooseImage(notes, file, scratch, ctx), out);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
};

/** Decodes `file` into `out` and gives the JPEG its metadata. */
async function convert(job: Job, deps: HeifDeps, file: MediaFile, out: string, ctx: ExportContext): Promise<void> {
  await deps.decoder.toJpeg(file, out, ctx, { quality: job.config.quality, say: (key, line) => sayOnce(job, ctx, onceKey(key), line) });
  await deps.exiftoolWrite(out, exiftoolCopyArgs(file.path));
}

/** The HDR file is left as it is: the original flows on, no failure, one log line per job. */
function passThroughHdr(job: Job, file: MediaFile, ctx: ExportContext): undefined {
  sayOnce(job, ctx, onceKey('hdr'), `10-bit HDR HEIF (PQ or HLG) passes through unconverted, it cannot be tone-mapped to SDR here: ${file.relpath}`);
  ctx.progress(file.size, file.relpath);
  return undefined;
}

/** The JPEG of `file`, or undefined when it is left alone. */
async function derive(job: Job, deps: HeifDeps, file: MediaFile, ctx: ExportContext): Promise<MediaFile | undefined> {
  if (isHdrTransfer(await deps.transferOf(file.path))) return passThroughHdr(job, file, ctx);
  const out = derivedPath(ctx, HEIF_TYPE, job.instanceId, file, '.jpg');
  await mkdir(path.dirname(out), { recursive: true });
  await rm(out, { force: true });
  let finished = false;
  try {
    await convert(job, deps, file, out, ctx);
    finished = true;
  } finally {
    // A cancel or a failure leaves a half-made file; it is never offered to the exporters.
    if (!finished) await rm(out, { force: true });
  }
  ctx.progress(file.size, file.relpath);
  return { ...file, path: out, size: (await stat(out)).size, variant: 'jpeg' };
}

/** The original first, then its JPEG: a failure after the original still leaves the original flowing on. */
async function* transformOne(job: Job, deps: HeifDeps, file: MediaFile, ctx: ExportContext): AsyncGenerator<MediaFile> {
  yield file;
  if (!isHeif(file.relpath) || ctx.cancelled()) return;
  const made = await derive(job, deps, file, ctx);
  if (made !== undefined) yield made;
}

function makeTransformer(instanceId: string, config: HeifConfig, deps: HeifDeps): Transformer {
  const job: Job = { instanceId, config, said: new Set() };
  return {
    async *transform(files, ctx) {
      for (const file of files) yield* transformOne(job, deps, file, ctx);
    },
  };
}

export type HeifTransformerType = TransformerType<typeof HeifConfigSchema>;

/**
 * The HEIC/HEIF transform for `platform` (the real one by default): the libheif tools on Linux, the built-in decoder on Windows and
 * macOS. `overrides` replace what a unit test cannot have (a real HEIC for exiftool, a real decoder).
 */
export function createHeifTransformer(overrides: Partial<HeifDeps> = {}, platform: Platform = currentPlatform()): HeifTransformerType {
  const deps: HeifDeps = { ...defaultDeps, decoder: decoderKindFor(platform) === 'tools' ? toolsDecoder : createWasmDecoder(), ...overrides };
  return {
    pluginKind: 'transformer',
    typeId: HEIF_TYPE,
    displayName: 'HEIC/HEIF to JPEG',
    config: HeifConfigSchema,
    create: (instanceId, config) => makeTransformer(instanceId, config, deps),
  };
}

export const heifTransformer: HeifTransformerType = createHeifTransformer();
