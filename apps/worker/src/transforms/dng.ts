import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ExportContext, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import { getExiftool } from '../dates.ts';
import { PREVIEW_TAGS } from '../previews.ts';
import { exclude } from './copy-tags.ts';
import { runTool, ToolError } from './tools.ts';
import { derivedPath } from './paths.ts';
import { onceKey, sayOnce } from './say-once.ts';

/**
 * The built-in DNG conversion (Task 108): an Adobe DNG copy of each camera RAW, made by `dnglab convert` (a static Rust
 * binary the image downloads at a pinned release and SHA-256, R541). The camera's own file is the original and flows on
 * as it is; whether it is kept after the import is the instance's `keep_original`, and turning that off discards it
 * (docs/operations.md says so plainly). A camera dnglab has no decoder for is not a failure: the original goes on alone
 * and dnglab's own message is in the job log. Once dnglab has run, the DNG carries every tag of the original (the capture time, the
 * camera's make and model as it spelt them, the lens, the exposure, the maker notes) except the original's embedded images (its
 * previews and thumbnails), so every tool sees one camera; dnglab's own DNG tags (`UniqueCameraModel`, `DNGVersion`, …) stay.
 */

export const DNG_TYPE = 'dng';

export const DngConfigSchema = z.object({
  compression: z
    .enum(['lossless', 'none'])
    .default('lossless')
    .meta({ title: 'Compression', description: 'Lossless (smaller, exactly the same pixels) or none (largest, the fastest to open).' }),
  embed_original: z
    .boolean()
    .default(false)
    .meta({
      title: 'Embed the original RAW',
      description: 'Store the camera\'s own file inside each DNG. Roughly doubles its size; it lets Adobe\'s converter extract the original later.',
    }),
  preview: z.boolean().default(true).meta({ title: 'Include a preview', description: 'Put a JPEG preview in the DNG for viewers that do not decode RAW.' }),
});
export type DngConfig = z.infer<typeof DngConfigSchema>;

/** The RAW extensions this transform converts: every camera format AIM knows but DNG itself, which passes through. */
const DNG_INPUTS: ReadonlySet<string> = new Set([...RAW_EXTENSIONS].filter((ext) => ext !== 'dng'));

export const isDngInput = (relpath: string): boolean => DNG_INPUTS.has(path.posix.extname(relpath).slice(1).toLowerCase());

// --- The arguments ---------------------------------------------------------------------------------------

/**
 * `dnglab convert` with the instance's options: `--compression lossless|uncompressed` (the setting says `none`),
 * `--embed-raw` and `--dng-preview` as the words `true` or `false` (dnglab embeds the RAW by default, AIM does not).
 */
export const dnglabArgs = (src: string, out: string, config: DngConfig): string[] => [
  'convert',
  '--compression',
  config.compression === 'none' ? 'uncompressed' : 'lossless',
  '--embed-raw',
  String(config.embed_original),
  '--dng-preview',
  String(config.preview),
  src,
  out,
];

// --- dnglab's refusal ------------------------------------------------------------------------------------

/** dnglab's words for a camera it has no decoder for, ending with the model and make it found (bounded: S5852). */
const NO_DECODER = /No decoder found[^\n]{0,200}/;
/** dnglab's exit code for a file it could not convert: a refusal and any conversion error alike. */
const EXIT_UNCONVERTIBLE = 7;

/**
 * What dnglab said when it refused the camera, or undefined when the failure is anything else (a missing binary, a missing
 * file, a crash, a damaged file of a camera it knows). For a camera with no decoder dnglab exits 7 and prints
 * `No decoder found, model 'X', make: 'Y', mode: ''` on stderr. Exit 7 alone is not enough: dnglab puts `Unsupported file:`
 * in front of any conversion error, so a refusal is exit 7 AND `No decoder found` in the stderr tail; everything else fails the
 * file. Both are read from the `ToolError`'s own fields (`kind`, `code`, `stderr`, ledger 313), not from its sentence or its cause.
 */
export function unsupportedMessage(error: unknown): string | undefined {
  if (!(error instanceof ToolError) || error.kind !== 'exit' || error.code !== EXIT_UNCONVERTIBLE) return undefined;
  const found = NO_DECODER.exec(error.stderr);
  return found === null ? undefined : found[0].trim();
}

// --- The transformer -------------------------------------------------------------------------------------

/** What one transformer instance, which lives for one job, shares between its files. */
interface Job {
  instanceId: string;
  config: DngConfig;
  /** The log lines already said this job. */
  said: Set<string>;
}

