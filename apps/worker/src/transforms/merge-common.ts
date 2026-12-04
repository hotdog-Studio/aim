import { access, mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import type { ExportContext, MediaBracket, MediaFile, Transformer } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { largestPreview, PREVIEW_TAGS } from '../previews.ts';
import type { ExtractedPreview } from '../previews.ts';
import { firstShotSources, isRaw, onePerStem, stemKey } from './frames.ts';
import { STALE_SIZE_TAGS, tagsFromFileArgs } from './copy-tags.ts';
import { writeTags } from '../exiftool-fmt.ts';
import { derivedPath } from './paths.ts';
import { runTool, ToolError } from './tools.ts';

/**
 * What the three transforms that merge a group of pictures into one share (the HDR merge, Task 110; the panorama, Task 111; the
 * focus stack, Task 112): which picture a shot contributes (R539), the progress bar, the pass-through, the scratch folder, the
 * metadata copy and the Hugin align step. Each transform keeps only what differs: its tool arguments, its reasons to pass a group
 * through, and how it names the output.
 */

/** The pictures `align_image_stack`, `enfuse` and Hugin read (vigra decodes these; none of them reads RAW). */
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'png', 'tif', 'tiff']);
/** The most a group may spend aligning before it is given up as an alignment that failed: Hugin can search a featureless scene for minutes. */
export const ALIGN_TIMEOUT_MS = 20 * 60 * 1000;
/**
 * What the first `align_image_stack` run costs per megapixel of a picture and per picture, in milliseconds: the slowest of the runs of
 * Hugin 2022 that ended, measured in the lane image `aim-lane-test:8095cbc608a4` on 2026-11-28 (12 threads, no network; focus `-m` and plain,
 * 3 and 5 frames, 2 runs each). The rate falls as the pictures grow, the tool's start-up being a part of the smallest runs: per MP and frame,
 * 2 MP 251-312 ms (3.1 s for 5 frames), 6 MP 144-193 ms, 12 MP 117-163 ms, 24 MP 124-258 ms (22 s for 5 frames at 24 MP, plain).
 */
export const ALIGN_RATE_MS_PER_MP = 312;
/** How many times slower than the measurement the first run may be (a slow server, a Raspberry Pi, a busy box) before it is cut short. */
export const FIRST_ALIGN_FACTOR = 10;
/** The least the first run is given: a small bracket's few seconds, scaled, would leave no room for the tool's start-up on a busy machine. */
export const FIRST_ALIGN_MIN_MS = 120_000;
/** How much of the job's bytes the alignment and extraction count for; the blend counts the rest. */
export const ALIGN_SHARE = 0.6;

/** What a transform calls itself in the job log: `label` heads each line, `noun` is what it makes, `unit` what it merges. */
export interface Labels {
  /** `HDR merge`, `Focus stack`, `Panorama`. */
  label: string;
  /** `merge`, `stack`, `panorama`. */
  noun: string;
  /** `shots`, `pictures`. */
  unit: string;
}

/**
 * The most the first `align_image_stack` run of `frames` pictures of `megapixels` each is given: `FIRST_ALIGN_FACTOR` times what the measured
 * rate says it costs, at least `FIRST_ALIGN_MIN_MS` and never more than `ALIGN_TIMEOUT_MS`. Hugin 2022's `-m` optimiser can loop without end on
 * some focus brackets and the same frames end in a second with `-t 5`, so a first run that has not ended by then is the hang, not a slow
 * run; if it was a slow run, cutting it short costs only the retry, which aligns too.
 */
export const firstAlignBoundMs = (megapixels: number, frames: number): number =>
  Math.min(ALIGN_TIMEOUT_MS, Math.max(FIRST_ALIGN_MIN_MS, Math.ceil(FIRST_ALIGN_FACTOR * ALIGN_RATE_MS_PER_MP * megapixels * frames)));

/** How much of a picture's start is read to learn its size: a header (a JPEG's markers, a PNG's first chunk) is far inside it. */
export const SIZE_HEADER_BYTES = 8 * 1024 * 1024;

