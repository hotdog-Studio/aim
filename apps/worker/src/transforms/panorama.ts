import { readFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ExportContext, MediaFile, ResolvedGroup, Transformer, TransformerType } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { stemKey } from './frames.ts';
import { advance, barOf, copyArgs as mergedCopyArgs, copyMetadata, mergeDeps, mergeInto, passThrough, relpathWith, shotsOf, usedLine, yieldMerge } from './merge-common.ts';
import type { Bar, Labels, MergeDeps, MergeRun, Merged, Shot } from './merge-common.ts';
import { derivedPath } from './paths.ts';
import { runTool, ToolError } from './tools.ts';

/**
 * The built-in panorama (Task 111): one wide picture from a sequence of overlapping shots, made with Hugin's command-line chain:
 * `pto_gen` (a project from the pictures and their EXIF), `cpfind` (control points: the same details found in neighbouring
 * pictures), `cpclean` (drops the wrong ones), `autooptimiser` (positions, projection and size), `pano_modify` (the canvas and the
 * crop to the area every picture covers) and `hugin_executor --stitching` (remaps the pictures and blends them with `enblend`).
 * It is a grouped transform (R538): the stage hands it one sequence per call, the panorama sits on the sequence's first file's row,
 * and with `keep_original` off the pictures it used are dropped for it.
 *
 * Like the HDR merge it takes one picture per stem (R539): the JPEG of a RAW+JPEG pair, else the largest JPEG embedded in the RAW.
 * A sequence that does not form a panorama (too few control points, pictures nothing joins, a canvas or a crop Hugin cannot work
 * out) is not a failure either: its pictures pass through untouched with one warning (R599, the owner's call of 2026-11-08; a burst
 * of ordinary shots must not make every job `partial`). A tool that crashes, runs out of time or fails to stitch still FAILS the
 * sequence, and a throw before the yields leaves every original flowing on (R570).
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

const LABELS: Labels = { label: 'Panorama', noun: 'panorama', unit: 'pictures' };

/**
 * The lines of `cpclean`'s output worth quoting when it could not join the pictures: "Skipped step 2 because of unconnected image
 * pairs" on stdout and "Panorama should contain at least 3 control point" on stderr (`runTool`'s `onStderr` hands it over as it is
 * written, so it is kept although cpclean exits 0; ledger 111). Its other lines ("Removed 2 control points in step 1") are
 * statistics, not a reason.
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
/**
 * The fewest pictures a panorama has, the floor of what the optimised project must still hold: the instance's `group.min_files`
 * (the type's default is 2) counts when it asks for more, never when it asks for less.
 */
const MIN_PICTURES = 2;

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
export const copyArgs = (src: string): string[] => mergedCopyArgs(src, 1);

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
  /** How many control points (`c` lines that join two pictures; line constraints do not count). */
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

/**
 * The two pictures a control point joins, or undefined when the `c` line is no joint: a line constraint (type `t1` and up: vertical,
 * horizontal and the like, which `autooptimiser` or the user adds) has both ends on ONE picture and says nothing about how two
 * pictures overlap, so it counts toward neither the minimum of control points nor the pictures joined. A line without a type is a normal point.
 */
function jointOf(tokens: readonly string[]): readonly [number, number] | undefined {
  const [a, b] = [indexOf(tokens[1], 'n'), indexOf(tokens[2], 'N')];
  if (a === undefined || b === undefined || a === b) return undefined;
  return (numberAfter(tokens, 't') ?? 0) === 0 ? [a, b] : undefined;
}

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
      const pair = jointOf(tokens);
      if (pair !== undefined) pairs.push(pair);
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
export type PanoramaDeps = MergeDeps;

/** What one transformer instance, which lives for one job, shares between its sequences. */
interface Job {
  instanceId: string;
  config: PanoramaConfig;
  deps: PanoramaDeps;
  /** The fewest pictures the optimised project must hold: the instance's `group.min_files`, never below `MIN_PICTURES`. */
  minPictures: number;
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
  /** Each line the tool writes to stderr. */
  onStderr?: (line: string) => void;
}

/** One Hugin tool, run to completion (it throws when the tool fails, is missing, or the job is cancelled). */
const tool = (chain: Chain, name: string, args: string[], opts: ToolOptions = {}): Promise<void> =>
  runTool(name, args, { ctx: chain.ctx, timeoutMs: opts.timeoutMs ?? STEP_TIMEOUT_MS, onProgress: opts.onProgress, onStderr: opts.onStderr });

/** Announces step `n` (the job's current-file text), runs `work`, and moves the bar to the end of the step's sixth. */
async function step(chain: Chain, n: number, label: string, work: () => Promise<void>): Promise<void> {
  const { bar, ctx } = chain;
  bar.current = `Step ${n} of ${STEPS} (${label}): ${chain.first.relpath}`;
  ctx.progress(0, bar.current);
  await work();
  advance(bar, ctx, n / STEPS);
}

