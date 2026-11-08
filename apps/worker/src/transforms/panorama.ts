import { access, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { RAW_EXTENSIONS } from '@aim/core/layout';
import type { ExportContext, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import { getExiftool } from '../dates.ts';
import { messageOf } from '../errors.ts';
import { largestPreview, PREVIEW_TAGS } from '../previews.ts';
import type { ExtractedPreview } from '../previews.ts';
import { extOf, onePerStem, stemKey } from './frames.ts';
import { runTool } from './tools.ts';

/**
 * The built-in panorama (Task 111): one wide picture from a sequence of overlapping shots, made with Hugin's command-line chain:
 * `pto_gen` (a project from the pictures and their EXIF), `cpfind` (control points: the same details found in neighbouring
 * pictures), `cpclean` (drops the wrong ones), `autooptimiser` (positions, projection and size), `pano_modify` (the canvas and the
 * crop to the area every picture covers) and `hugin_executor --stitching` (remaps the pictures and blends them with `enblend`).
 * It is a grouped transform (R538): the stage hands it one sequence per call, the panorama sits on the sequence's first file's row,
 * and with `keep_original` off the pictures it used are dropped for it.
 *
 * Like the HDR merge it takes one picture per stem (R539): the JPEG of a RAW+JPEG pair, else the largest JPEG embedded in the RAW.
 * Unlike it, a sequence Hugin cannot join (too few control points) FAILS: the brief says so, and a panorama that is half a
 * panorama is not worth keeping. A throw before the yields leaves every original flowing on (R570).
 */

export const PANORAMA_TYPE = 'panorama';
export const PANORAMA_VARIANT = 'panorama';

export const PanoramaConfigSchema = z.object({
  quality: z.number().int().min(1).max(100).default(92).meta({ title: 'JPEG quality', description: '1 to 100.' }),
  max_width: z.number().int().min(1000).default(16000).meta({
    title: 'Widest canvas',
    description: 'A panorama whose canvas would be wider is scaled down to this many pixels (the crop to the covered area can make the picture narrower still). A huge canvas can exhaust the memory of the machine.',
  }),
});
export type PanoramaConfig = z.infer<typeof PanoramaConfigSchema>;

/** The pictures `pto_gen` and `enblend` read (vigra decodes these; Hugin reads no RAW). */
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'png', 'tif', 'tiff']);

/**
 * The lines of `cpclean`'s stdout worth quoting when it could not join the pictures ("Skipped step 2 because of unconnected image
 * pairs"; its "Panorama should contain at least 3 control point" goes to stderr, which a run that succeeds does not keep). Its
 * other lines ("Removed 2 control points in step 1") are statistics, not a reason.
 */
const SAID = /unconnected|too few|at least/i;

/** The most each of the first five steps may take: Hugin can search a featureless or a degenerate project for minutes. */
export const STEP_TIMEOUT_MS = 20 * 60 * 1000;
/** The most the stitch may take: remapping and blending a large panorama is the long step. */
export const STITCH_TIMEOUT_MS = 60 * 60 * 1000;
/** The progress bar moves in sixths of the group's bytes, one per step. */
export const STEPS = 6;
/** The fewest control points Hugin's own `cpclean` accepts for a panorama ("Panorama should contain at least 3 control point"). */
const MIN_CONTROL_POINTS = 3;

const isRaw = (relpath: string): boolean => RAW_EXTENSIONS.has(extOf(relpath));

// --- The arguments ---------------------------------------------------------------------------------------

/** `pto_gen`: a project from the pictures in the order given (it reads their lens and orientation from EXIF). */
export const ptoGenArgs = (project: string, images: readonly string[]): string[] => ['-o', project, ...images];

/** `cpfind`: control points between the pictures, whatever their order (the multi-row heuristic). */
export const cpfindArgs = (from: string, to: string): string[] => ['--multirow', '-o', to, from];

/** `cpclean`: drops the control points that disagree with the rest. */
export const cpcleanArgs = (from: string, to: string): string[] => ['-o', to, from];

/** `autooptimiser`: align, photometric optimisation, level the horizon, pick the projection and size. */
export const optimiseArgs = (from: string, to: string): string[] => ['-q', '-a', '-m', '-l', '-s', '-o', to, from];