/**
 * The size of the picture at `image` in megapixels, from its header; undefined when sharp cannot read it in the first `SIZE_HEADER_BYTES` of it (which
 * already means "the long bound"). Only that start is read, and its bytes are handed to sharp (as `previews.ts` does): a long focus stack of 16-bit
 * TIFFs is not read whole once more, and sharp opening a path that holds no picture crashed the test worker now and then on Windows.
 */
export async function megapixelsOf(image: string): Promise<number | undefined> {
  try {
    const { width, height } = await sharp(await readStart(image, SIZE_HEADER_BYTES), { failOn: 'none' }).metadata();
    return width !== undefined && height !== undefined && width > 0 && height > 0 ? (width * height) / 1_000_000 : undefined;
  } catch {
    return undefined;
  }
}

/** The first `bytes` of the file at `file` (all of it when it is shorter). */
async function readStart(file: string, bytes: number): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const length = Math.min(bytes, (await handle.stat()).size);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// --- The arguments ---------------------------------------------------------------------------------------

/**
 * `align_image_stack`'s arguments: aligned TIFFs `<prefix>0000.tif`..., cropped to the area every frame covers, 16 control points
 * per grid cell. `magnification` adds `-m` (optimise the field of view of every frame but the first: the change of magnification
 * a focus step causes), which only the focus stack wants.
 *
 * `tolerance` adds `-t 5`, the largest control point error kept (default 3 pixels; Task 198): Hugin 2025.0.1, the build `tools:fetch`
 * unpacks, cannot fit the field of view with the default on the lane's breathing bracket (1.2 % growth per step: "An error occurred during
 * optimization"; 0.6 %: "detection parameters or don't optimize HFOV"), and with 5 it fits it from 0.3 % to 5 % growth with the same 16 points per cell
 * (more points per cell, the first thing tried, fitted it but made the plain bracket's stack less sharp). Debian's Hugin 2022 fits it with the
 * default. That is a fact about a version of the tool, not a platform, so no platform decides it (D115, Task 210): the alignment is run
 * without `-t` first and, when that run does not succeed, once more with it (`alignShots`).
 */
export const alignArgs = (prefix: string, images: readonly string[], magnification = false, tolerance = false): string[] => [
  ...(magnification ? ['-m'] : []),
  '-a',
  prefix,
  '-C',
  '-c',
  '16',
  ...(tolerance ? ['-t', '5'] : []),
  ...images,
];

/**
 * exiftool's arguments to give a merged picture the metadata of its source (the best source of the first shot, R687): everything but
 * the embedded images (they show the frame, not the merge) and the stale pixel sizes (the merge is cropped to the area every frame
 * covers: `STALE_SIZE_TAGS`, R689). `orientation` decides the
 * `Orientation` tag: `'keep'` copies it as it is (align_image_stack and enfuse do not turn the pixels by EXIF, proven in the Linux
 * lane), `1` writes upright (Hugin's remap does turn them, so copying the first picture's tag would turn the panorama twice).
 */
export const copyArgs = (src: string, orientation: 'keep' | 1 = 'keep'): string[] =>
  tagsFromFileArgs(src, { exclude: [...PREVIEW_TAGS, ...STALE_SIZE_TAGS], orientation });

// --- The things tests replace ----------------------------------------------------------------------------

/** The things tests replace: a RAW's embedded preview and the exiftool write, and the bound of one `align_image_stack` run. */
export interface MergeDeps {
  preview(src: string, dest: string): Promise<ExtractedPreview | undefined>;
  /** The worker's exiftool writing `args` to `file`. */
  exiftoolWrite(file: string, args: string[]): Promise<void>;
  /** The size of the picture at `image` in megapixels, or undefined when it cannot be read. */
  megapixels(image: string): Promise<number | undefined>;
  /** The bound of the retry `align_image_stack` run and the most the first run is given (it is cut at its size-scaled bound when that is shorter); the lane suite hands a short one to a tool that may not end; `ALIGN_TIMEOUT_MS` when not given. */
  alignTimeoutMs?: number;
}

