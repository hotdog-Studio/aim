import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import type { ExportContext, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import { writeTags } from '../exiftool-fmt.ts';
import { derivedPath } from './paths.ts';
import { onceKey, sayOnce } from './say-once.ts';

/**
 * The built-in share-copy transform (Task 106): a smaller sRGB JPEG of each photo, upright, with the place taken out, to send
 * to people. sharp does the pixels (the orientation applied, the colours converted to sRGB, the long edge reduced, the JPEG
 * encoded) and writes no metadata of its own but the sRGB profile; exiftool then copies the wanted tags back from the source,
 * `remove_location` leaving the place tags out, and `remove_all_metadata` skipping the copy. It runs on Windows (sharp ships
 * its binaries) as well as in the image. What it keeps and drops is in `docs/operations.md`.
 */

export const SHARE_TYPE = 'share';

export const ShareConfigSchema = z.object({
  long_edge: z
    .number()
    .int()
    .min(320)
    .default(2048)
    .meta({ title: 'Long edge in pixels', description: 'The longer side of the copy; the other side follows. A picture already smaller is not enlarged.' }),
  quality: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(85)
    .meta({ title: 'JPEG quality', description: 'From 1 (smallest) to 100 (cleanest). 85 is a good size for sending.' }),
  remove_location: z
    .boolean()
    .default(true)
    .meta({ title: 'Remove the location', description: 'Leaves out the GPS position and the place names (city, country) of the metadata that is kept.' }),
  remove_all_metadata: z
    .boolean()
    .default(false)
    .meta({
      title: 'Remove all metadata',
      description: 'Off keeps the capture time, the camera and the copyright; on keeps nothing but the sRGB colour profile.',
    }),
});
export type ShareConfig = z.infer<typeof ShareConfigSchema>;

/** The most an image is read whole (sharp is handed a Buffer, never a path: libvips would keep the file open). */
const MAX_BYTES = 1024 ** 3;
/** What other transforms or tools take: a HEIC, a RAW or a 3D photo is not decoded here. */
const HEIF_EXTENSIONS: ReadonlySet<string> = new Set(['heic', 'heif', 'hif']);

/** The extension of what `file` really is on disk: a derived file's relpath carries its source's folders, its path its own name. */
const extNameOf = (file: MediaFile): string => path.posix.extname(file.derivedFrom === undefined ? file.relpath : path.basename(file.path)).slice(1);

/** Whether sharp's reading of a file is one the transform copies: JPEG, PNG, WebP, TIFF and AVIF (a HEIF with AV1; HEVC is a HEIC). */
export function isTakenFormat(meta: { format?: string; compression?: string }): boolean {
  if (meta.format === 'jpeg' || meta.format === 'png' || meta.format === 'webp' || meta.format === 'tiff') return true;
  return meta.format === 'heif' && meta.compression === 'av1';
}

// --- The arguments ---------------------------------------------------------------------------------------

/**
 * Tags that must not be copied from the source, whatever the flags: the profile (the copy has its own sRGB one), the
 * embedded images (a thumbnail of the unscaled, unturned picture) and the pixel size the resize made stale.
 */
const NEVER_COPIED = ['ICC_Profile', 'ThumbnailImage', 'PreviewImage', 'ExifImageWidth', 'ExifImageHeight', 'PixelXDimension', 'PixelYDimension'] as const;

/**
 * The place, by bare tag name so that every group that holds it is covered (exiftool's `-x GROUP:name` does not reach the GPS IFD,
 * and its MWG sync writes a city or country into IPTC and XMP from any of them): the GPS tags (`GPS*`), the city, region,
 * country and sub-location of IPTC and of XMP (`photoshop`, `iptcCore`), IPTC's `ContentLocation*`, and `iptcExt`'s
 * `LocationShown*` and `LocationCreated*`. The maker notes go whole (`MakerNotes`): a bare name does not reach inside the block,
 * and some makers (Panasonic's City, Country, State and Landmark; some phones and drones) record the place there. Proven
 * against the vendored exiftool on a Panasonic maker note (`-x MakerNotes`; `-MakerNotes:all=` also works but warns).
 */
const LOCATION_TAGS = [
  'GPS*',
  'City',
  'State',
  'Province-State',
  'Country',
  'CountryCode',
  'Country-PrimaryLocationName',
  'Country-PrimaryLocationCode',
  'Sub-location',
  'Location*',
  'ContentLocation*',
  'MakerNotes',
] as const;

const exclude = (tags: readonly string[]): string[] => tags.flatMap((tag) => ['-x', tag]);

/**
 * exiftool's arguments to give the copy the source's metadata: everything but the never-copied tags and, with
 * `removeLocation`, the place; then, after the copy so the copy does not bring the source's values back, `Orientation` 1 (the
 * pixels are upright) and `ColorSpace` 1 (they are sRGB). `-overwrite_original` leaves no `_original` file.
 */
export const shareCopyArgs = (src: string, removeLocation: boolean): string[] => [
  '-TagsFromFile',
  src,
  '-all:all',
  ...exclude(NEVER_COPIED),
  ...(removeLocation ? exclude(LOCATION_TAGS) : []),
  '-Orientation#=1',
  '-ColorSpace#=1',
  '-overwrite_original',
];

// --- The transformer -------------------------------------------------------------------------------------

/** The things tests replace: the exiftool write and the file write. */
export interface ShareDeps {
  /** The worker's exiftool writing `args` to `file`. */
  exiftoolWrite(file: string, args: string[]): Promise<void>;
  /** Writes the copy's bytes to `file`. */
  writeFile(file: string, data: Buffer): Promise<void>;
}

const defaultDeps: ShareDeps = {
  writeFile: (file, data) => writeFile(file, data),
  async exiftoolWrite(file, args) {
    // The source may carry tags a JPEG cannot hold (a PNG's or a TIFF's): those are warnings that must not fail the photo.
    await writeTags(file, args);
  },
};

/** What one transformer instance, which lives for one job, shares between its files. */
interface Job {
  instanceId: string;
  config: ShareConfig;
  deps: ShareDeps;
  /** The log lines already said this job. */
  said: Set<string>;
}

/** A cancel is a throw (the stage counts it as the cancel, not as a failure). */
function checkCancelled(ctx: ExportContext): void {
  if (ctx.cancelled()) throw new Error('share cancelled');
}

/** The file is left alone: the original flows on, no failure, the bar moves by its size. */
function passThrough(file: MediaFile, ctx: ExportContext): undefined {
  ctx.progress(file.size, file.relpath);
  return undefined;
}

/** The rule that leaves `file` alone without reading it, as a log key and line; undefined when the file is to be read. */
function unreadRule(file: MediaFile): { key: string; line: string } | undefined {
  const ext = extNameOf(file).toLowerCase();
  if (HEIF_EXTENSIONS.has(ext)) {
    return { key: 'heif', line: `${file.relpath} is a HEIC/HEIF file and is not copied; the HEIC/HEIF transform's JPEG of it is, when the share copy is placed after that transform` };
  }
  if (RAW_EXTENSIONS.has(ext) || ext === 'mpo') {
    return { key: 'raw', line: `${file.relpath} is a RAW or MPO file and is not copied; the RAW/MPO transform's JPEG of it is, when the share copy is placed after that transform` };
  }
  if (file.size > MAX_BYTES) {
    return { key: 'big', line: `${file.relpath} is too large to read whole for a share copy (${file.size} bytes); it passes through` };
  }
  return undefined;
}

/**
 * The share copy of `buf` as JPEG bytes: upright, on white where it was transparent, in sRGB (the embedded profile
 * converted, then an sRGB one embedded), the long edge at most `long_edge`. sharp writes no other metadata. It makes bytes,
 * not a file, so that what fails here is the decoding and nothing else: writing them is the caller's, and a full disk or a
 * permission error there fails the file like any other write.
 */
function renderCopy(buf: Buffer, config: ShareConfig): Promise<Buffer> {
  return sharp(buf, { failOn: 'none' })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize({ width: config.long_edge, height: config.long_edge, fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .withIccProfile('srgb')
    .jpeg({ quality: config.quality, mozjpeg: false })
    .toBuffer();
}

/**
 * The classes sharp's error messages fall into, in the order they are tried: the first whose pattern matches names the reason. A
 * message carries details that differ per file (libjpeg's "Bogus DQT index 15", a size), so the once-line is keyed on the class and
 * a job logs one line per class, with the first file's own message in its text (deferred 19).
 */
const REASON_CLASSES: ReadonlyArray<readonly [string, RegExp]> = [
  ['unsupported', /unsupported/i],
  ['too-large', /exceeds|too large|pixel limit/i],
  ['corrupt', /corrupt|premature|truncated|bogus|invalid/i],
];

/** The short, stable key of a sharp error message: `unsupported`, `too-large`, `corrupt`, else `other`. */
export function reasonKey(message: string): string {
  return REASON_CLASSES.find(([, pattern]) => pattern.test(message))?.[0] ?? 'other';
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What sharp reads `buf` as, or the reason it does not (`why` for the log, `key` for saying it once): a decode error leaves the file alone, it never fails it. */
async function probe(buf: Buffer): Promise<{ taken: true } | { taken: false; why: string; key: string }> {
  try {
    const meta = await sharp(buf, { failOn: 'none' }).metadata();
    if (isTakenFormat(meta)) return { taken: true };
    const compression = meta.compression === undefined ? '' : ` (${meta.compression})`;
    return {
      taken: false,
      why: `it is ${meta.format ?? 'of an unknown format'}${compression}, which share copies do not take`,
      key: `format:${meta.format ?? 'unknown'}${compression}`,
    };
  } catch (error) {
    const message = errorText(error);
    return { taken: false, why: `it is not an image that can be read (${message})`, key: `unreadable:${reasonKey(message)}` };
  }
}

/** The copy's bytes, or undefined, with one log line per class of reason, when sharp cannot decode the picture (the file then passes through). */
async function decodeCopy(job: Job, file: MediaFile, buf: Buffer, ctx: ExportContext): Promise<Buffer | undefined> {
  try {
    return await renderCopy(buf, job.config);
  } catch (error) {
    const why = errorText(error);
    sayOnce(job, ctx, onceKey('decode', reasonKey(why)), `${file.relpath} cannot be decoded for a share copy (${why}); it passes through`);
    return undefined;
  }
}

/** Writes the copy at `out`; false, with `out` not made, when sharp cannot decode the picture. A write that fails throws. */
async function makeCopy(job: Job, file: MediaFile, buf: Buffer, out: string, ctx: ExportContext): Promise<boolean> {
  const jpeg = await decodeCopy(job, file, buf, ctx);
  if (jpeg === undefined) return false;
  await job.deps.writeFile(out, jpeg);
  checkCancelled(ctx);
  if (!job.config.remove_all_metadata) {
    await job.deps.exiftoolWrite(out, shareCopyArgs(file.path, job.config.remove_location));
    checkCancelled(ctx);
  }
  return true;
}

/** The share copy of `file`, or undefined when it is left alone. */
async function derive(job: Job, file: MediaFile, ctx: ExportContext): Promise<MediaFile | undefined> {
  const rule = unreadRule(file);
  if (rule !== undefined) {
    sayOnce(job, ctx, onceKey(rule.key), rule.line);
    return passThrough(file, ctx);
  }
  const buf = await readFile(file.path);
  const probed = await probe(buf);
  if (!probed.taken) {
    sayOnce(job, ctx, onceKey('probe', probed.key), `${file.relpath} is not copied: ${probed.why}`);
    return passThrough(file, ctx);
  }
  const out = derivedPath(ctx, SHARE_TYPE, job.instanceId, file, '.jpg');
  await mkdir(path.dirname(out), { recursive: true });
  await rm(out, { force: true });
  let finished = false;
  try {
    finished = await makeCopy(job, file, buf, out, ctx);
  } finally {
    // A cancel or a failure leaves a half-made file; it is never offered to the exporters.
    if (!finished) await rm(out, { force: true });
  }
  if (!finished) return passThrough(file, ctx);
  ctx.progress(file.size, file.relpath);
  // A copy without its place (the place tags left out, or no metadata at all) is marked, so the metadata stamp's GPX geotag does not put a position back (C4-03, D17).
  const placeless = job.config.remove_location || job.config.remove_all_metadata;
  return { ...file, path: out, size: (await stat(out)).size, variant: 'share', ...(placeless ? { locationRemoved: true as const } : {}) };
}

/** The original first, then its share copy: a failure after the original still leaves the original flowing on. */
async function* transformOne(job: Job, file: MediaFile, ctx: ExportContext): AsyncGenerator<MediaFile> {
  yield file;
  if (file.kind !== 'photo' || ctx.cancelled()) return;
  const made = await derive(job, file, ctx);
  if (made !== undefined) yield made;
}

function makeTransformer(instanceId: string, config: ShareConfig, deps: ShareDeps): Transformer {
  const job: Job = { instanceId, config, deps, said: new Set() };
  return {
    async *transform(files, ctx) {
      for (const file of files) yield* transformOne(job, file, ctx);
    },
  };
}

export type ShareTransformerType = TransformerType<typeof ShareConfigSchema>;

/** The share-copy transform; `overrides` replace the exiftool write a unit test fakes. */
export function createShareTransformer(overrides: Partial<ShareDeps> = {}): ShareTransformerType {
  const deps: ShareDeps = { ...defaultDeps, ...overrides };
  return {
    pluginKind: 'transformer',
    typeId: SHARE_TYPE,
    displayName: 'Share copy',
    config: ShareConfigSchema,
    create: (instanceId, config) => makeTransformer(instanceId, config, deps),
  };
}

export const shareTransformer: ShareTransformerType = createShareTransformer();