/** `pano_modify`, first pass: the optimal canvas, a normal panorama, written as a JPEG at the instance's quality. */
export const canvasArgs = (from: string, to: string, config: PanoramaConfig): string[] => [
  '--canvas=AUTO',
  '--output-type=NORMAL',
  '--ldr-file=JPG',
  `--ldr-compression=${config.quality}`,
  '-o',
  to,
  from,
];

/** `pano_modify`, second pass: the crop to the covered area, on the canvas as it is or scaled to `canvas` (`WIDTHxHEIGHT`) when it was too wide. */
export const cropArgs = (from: string, to: string, canvas?: string): string[] => [...(canvas === undefined ? [] : [`--canvas=${canvas}`]), '--crop=AUTO', '-o', to, from];

/** `hugin_executor`: remap and blend into `<prefix>.jpg`. */
export const stitchArgs = (project: string, prefix: string): string[] => ['--stitching', `--prefix=${prefix}`, project];

/**
 * exiftool's arguments to give the panorama the first picture's metadata: everything but the embedded images (they show the
 * picture, not the panorama) and the pixel dimensions. Hugin turns the pictures upright by their EXIF orientation while it remaps
 * them (proven in the Linux lane with a portrait sequence), so the panorama's pixels are upright and the orientation is written
 * as 1: copying the first picture's tag would turn a panorama that is already upright.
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
  '-Orientation#=1',
  '-overwrite_original',
];

/**
 * The tags `pto_gen` needs from a picture cut out of a RAW (it has none of its own): the lens (which gives the field of view) and
 * the orientation (the preview is stored as the sensor saw it). A Canon or Nikon RAW states no 35 mm equivalent (ExifTool computes
 * it from the focal-plane tags), so those three go too: without them `pto_gen` looks the body up by Make and Model in its lens
 * database, and a body it does not know gets a wrong field of view.
 */
export const lensArgs = (raw: string): string[] => [
  '-TagsFromFile',
  raw,
  '-Make',
  '-Model',
  '-LensModel',
  '-FocalLength',
  '-FocalLengthIn35mmFormat',
  '-FocalPlaneXResolution',
  '-FocalPlaneYResolution',
  '-FocalPlaneResolutionUnit',
  '-Orientation',
  '-overwrite_original',
];

// --- Reading the project ---------------------------------------------------------------------------------

/** What a project says about itself that the chain needs between steps. */
export interface ProjectFacts {
  /** The `p` line's canvas, when it has one. */
  canvas?: { width: number; height: number };
  /** How many pictures (`i` lines) the project holds. */
  images: number;
  /** How many control points (`c` lines). */
  controlPoints: number;
  /** The most pictures that are joined (directly or through others) by control points. */
  joined: number;
}

/** The number in a project token such as `w1823` (letter `key`, then digits), or undefined. */
function numberAfter(tokens: readonly string[], key: string): number | undefined {
  const token = tokens.find((t) => t.length > 1 && t.startsWith(key) && /^\d{1,7}$/.test(t.slice(1)));
  return token === undefined ? undefined : Number(token.slice(1));
}

/** The index in `n12` / `N3` (a control point's two pictures), or undefined. */
const indexOf = (token: string | undefined, key: string): number | undefined =>
  token !== undefined && token.startsWith(key) && /^\d{1,6}$/.test(token.slice(1)) ? Number(token.slice(1)) : undefined;

/** The size of the biggest group of pictures that control points join (union-find over the `c` lines). */
function largestJoined(images: number, pairs: ReadonlyArray<readonly [number, number]>): number {
  const parent = Array.from({ length: images }, (_, i) => i);
  const root = (i: number): number => {
    let at = i;
    while (parent[at] !== at) at = parent[at]!;
    return at;
  };
  for (const [a, b] of pairs) if (a < images && b < images) parent[root(a)] = root(b);
  const sizes = new Map<number, number>();
  for (let i = 0; i < images; i++) sizes.set(root(i), (sizes.get(root(i)) ?? 0) + 1);
  return Math.max(0, ...sizes.values());
}