const defaultDeps: MergeDeps = {
  preview: (src, dest) => largestPreview(src, dest),
  async exiftoolWrite(file, args) {
    // A RAW carries tags a JPEG or TIFF cannot hold: those are warnings that must not fail the merge.
    await writeTags(file, args);
  },
  megapixels: megapixelsOf,
};

/** The default dependencies with a unit test's `overrides` laid over them. */
export const mergeDeps = (overrides: Partial<MergeDeps> = {}): MergeDeps => ({ ...defaultDeps, ...overrides });

// --- Whether the group is one to merge -------------------------------------------------------------------

/** The group's stems in order, each with its members (a RAW+JPEG pair is one stem). */
export const stemsOf = (group: readonly MediaFile[]): Map<string, MediaFile[]> => Map.groupBy(group, (f) => stemKey(f.relpath));

/** Why a bracket is not a whole one (so passes through): the camera declared more shots than are here, or fewer than two. Undefined when it has every shot it should. */
export function incompleteBracket(group: readonly MediaFile[], stems: number): string | undefined {
  const declared = Math.max(0, ...group.map((f) => f.bracket?.size ?? 0));
  if (declared > stems) return `the camera's bracket has ${declared} shots and ${stems} are here`;
  if (stems < 2) return 'a bracket needs at least two shots';
  return undefined;
}

/** What each kind of bracket is for, so a transform refuses the other's. */
const REFUSED: Readonly<Record<NonNullable<MediaBracket['kind']>, string>> = {
  exposure: 'it is an exposure bracket (for the HDR merge), not a focus bracket',
  focus: 'it is a focus bracket (for the focus stack), not an exposure bracket',
};

/**
 * The reason to pass the group through when its files say they are a bracket of `kind` (the other transform's), else undefined. The
 * groups of a bracket are all of one kind (the makers' tags or none), so one shot says it for the group.
 */
export const refuseKind = (group: readonly MediaFile[], kind: NonNullable<MediaBracket['kind']>): string | undefined => (group.some((f) => f.bracket?.kind === kind) ? REFUSED[kind] : undefined);

// --- The bar and the log ---------------------------------------------------------------------------------

/** Counts what a group has spent against its bytes: the stage counts all its files, so the whole group's size is reported by the end. */
export interface Bar {
  total: number;
  reported: number;
  /** What the job shows as the current file. */
  current: string;
}

export const barOf = (group: readonly MediaFile[]): Bar => ({ total: group.reduce((sum, f) => sum + f.size, 0), reported: 0, current: group[0]!.relpath });

/** Moves the bar to `share` of the group's bytes (never back). */
export function advance(bar: Bar, ctx: ExportContext, share: number): void {
  const target = Math.min(bar.total, Math.round(bar.total * share));
  if (target <= bar.reported) return;
  ctx.progress(target - bar.reported, bar.current);
  bar.reported = target;
}

/** The group stays as it is: the originals flow on, no failure, the reason in the log, the bar moves by the files' size. */
export function passThrough(labels: Labels, group: readonly MediaFile[], reason: string, bar: Bar, ctx: ExportContext): undefined {
  ctx.log('info', `${labels.label}: ${group[0]!.relpath} and ${group.length - 1} more are left as they are: ${reason}`);
  advance(bar, ctx, 1);
  return undefined;
}

// --- The pictures ----------------------------------------------------------------------------------------

/** One shot of the group as a picture the tools read. */
export interface Shot {
  /** The member of the group the pixels come from (R570: the files a merge yields are the ones it used). */
  member: MediaFile;
  /** The picture the tools read: the member itself (a camera JPEG, PNG or TIFF) or a JPEG extracted from its RAW. */
  image: string;
  from: 'jpeg' | 'preview';
}

/** What reading the group's pictures takes besides the group and the scratch folder. */
export interface ShotRun {
  deps: MergeDeps;
  labels: Labels;
  ctx: ExportContext;
  /** Runs on a picture extracted from `raw` before it is used (the panorama gives it the RAW's lens). */
  prepare?: (raw: MediaFile, image: string) => Promise<void>;
}