/**
 * The pictures do not form a panorama (R599, the owner's call of 2026-11-08): too few control points, pictures that nothing
 * joins, a project the optimiser leaves with a single picture, a canvas or a crop Hugin cannot work out. It is not a tool failure:
 * the sequence passes through untouched with one warning. A tool that crashes, runs out of time or fails to stitch is still a
 * failure.
 */
class NotAPanorama extends Error {}

/** The unfinished sequence is declined: one warning naming the first file and the reason, the bar moved by the group's size. */
function declined(run: MergeRun, reason: string): undefined {
  const { group, bar, ctx } = run;
  ctx.log('warn', `${LABELS.label}: ${group[0]!.relpath} and ${group.length - 1} more are left as they are, they do not form a panorama: ${reason}`);
  advance(bar, ctx, 1);
  return undefined;
}

/**
 * Declines the sequence, in Hugin's words, when the control points do not join all the pictures: the optimiser would place the
 * unjoined ones wherever, and the stitch would be a collage. `said` is what `cpclean` printed about control points.
 */
async function requireJoined(chain: Chain, pictures: number, said: string[]): Promise<void> {
  const facts = readProject(await readFile(projectAfter(chain, 3), 'utf8'));
  if (facts.images === pictures && facts.joined === pictures && facts.controlPoints >= MIN_CONTROL_POINTS) return;
  const hugin = said.at(-1);
  const points = facts.controlPoints === 1 ? '1 control point' : `${facts.controlPoints} control points`;
  const message = `too few control points to join the pictures (${points}, ${facts.joined} of ${pictures} pictures joined)`;
  throw new NotAPanorama(hugin === undefined ? message : `${message}: ${hugin}`);
}

/** Declines the sequence when the optimised project holds fewer pictures than a panorama needs (the instance's `min_files`, at least 2). */
async function requireOptimised(chain: Chain): Promise<void> {
  const { images } = readProject(await readFile(projectAfter(chain, 4), 'utf8'));
  const needed = chain.job.minPictures;
  if (images < needed) throw new NotAPanorama(`only ${images} picture${images === 1 ? ' is' : 's are'} left in the optimised project (a panorama needs at least ${needed})`);
}

/**
 * `pano_modify` (the canvas, then the crop): a non-zero exit means Hugin could not frame these pictures, which is the sequence not
 * being a panorama. A timeout, a crash by a signal and a missing binary are failures, as for every other step.
 */
async function framing(chain: Chain, args: string[]): Promise<void> {
  try {
    await tool(chain, 'pano_modify', args);
  } catch (e) {
    const exited = e instanceof ToolError && e.kind === 'exit' && !chain.ctx.cancelled();
    if (exited) throw new NotAPanorama(e.message, { cause: e });
    throw e;
  }
}

/**
 * Step 5: the canvas first, then (scaled down to `max_width` when it came out wider) the crop to the area every picture covers. The
 * crop comes after the canvas is final: `--crop=AUTO` on a huge canvas is what exhausts the memory (measured in the Linux lane).
 */
async function frame(chain: Chain): Promise<void> {
  const { job } = chain;
  await framing(chain, canvasArgs(projectAfter(chain, 4), projectAfter(chain, '5a'), job.config));
  const { canvas } = readProject(await readFile(projectAfter(chain, '5a'), 'utf8'));
  if (canvas === undefined || canvas.width < 1 || canvas.height < 1) throw new NotAPanorama('Hugin worked out no canvas for the pictures');
  const capped = cappedCanvas(canvas, job.config.max_width);
  if (capped !== undefined) chain.ctx.log('info', `Panorama: ${chain.first.relpath}: the canvas would be ${canvas.width} pixels wide, scaled down to ${capped}`);
  await framing(chain, cropArgs(projectAfter(chain, '5a'), projectAfter(chain, 5), capped));
}

/** Runs the six steps over the pictures; the stitched JPEG is left at `<scratch>/pano.jpg`. */
async function runChain(chain: Chain, pictures: readonly Shot[]): Promise<string> {
  const said: string[] = [];
  const guard = (line: string): void => {
    if (SAID.test(line)) said.push(line.trim());
  };
  const project = (n: number | string): string => projectAfter(chain, n);
  const prefix = path.join(chain.scratch, 'pano');
  await step(chain, 1, 'project', () => tool(chain, 'pto_gen', ptoGenArgs(project(1), pictures.map((p) => p.image))));
  await step(chain, 2, 'control points', () => tool(chain, 'cpfind', cpfindArgs(project(1), project(2))));
  await step(chain, 3, 'cleaning control points', async () => {
    await tool(chain, 'cpclean', cpcleanArgs(project(2), project(3)), { onProgress: guard, onStderr: guard });
    await requireJoined(chain, pictures.length, said);
  });
  await step(chain, 4, 'positions', async () => {
    await tool(chain, 'autooptimiser', optimiseArgs(project(3), project(4)));
    await requireOptimised(chain);
  });
  await step(chain, 5, 'canvas and crop', () => frame(chain));
  await step(chain, 6, 'stitching', () => tool(chain, 'hugin_executor', stitchArgs(project(5), prefix), { timeoutMs: STITCH_TIMEOUT_MS }));
  return `${prefix}.jpg`;
}