/** Reads the facts from a project file's text (Hugin's `.pto`: one line per picture, control point and the panorama). */
export function readProject(text: string): ProjectFacts {
  let images = 0;
  let canvas: ProjectFacts['canvas'];
  const pairs: Array<readonly [number, number]> = [];
  for (const line of text.split(/\r?\n/)) {
    const tokens = line.split(' ');
    if (tokens[0] === 'i') images++;
    else if (tokens[0] === 'p') {
      const [width, height] = [numberAfter(tokens, 'w'), numberAfter(tokens, 'h')];
      if (width !== undefined && height !== undefined) canvas = { width, height };
    } else if (tokens[0] === 'c') {
      const [a, b] = [indexOf(tokens[1], 'n'), indexOf(tokens[2], 'N')];
      if (a !== undefined && b !== undefined) pairs.push([a, b]);
    }
  }
  return { canvas, images, controlPoints: pairs.length, joined: largestJoined(images, pairs) };
}

/** `WIDTHxHEIGHT` of the canvas scaled to `maxWidth` wide (the aspect kept), or undefined when it is no wider than that. */
export function cappedCanvas(canvas: { width: number; height: number }, maxWidth: number): string | undefined {
  if (canvas.width <= maxWidth) return undefined;
  return `${maxWidth}x${Math.max(1, Math.round((canvas.height * maxWidth) / canvas.width))}`;
}

// --- The transformer -------------------------------------------------------------------------------------

/** The things tests replace: a RAW's embedded preview and the exiftool write. */
export interface PanoramaDeps {
  preview(src: string, dest: string): Promise<ExtractedPreview | undefined>;
  /** The worker's exiftool writing `args` to `file`. */
  exiftoolWrite(file: string, args: string[]): Promise<void>;
}

const defaultDeps: PanoramaDeps = {
  preview: (src, dest) => largestPreview(src, dest),
  async exiftoolWrite(file, args) {
    // A RAW carries tags a JPEG cannot hold: those are warnings that must not fail the panorama.
    await getExiftool().write(file, {}, { writeArgs: args, ignoreMinorErrors: true });
  },
};

/** What one transformer instance, which lives for one job, shares between its sequences. */
interface Job {
  instanceId: string;
  config: PanoramaConfig;
  deps: PanoramaDeps;
}

/** A path segment safe inside the work dir. */
const slug = (text: string): string => text.replaceAll(/[^\w.-]+/g, '_');

/**
 * Where the panorama goes: `<workDir>/panorama-<instance>/<the first file's folders>/<EXT>/<variant or original>/<stem>.panorama.jpg`
 * (R564), the same every run (overwritten). The first file of the sequence names it.
 */
function outputPath(first: MediaFile, ctx: ExportContext, job: Job): string {
  const parts = first.relpath.split('/').filter((p) => p !== '' && p !== '.' && p !== '..');
  const { name: stem, ext } = path.parse(parts.pop() ?? 'image');
  const folder = path.join(ctx.workDir, `${PANORAMA_TYPE}-${slug(job.instanceId)}`, ...parts.map(slug), slug(ext.slice(1)) || 'noext', slug(first.variant ?? '') || 'original');
  return path.join(folder, `${stem}.panorama.jpg`);
}

/** The panorama's relpath: the first file's folder and stem, `.panorama.jpg`. */
const relpathOf = (first: MediaFile): string => `${first.relpath.slice(0, first.relpath.length - path.posix.extname(first.relpath).length)}.panorama.jpg`;

/**
 * Whether a path can be written into a Hugin project: the project holds picture names as `n"<name>"` lines, so a double quote or a
 * line break in a name or a folder (the work folder is named after the first picture) would corrupt it. Spaces and every other
 * character are fine (proven in the Linux lane).
 */