/** The picture of a stem with no JPEG of its own: the largest embedded in its RAW, extracted into `scratch`; undefined when there is none. */
async function previewShot(run: ShotRun, members: readonly MediaFile[], scratch: string, at: number): Promise<Shot | undefined> {
  const raw = members.find((f) => f.kind === 'photo' && isRaw(f.relpath));
  if (raw === undefined) return undefined;
  const image = path.join(scratch, `preview-${at}.jpg`);
  if ((await run.deps.preview(raw.path, image)) === undefined) return undefined;
  await run.prepare?.(raw, image);
  return { member: raw, image, from: 'preview' };
}

/** The group's shots in order, one per stem (R539, the JPEG preferred), and the relpaths of the files that give no picture. */
export async function shotsOf(run: ShotRun, group: readonly MediaFile[], scratch: string): Promise<{ shots: Shot[]; unusable: string[] }> {
  const jpegs = new Map(onePerStem(group, IMAGE_EXTENSIONS).map((f) => [stemKey(f.relpath), f]));
  // One stem after the other: each RAW's extraction runs exiftool, and the shots keep the group's order.
  const found = await [...stemsOf(group)].reduce<Promise<Array<Shot | string>>>(async (done, [stem, members], at) => {
    const so = await done;
    if (run.ctx.cancelled()) throw new Error(`${run.labels.label} cancelled`);
    const jpeg = jpegs.get(stem);
    const shot: Shot | undefined = jpeg === undefined ? await previewShot(run, members, scratch, at) : { member: jpeg, image: jpeg.path, from: 'jpeg' };
    return [...so, shot ?? members[0]!.relpath];
  }, Promise.resolve([]));
  return { shots: found.filter((s) => typeof s !== 'string'), unusable: found.filter((s) => typeof s === 'string') };
}

/** The log line that records which pictures a merge used. */
export function usedLine(labels: Labels, first: MediaFile, shots: readonly Shot[]): string {
  const previews = shots.filter((s) => s.from === 'preview').length;
  const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const from = previews === 0 ? 'camera JPEGs' : `${count(shots.length - previews, 'camera JPEG')} and ${count(previews, 'RAW preview')}`;
  return `${labels.label}: ${first.relpath} from ${shots.length} ${labels.unit} (${from})`;
}

/**
 * Copies the metadata of `sources` (the first shot's members, best source first, R687) onto the merge: the first one exiftool can
 * read gives it, so a RAW it cannot open falls back to the shot's JPEG, the best metadata available. When none can be copied that is a
 * warning naming the best source, and the good merge stays without the metadata.
 */
export async function copyMetadata(deps: MergeDeps, labels: Labels, sources: readonly MediaFile[], out: string, ctx: ExportContext, orientation: 'keep' | 1 = 'keep'): Promise<void> {
  const [best] = sources;
  let firstFailure: unknown;
  for (const source of sources) {
    try {
      await deps.exiftoolWrite(out, copyArgs(source.path, orientation)); // NOSONAR: the sources are tried in order, the first that copies wins
      if (source !== best) ctx.log('warn', `${labels.label}: the metadata of ${best!.relpath} could not be copied onto the ${labels.noun} (${messageOf(firstFailure)}); that of ${source.relpath} was copied instead`);
      return;
    } catch (e) {
      firstFailure ??= e;
    }
  }
  if (best !== undefined) ctx.log('warn', `${labels.label}: the metadata of ${best.relpath} could not be copied onto the ${labels.noun}, which has none of it: ${messageOf(firstFailure)}`);
}

// --- The tools -------------------------------------------------------------------------------------------

/** A tool that ran and failed (or ran out of time) gives its own message; a missing binary or any other error is undefined: that fails the group. */
export function toolSaid(error: unknown): string | undefined {
  if (!(error instanceof ToolError)) return undefined;
  return error.kind === 'exit' || error.kind === 'timeout' ? error.message : undefined;
}