/**
 * Whether a path can be written into a Hugin project: the project holds picture names as `n"<name>"` lines, so a double quote or a
 * line break in a name or a folder (the work folder is named after the first picture) would corrupt it. Spaces and every other
 * character are fine (proven in the Linux lane).
 */
const fitsProject = (file: string): boolean => !/["\r\n]/.test(file);

/** Gives a picture cut out of a RAW the RAW's lens and orientation (it has none of its own); exiftool failing is a warning. */
async function lensOnto(job: Job, raw: MediaFile, image: string, ctx: ExportContext): Promise<void> {
  try {
    await job.deps.exiftoolWrite(image, lensArgs(raw.path));
  } catch (e) {
    ctx.log('warn', `Panorama: the lens and orientation of ${raw.relpath} could not be copied onto its preview, so Hugin may place it wrongly: ${messageOf(e)}`);
  }
}

/** Runs the chain over the sequence's pictures into `run.out`; the work `mergeInto` runs in its scratch folder. */
async function stitch(job: Job, run: MergeRun, scratch: string): Promise<MediaFile[] | undefined> {
  const { group, out, bar, ctx } = run;
  const first = group[0]!;
  const { shots, unusable } = await shotsOf({ deps: job.deps, labels: LABELS, ctx, prepare: (raw, image) => lensOnto(job, raw, image, ctx) }, group, scratch);
  if (unusable.length > 0) return passThrough(LABELS, group, `${unusable.join(', ')} gives no picture Hugin reads (a RAW with no embedded JPEG, a video, or a format it cannot decode)`, bar, ctx);
  let stitched: string;
  try {
    stitched = await runChain({ job, first, scratch, bar, ctx }, shots);
  } catch (e) {
    if (e instanceof NotAPanorama) return declined(run, e.message);
    throw e;
  }
  if (!(await stat(stitched).catch(() => undefined))?.isFile()) throw new Error('hugin_executor wrote no picture');
  await rename(stitched, out);
  await copyMetadata(job.deps, LABELS, first, out, ctx, 1);
  ctx.log('info', usedLine(LABELS, first, shots));
  return shots.map((shot) => shot.member);
}

/** Stitches the sequence; undefined when it passes through. A throw fails the sequence (the half-made output and the scratch folder are removed). */
async function derive(job: Job, group: readonly MediaFile[], ctx: ExportContext): Promise<Merged | undefined> {
  const first = group[0]!;
  const bar = barOf(group);
  // A RAW+JPEG pair is one picture: fewer than two stems is no sequence.
  if (new Set(group.map((f) => stemKey(f.relpath))).size < 2) return passThrough(LABELS, group, 'a panorama needs at least two different pictures', bar, ctx);
  // `<workDir>/panorama-<instance>/<folders>/<EXT>/<variant or original>/<stem>.panorama.jpg`, the same every run (overwritten; R564).
  const out = derivedPath(ctx, PANORAMA_TYPE, job.instanceId, first, '.panorama.jpg');
  if (![...group.map((f) => f.path), out].every(fitsProject)) return passThrough(LABELS, group, 'a double quote or a line break in a name cannot be written into a Hugin project (panoramas do not support such names)', bar, ctx);
  const run: MergeRun = { group, out, relpath: relpathWith(first, '.panorama.jpg'), variant: PANORAMA_VARIANT, bar, ctx };
  return mergeInto(run, (scratch) => stitch(job, run, scratch));
}

function makeTransformer(instanceId: string, config: PanoramaConfig, deps: PanoramaDeps, group?: ResolvedGroup): Transformer {
  const job: Job = { instanceId, config, deps, minPictures: Math.max(MIN_PICTURES, group?.min_files ?? MIN_PICTURES) };
  return {
    transform: (files, ctx) => yieldMerge(files, ctx, () => derive(job, files, ctx)),
  };
}

/**
 * The panorama type. Its `create` takes the instance's resolved group settings as a third argument (the stage passes it to a
 * type that takes groups): the instance's `min_files` is also the fewest pictures the optimised project must hold.
 */
export type PanoramaTransformerType = Omit<TransformerType<typeof PanoramaConfigSchema>, 'create'> & {
  create(instanceId: string, config: PanoramaConfig, group?: ResolvedGroup): Transformer;
};

/** The panorama; `overrides` replace what a unit test cannot have (a RAW with an embedded preview, exiftool on a stub file). */
export function createPanoramaTransformer(overrides: Partial<PanoramaDeps> = {}): PanoramaTransformerType {
  const deps = mergeDeps(overrides);
  return {
    pluginKind: 'transformer',
    typeId: PANORAMA_TYPE,
    displayName: 'Panorama',
    config: PanoramaConfigSchema,
    groups: { by: 'sequence', max_gap_s: 3, min_files: 2 },
    create: (instanceId, config, group) => makeTransformer(instanceId, config, deps, group),
  };
}

export const panoramaTransformer: PanoramaTransformerType = createPanoramaTransformer();