const fitsProject = (file: string): boolean => !/["\r\n]/.test(file);

/** The folder the intermediates live in, beside the output and removed after. */
const scratchOf = (out: string): string => `${out}.work`;

/** One picture of the sequence as a file Hugin reads. */
interface Picture {
  /** The member of the group the pixels come from (R570: the files a panorama yields are the ones it used). */
  member: MediaFile;
  image: string;
  /** Cut out of a RAW (its embedded JPEG) rather than a camera JPEG, PNG or TIFF. */
  fromPreview: boolean;
}

/** The picture of a stem with no JPEG of its own: the largest embedded in its RAW, given the RAW's lens and orientation; undefined when there is none. */
async function previewPicture(job: Job, members: readonly MediaFile[], scratch: string, at: number, ctx: ExportContext): Promise<Picture | undefined> {
  const raw = members.find((f) => f.kind === 'photo' && isRaw(f.relpath));
  if (raw === undefined) return undefined;
  const image = path.join(scratch, `preview-${at}.jpg`);
  if ((await job.deps.preview(raw.path, image)) === undefined) return undefined;
  try {
    await job.deps.exiftoolWrite(image, lensArgs(raw.path));
  } catch (e) {
    ctx.log('warn', `Panorama: the lens and orientation of ${raw.relpath} could not be copied onto its preview, so Hugin may place it wrongly: ${messageOf(e)}`);
  }
  return { member: raw, image, fromPreview: true };
}

/** The sequence's pictures in order, one per stem (R539), or the relpaths of the files that give none. */
async function picturesOf(job: Job, group: readonly MediaFile[], scratch: string, ctx: ExportContext): Promise<{ pictures: Picture[]; unusable: string[] }> {
  const jpegs = new Map(onePerStem(group, IMAGE_EXTENSIONS).map((f) => [stemKey(f.relpath), f]));
  const stems = [...Map.groupBy(group, (f) => stemKey(f.relpath))];
  // One stem after the other: each RAW's extraction runs exiftool, and the pictures keep the sequence's order.
  const found = await stems.reduce<Promise<Array<Picture | string>>>(async (done, [stem, members], at) => {
    const so = await done;
    if (ctx.cancelled()) throw new Error('panorama cancelled');
    const jpeg = jpegs.get(stem);
    const picture = jpeg === undefined ? await previewPicture(job, members, scratch, at, ctx) : { member: jpeg, image: jpeg.path, fromPreview: false };
    return [...so, picture ?? members[0]!.relpath];
  }, Promise.resolve([]));
  return { pictures: found.filter((p) => typeof p !== 'string'), unusable: found.filter((p) => typeof p === 'string') };
}

/** Counts what a sequence has spent against its bytes: the stage counts all its files, so the whole group's size is reported by the end. */
interface Bar {
  total: number;
  reported: number;
  /** What the job shows as the current file: the step, then the first file. */
  current: string;
}

function advance(bar: Bar, ctx: ExportContext, share: number): void {
  const target = Math.min(bar.total, Math.round(bar.total * share));
  if (target <= bar.reported) return;
  ctx.progress(target - bar.reported, bar.current);
  bar.reported = target;
}

/** The sequence stays as it is: the originals flow on, no failure, the reason in the log, the bar moves by the files' size. */
function passThrough(group: readonly MediaFile[], reason: string, bar: Bar, ctx: ExportContext): undefined {
  ctx.log('info', `Panorama: ${group[0]!.relpath} and ${group.length - 1} more are left as they are: ${reason}`);
  advance(bar, ctx, 1);
  return undefined;
}

/** One run of the chain: what it works on and where. */
interface Chain {
  job: Job;
  first: MediaFile;
  scratch: string;
  bar: Bar;
  ctx: ExportContext;
}

/** The project file after step `n` (`pano-<n>.pto`; step 5 has two, `5a` and `5`). */
const projectAfter = (chain: Chain, n: number | string): string => path.join(chain.scratch, `pano-${n}.pto`);

/** What a tool run takes besides its arguments. */
interface ToolOptions {
  timeoutMs?: number;
  /** Each line the tool writes to stdout. */
  onProgress?: (line: string) => void;
}

/** One Hugin tool, run to completion (it throws when the tool fails, is missing, or the job is cancelled). */
const tool = (chain: Chain, name: string, args: string[], opts: ToolOptions = {}): Promise<void> =>
  runTool(name, args, { ctx: chain.ctx, timeoutMs: opts.timeoutMs ?? STEP_TIMEOUT_MS, onProgress: opts.onProgress });

/** Announces step `n` (the job's current-file text), runs `work`, and moves the bar to the end of the step's sixth. */
async function step(chain: Chain, n: number, label: string, work: () => Promise<void>): Promise<void> {
  const { bar, ctx } = chain;
  bar.current = `Step ${n} of ${STEPS} (${label}): ${chain.first.relpath}`;
  ctx.progress(0, bar.current);
  await work();
  advance(bar, ctx, n / STEPS);
}

/**
 * Fails the sequence, in Hugin's words, when the control points do not join all the pictures: the optimiser would place the
 * unjoined ones wherever, and the stitch would be a collage. `said` is what `cpclean` printed about control points.
 */
async function requireJoined(chain: Chain, pictures: number, said: string[]): Promise<void> {
  const facts = readProject(await readFile(projectAfter(chain, 3), 'utf8'));
  if (facts.images === pictures && facts.joined === pictures && facts.controlPoints >= MIN_CONTROL_POINTS) return;
  const hugin = said.at(-1);
  const points = facts.controlPoints === 1 ? '1 control point' : `${facts.controlPoints} control points`;
  const message = `too few control points to join the pictures (${points}, ${facts.joined} of ${pictures} pictures joined)`;
  throw new Error(hugin === undefined ? message : `${message}: ${hugin}`);
}

/**
 * Step 5: the canvas first, then (scaled down to `max_width` when it came out wider) the crop to the area every picture covers. The
 * crop comes after the canvas is final: `--crop=AUTO` on a huge canvas is what exhausts the memory (measured in the Linux lane).
 */
async function frame(chain: Chain): Promise<void> {
  const { job } = chain;
  await tool(chain, 'pano_modify', canvasArgs(projectAfter(chain, 4), projectAfter(chain, '5a'), job.config));
  const { canvas } = readProject(await readFile(projectAfter(chain, '5a'), 'utf8'));
  const capped = canvas === undefined ? undefined : cappedCanvas(canvas, job.config.max_width);
  if (capped !== undefined) chain.ctx.log('info', `Panorama: ${chain.first.relpath}: the canvas would be ${canvas!.width} pixels wide, scaled down to ${capped}`);
  await tool(chain, 'pano_modify', cropArgs(projectAfter(chain, '5a'), projectAfter(chain, 5), capped));
}

/** Runs the six steps over the pictures; the stitched JPEG is left at `<scratch>/pano.jpg`. */
async function runChain(chain: Chain, pictures: readonly Picture[]): Promise<string> {
  const said: string[] = [];
  const guard = (line: string): void => {
    if (SAID.test(line)) said.push(line.trim());
  };
  const project = (n: number | string): string => projectAfter(chain, n);
  const prefix = path.join(chain.scratch, 'pano');
  await step(chain, 1, 'project', () => tool(chain, 'pto_gen', ptoGenArgs(project(1), pictures.map((p) => p.image))));
  await step(chain, 2, 'control points', () => tool(chain, 'cpfind', cpfindArgs(project(1), project(2))));
  await step(chain, 3, 'cleaning control points', async () => {
    await tool(chain, 'cpclean', cpcleanArgs(project(2), project(3)), { onProgress: guard });
    await requireJoined(chain, pictures.length, said);
  });
  await step(chain, 4, 'positions', () => tool(chain, 'autooptimiser', optimiseArgs(project(3), project(4))));
  await step(chain, 5, 'canvas and crop', () => frame(chain));
  await step(chain, 6, 'stitching', () => tool(chain, 'hugin_executor', stitchArgs(project(5), prefix), { timeoutMs: STITCH_TIMEOUT_MS }));
  return `${prefix}.jpg`;
}

/** The log line that records which pictures a panorama used. */
function usedLine(first: MediaFile, pictures: readonly Picture[]): string {
  const previews = pictures.filter((p) => p.fromPreview).length;
  const jpegs = pictures.length - previews;
  const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
  let from = 'camera JPEGs';
  if (previews > 0) from = `${count(jpegs, 'camera JPEG')} and ${count(previews, 'RAW preview')}`;
  return `Panorama: ${first.relpath} from ${pictures.length} pictures (${from})`;
}

/** Copies the first picture's metadata onto the panorama; exiftool failing is a warning, and the good panorama stays without the metadata. */
async function copyMetadata(job: Job, first: MediaFile, out: string, ctx: ExportContext): Promise<void> {
  try {
    await job.deps.exiftoolWrite(out, copyArgs(first.path));
  } catch (e) {
    ctx.log('warn', `Panorama: the metadata of ${first.relpath} could not be copied onto the panorama, which has none of it: ${messageOf(e)}`);
  }
}

/** What a stitch made: the picture, and the members of the group it used (R570). */
interface Stitched {
  file: MediaFile;
  used: MediaFile[];
}

/** Stitches the sequence; undefined when it passes through. A throw fails the sequence (the half-made output and the scratch folder are removed). */
async function derive(job: Job, group: readonly MediaFile[], ctx: ExportContext): Promise<Stitched | undefined> {
  const first = group[0]!;
  const bar: Bar = { total: group.reduce((sum, f) => sum + f.size, 0), reported: 0, current: first.relpath };
  // A RAW+JPEG pair is one picture: fewer than two stems is no sequence.
  if (new Set(group.map((f) => stemKey(f.relpath))).size < 2) return passThrough(group, 'a panorama needs at least two different pictures', bar, ctx);
  const out = outputPath(first, ctx, job);
  const scratch = scratchOf(out);
  if (![...group.map((f) => f.path), out].every(fitsProject)) return passThrough(group, 'a double quote or a line break in a name cannot be written into a Hugin project (panoramas do not support such names)', bar, ctx);
  // The tools skip nothing quietly, but a picture that is gone should fail the sequence with the file's name, not a tool's message.
  await Promise.all(group.map((f) => access(f.path)));
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true });
  await rm(out, { force: true });
  let made = false;
  let used: MediaFile[] = [];
  try {
    const { pictures, unusable } = await picturesOf(job, group, scratch, ctx);
    if (unusable.length > 0) return passThrough(group, `${unusable.join(', ')} gives no picture Hugin reads (a RAW with no embedded JPEG, a video, or a format it cannot decode)`, bar, ctx);
    const stitched = await runChain({ job, first, scratch, bar, ctx }, pictures);
    if (!(await stat(stitched).catch(() => undefined))?.isFile()) throw new Error('hugin_executor wrote no picture');
    await rename(stitched, out);
    await copyMetadata(job, first, out, ctx);
    ctx.log('info', usedLine(first, pictures));
    used = pictures.map((p) => p.member);
    made = true;
  } finally {
    // A cancel or a failure leaves no half-made picture to be offered to the exporters; the intermediates always go.
    await rm(scratch, { recursive: true, force: true });
    if (!made) await rm(out, { force: true });
  }
  advance(bar, ctx, 1);
  const { size } = await stat(out);
  const file: MediaFile = { ...first, path: out, relpath: relpathOf(first), size, kind: 'photo', variant: PANORAMA_VARIANT, taken: first.taken, taken_at: first.taken_at };
  return { file, used };
}