/** What the align-and-blend transforms differ in: their names and the two tools' arguments. */
export interface FuseSpec {
  labels: Labels;
  deps: MergeDeps;
  /** `align_image_stack`'s arguments for the pictures; `retry` is the second run, after the first did not succeed, which adds `-t 5` (D115). */
  align(prefix: string, images: readonly string[], retry: boolean): string[];
  /** `enfuse`'s arguments for the aligned TIFFs and the output. */
  enfuse(aligned: readonly string[], out: string): string[];
}

/** What one align-and-blend run works on. */
export interface FuseRun {
  first: MediaFile;
  /** The files the merge's metadata is copied from, the first shot's members, best source first (R687). */
  sources: readonly MediaFile[];
  shots: readonly Shot[];
  out: string;
  scratch: string;
  bar: Bar;
  ctx: ExportContext;
}

/** What a run of `align_image_stack` that did not succeed said (a cancel and a missing tool are thrown, not returned). */
interface AlignFailure {
  said: string;
  timedOut: boolean;
}

/** The aligned TIFFs of a run in order, or why it did not succeed. */
type AlignResult = { aligned: string[] } | AlignFailure;

/**
 * One run of `align_image_stack` under `timeoutMs`, with the extra argument when `retry`: the aligned TIFFs in order, or what the run said when it did not
 * succeed: a non-zero exit, a timeout, an exit 0 that wrote too few pictures. A cancel (`runTool` decides it by the job's `cancelled()`, and
 * starts no child when it is already set) and a missing tool throw. A timeout is told from a cancel by how the run ended (the runner's
 * kind), never by how long it took.
 */
async function alignOnce(spec: FuseSpec, run: FuseRun, retry: boolean, timeoutMs: number): Promise<AlignResult> {
  const { shots, scratch, ctx } = run;
  try {
    await runTool('align_image_stack', spec.align(path.join(scratch, 'aligned-'), shots.map((s) => s.image), retry), { ctx, timeoutMs });
  } catch (e) {
    const said = ctx.cancelled() ? undefined : toolSaid(e);
    if (said === undefined) throw e;
    return { said, timedOut: e instanceof ToolError && e.kind === 'timeout' };
  }
  const aligned = (await readdir(scratch)).filter((name) => /^aligned-\d{4}\.tif$/.test(name)).sort((a, b) => a.localeCompare(b));
  if (aligned.length !== shots.length) return { said: `align_image_stack wrote ${aligned.length} aligned pictures for ${shots.length}`, timedOut: false };
  return { aligned: aligned.map((name) => path.join(scratch, name)) };
}