/** The file stays as it is: the original flows on, no failure, dnglab's message in the log (once per job and per message, so each refused camera is named once). */
function passThrough(job: Job, file: MediaFile, said: string, ctx: ExportContext): undefined {
  sayOnce(job, ctx, onceKey('unsupported', said), `dnglab cannot convert ${file.relpath}, the original goes on unconverted: ${said}`);
  ctx.progress(file.size, file.relpath);
  return undefined;
}

/** Runs dnglab into `out`: undefined when it ran, or its message when it refused the camera. A cancel or any other failure throws. */
async function convert(job: Job, file: MediaFile, out: string, ctx: ExportContext): Promise<string | undefined> {
  try {
    await runTool('dnglab', dnglabArgs(file.path, out, job.config), { ctx });
  } catch (e) {
    const said = ctx.cancelled() ? undefined : unsupportedMessage(e);
    if (said === undefined) throw e;
    return said;
  }
  return undefined;
}

// --- The original's metadata ----------------------------------------------------------------------------

/**
 * Copies every tag of the original into the DNG, but not its embedded images (`PREVIEW_TAGS`: the preview, the thumbnail, the
 * full-size JPEG; R685): `exiftool -TagsFromFile <original> -all:all -x <each image tag>`. The DNG's preview is the instance's own
 * setting (dnglab makes it, or does not), and the RAW's JPEGs would only make the DNG larger; the maker notes stay. The original
 * is the source of truth for the picture's metadata (the capture time, the camera's make and model as the camera spelt them, the
 * lens, the exposure, the position), whereas dnglab writes `Make` and `Model` from its own camera table (`Sony` for a file that says
 * `SONY`) and carries only what it understands. exiftool itself refuses the tags that are unsafe or structural to copy, and the
 * DNG's own tags (`UniqueCameraModel`, `DNGVersion`, the colour matrices) stay, since the original holds none of them. A failure is
 * one `warn` line, not a failure of the file: the conversion is worth more than the tags. A cancel stops here as it does in dnglab
 * (the caller removes the output).
 */
async function copyMetadata(file: MediaFile, out: string, ctx: ExportContext): Promise<void> {
  if (ctx.cancelled()) throw new Error('dng cancelled');
  try {
    const args = ['-TagsFromFile', file.path, '-all:all', ...exclude(PREVIEW_TAGS), '-overwrite_original'];
    await getExiftool().write(out, {}, { writeArgs: args, ignoreMinorErrors: true });
  } catch (e) {
    if (ctx.cancelled()) throw new Error('dng cancelled', { cause: e });
    const reason = e instanceof Error ? e.message : String(e);
    ctx.log('warn', `the DNG of ${file.relpath} keeps dnglab's tags, the original's could not be copied: ${reason}`);
  }
}

/** The DNG of `file`, or undefined when dnglab does not know the camera. */
async function derive(job: Job, file: MediaFile, ctx: ExportContext): Promise<MediaFile | undefined> {
  const out = derivedPath(ctx, DNG_TYPE, job.instanceId, file, '.dng');
  await mkdir(path.dirname(out), { recursive: true });
  await rm(out, { force: true });
  let kept = false;
  try {
    const refused = await convert(job, file, out, ctx);
    if (refused !== undefined) return passThrough(job, file, refused, ctx);
    if (!(await stat(out).catch(() => undefined))?.isFile()) throw new Error('dnglab wrote no DNG');
    await copyMetadata(file, out, ctx);
    kept = true;
  } finally {
    // A cancel, a refusal or a failure leaves nothing (or a half-made file) that must never be offered to the exporters.
    if (!kept) await rm(out, { force: true });
  }
  ctx.progress(file.size, file.relpath);
  return { ...file, path: out, size: (await stat(out)).size, variant: 'dng' };
}

/** The original first, then its DNG: a failure after the original still leaves the original flowing on. */
async function* transformOne(job: Job, file: MediaFile, ctx: ExportContext): AsyncGenerator<MediaFile> {
  yield file;
  if (!isDngInput(file.relpath) || ctx.cancelled()) return;
  const made = await derive(job, file, ctx);
  if (made !== undefined) yield made;
}

function makeTransformer(instanceId: string, config: DngConfig): Transformer {
  const job: Job = { instanceId, config, said: new Set() };
  return {
    async *transform(files, ctx) {
      for (const file of files) yield* transformOne(job, file, ctx);
    },
  };
}

export type DngTransformerType = TransformerType<typeof DngConfigSchema>;

export const dngTransformer: DngTransformerType = {
  pluginKind: 'transformer',
  typeId: DNG_TYPE,
  displayName: 'DNG conversion',
  config: DngConfigSchema,
  create: (instanceId, config) => makeTransformer(instanceId, config),
};