/**
 * What the sequence gives back: the members the stitch used, then the panorama. The stage keeps or drops exactly those by
 * `keep_original` (R570); a member not handed back is left as it is. A throw before that leaves every original flowing on.
 */
async function* transformGroup(job: Job, group: MediaFile[], ctx: ExportContext): AsyncGenerator<MediaFile> {
  if (group.length === 0 || ctx.cancelled()) return;
  const stitched = await derive(job, group, ctx);
  if (stitched === undefined) return;
  yield* stitched.used;
  if (ctx.cancelled()) {
    await rm(stitched.file.path, { force: true });
    return;
  }
  yield stitched.file;
}

function makeTransformer(instanceId: string, config: PanoramaConfig, deps: PanoramaDeps): Transformer {
  const job: Job = { instanceId, config, deps };
  return {
    transform: (files, ctx) => transformGroup(job, files, ctx),
  };
}

export type PanoramaTransformerType = TransformerType<typeof PanoramaConfigSchema>;

/** The panorama; `overrides` replace what a unit test cannot have (a RAW with an embedded preview, exiftool on a stub file). */
export function createPanoramaTransformer(overrides: Partial<PanoramaDeps> = {}): PanoramaTransformerType {
  const deps: PanoramaDeps = { ...defaultDeps, ...overrides };
  return {
    pluginKind: 'transformer',
    typeId: PANORAMA_TYPE,
    displayName: 'Panorama',
    config: PanoramaConfigSchema,
    groups: { by: 'sequence', max_gap_s: 3, min_files: 2 },
    create: (instanceId, config) => makeTransformer(instanceId, config, deps),
  };
}

export const panoramaTransformer: PanoramaTransformerType = createPanoramaTransformer();