/** A run's pictures and temporary files, gone: the second run must not be counted with what the first one left. */
async function clearAligned(scratch: string): Promise<void> {
  const left = (await readdir(scratch)).filter((name) => name.startsWith('aligned-'));
  // Retried: on Windows a scanner may hold a just-written picture for a moment (EBUSY, EPERM), and the alignment is about to run a second time.
  await Promise.all(left.map((name) => rm(path.join(scratch, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
}

/**
 * The time the first alignment run of `shots` is given, from the size of their pictures (`firstAlignBoundMs`), with the picture size it
 * was scaled by; undefined, so the first run keeps the long bound, when the size of any picture cannot be read. The pictures are read one
 * at a time (each read holds the start of the file) and the first one that cannot be read ends the reading: it already decides the long bound.
 */
async function firstAlignBound(deps: MergeDeps, shots: readonly Shot[]): Promise<{ ms: number; megapixels: number } | undefined> {
  let megapixels = 0;
  for (const shot of shots) {
    const size = await deps.megapixels(shot.image); // NOSONAR: one picture at a time keeps a long bracket's bytes from being held together
    const readable = size !== undefined && Number.isFinite(size) && size > 0;
    if (!readable) return undefined;
    megapixels = Math.max(megapixels, size);
  }
  return megapixels > 0 ? { ms: firstAlignBoundMs(megapixels, shots.length), megapixels } : undefined;
}

/**
 * Runs `align_image_stack` for every transform that aligns (D115, D125, Task 210): the old way first, under a bound scaled to the
 * pictures (`firstAlignBoundMs`, said once in the job log before the run), and, when that run did not succeed (it failed, ran out of
 * its time, or exited 0 with too few pictures; D125 says every alignment is retried like this), once more with `-t 5` under the long
 * bound (`ALIGN_TIMEOUT_MS`, or the bound the dependencies give, which also caps the first run), on a scratch folder cleared of what the first run left; a line in the job log says the second run is about
 * to start, because it may take far longer than the first. A cancel stops the job as it always did and starts no second run; nor does a
 * missing tool. The aligned TIFFs in order, or what the tool said: with both runs unsuccessful that is the first outcome with the
 * retry's after it.
 */
async function alignShots(spec: FuseSpec, run: FuseRun): Promise<{ aligned: string[] } | { said: string }> {
  const limit = spec.deps.alignTimeoutMs ?? ALIGN_TIMEOUT_MS;
  const bound = await firstAlignBound(spec.deps, run.shots);
  const firstMs = Math.min(bound?.ms ?? limit, limit);
  if (bound !== undefined) {
    const { label, unit } = spec.labels;
    run.ctx.log('info', `${label}: aligning ${run.shots.length} ${unit} of up to ${Number(bound.megapixels.toFixed(1))} MP; the first run is given ${Math.ceil(firstMs / 1000)} s`);
  }
  const first = await alignOnce(spec, run, false, firstMs);
  if ('aligned' in first) return first;
  run.ctx.log('info', `${spec.labels.label}: ${first.said}; running the alignment once more with -t 5`);
  await clearAligned(run.scratch);
  const second = await alignOnce(spec, run, true, limit);
  if ('aligned' in second) {
    run.ctx.log('info', `${spec.labels.label}: ${first.said}; the alignment was retried with -t 5, which worked`);
    return second;
  }
  return { said: `${first.said}; the retry with -t 5 ${second.timedOut ? 'timed out' : 'failed'} too (${second.said})` };
}

/** Aligns and blends the shots into `run.out`; the reason when they cannot be aligned (nothing is left at `out`), undefined when it is done. */
export async function fuse(spec: FuseSpec, run: FuseRun): Promise<string | undefined> {
  const { first, sources, shots, out, bar, ctx } = run;
  const result = await alignShots(spec, run);
  if ('said' in result) return result.said;
  advance(bar, ctx, ALIGN_SHARE);
  await runTool('enfuse', spec.enfuse(result.aligned, out), { ctx });
  if (!(await stat(out).catch(() => undefined))?.isFile()) throw new Error('enfuse wrote no picture');
  await copyMetadata(spec.deps, spec.labels, sources, out, ctx);
  ctx.log('info', usedLine(spec.labels, first, shots));
  return undefined;
}

// --- The output ------------------------------------------------------------------------------------------

/** What a merge made: the picture, and the members of the group it used (R570). */
export interface Merged {
  file: MediaFile;
  used: MediaFile[];
}

/** The first file's relpath with its extension swapped for `suffix` (`.hdr.jpg`): the exporters and layouts name the merge by this. */
export const relpathWith = (first: MediaFile, suffix: string): string => `${first.relpath.slice(0, first.relpath.length - path.posix.extname(first.relpath).length)}${suffix}`;

/** What making the output takes. */
export interface MergeRun {
  group: readonly MediaFile[];
  /** Where the merge goes (`derivedPath`) and the relpath and variant it carries. */
  out: string;
  relpath: string;
  variant: string;
  bar: Bar;
  ctx: ExportContext;
}

/**
 * Makes the output: checks every member is still there (the tools skip nothing quietly, but a frame that is gone should fail the group with the
 * file's name, not a tool's message), gives `work` a fresh scratch folder `<out>.work` (removed in `finally`), and builds the merged
 * file on the group's first file once `work` returns the members it used. `work` returns undefined when the group passes through: then
 * nothing is left at `out`. A cancel or a failure also leaves no half-made picture to be offered to the exporters.
 */
export async function mergeInto(run: MergeRun, work: (scratch: string) => Promise<MediaFile[] | undefined>): Promise<Merged | undefined> {
  const { group, out, bar, ctx } = run;
  const first = group[0]!;
  await Promise.all(group.map((f) => access(f.path)));
  const scratch = `${out}.work`;
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true });
  await rm(out, { force: true });
  let used: MediaFile[] | undefined;
  try {
    used = await work(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
    if (used === undefined) await rm(out, { force: true });
  }
  if (used === undefined) return undefined;
  advance(bar, ctx, 1);
  const { size } = await stat(out);
  return { file: { ...first, path: out, relpath: run.relpath, size, kind: 'photo', variant: run.variant, taken: first.taken, taken_at: first.taken_at }, used };
}

/**
 * What the group gives back: the members the merge used (the JPEG of a RAW+JPEG pair, the RAW whose preview was taken), then the
 * merge. The stage keeps or drops exactly those by `keep_original` (R570): a member not handed back (the RAW beside a used JPEG, a
 * group that passes through) is left as it is. A throw before that leaves every original flowing on.
 */
export async function* yieldMerge(group: readonly MediaFile[], ctx: ExportContext, derive: () => Promise<Merged | undefined>): AsyncGenerator<MediaFile> {
  if (group.length === 0 || ctx.cancelled()) return;
  const merged = await derive();
  if (merged === undefined) return;
  yield* merged.used;
  if (ctx.cancelled()) {
    await rm(merged.file.path, { force: true });
    return;
  }
  yield merged.file;
}

// --- The align-and-blend transforms ----------------------------------------------------------------------

/** One instance of the HDR merge or the focus stack for one job: the spec of its tools plus how it names and refuses. */
export interface FuseJob extends FuseSpec {
  /** The type's id (the work dir's first folder) and the instance's. */
  typeId: string;
  instanceId: string;
  /** The merged file's variant and its name after the stem (`.hdr.jpg`). */
  variant: string;
  suffix: string;
  /** Why the group passes through (beyond the shared checks), or undefined. */
  refusal(group: readonly MediaFile[]): string | undefined;
}

/** Aligns and blends the group's shots; the work `mergeInto` runs in its scratch folder. */
async function blend(job: FuseJob, run: MergeRun, scratch: string): Promise<MediaFile[] | undefined> {
  const { group, out, bar, ctx } = run;
  const { shots, unusable } = await shotsOf({ deps: job.deps, labels: job.labels, ctx }, group, scratch);
  if (unusable.length > 0) return passThrough(job.labels, group, `${unusable.join(', ')} gives no picture the tools read (a RAW with no embedded JPEG, or a format they cannot decode)`, bar, ctx);
  const refused = await fuse(job, { first: group[0]!, sources: firstShotSources(group), shots, out, scratch, bar, ctx });
  if (refused !== undefined) return passThrough(job.labels, group, refused, bar, ctx);
  return shots.map((shot) => shot.member);
}

/** The merge of the group and the members it used, or undefined when the group passes through. */
export async function deriveFused(job: FuseJob, group: readonly MediaFile[], ctx: ExportContext): Promise<Merged | undefined> {
  const first = group[0]!;
  const bar = barOf(group);
  const reason = incompleteBracket(group, stemsOf(group).size) ?? job.refusal(group);
  if (reason !== undefined) return passThrough(job.labels, group, reason, bar, ctx);
  // The same every run (overwritten), apart per instance, folder, source extension and variant (R564).
  const out = derivedPath(ctx, job.typeId, job.instanceId, first, job.suffix);
  const run: MergeRun = { group, out, relpath: relpathWith(first, job.suffix), variant: job.variant, bar, ctx };
  return await mergeInto(run, (scratch) => blend(job, run, scratch));
}

/** The transformer of a job: one group per call. */
export const fusedTransformer = (job: FuseJob): Transformer => ({ transform: (files, ctx) => yieldMerge(files, ctx, () => deriveFused(job, files, ctx)) });
