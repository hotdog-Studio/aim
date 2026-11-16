import { constants } from 'node:fs';
import { access, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ExportContext, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { wallClockFromIso } from '@aim/core/layout';
import { instantOf } from '../exporters/immich.ts';
import { bestSourceOf, onePerStem, stemKey } from './frames.ts';
import { bytesReporter, ffmpegLines, runTool } from './tools.ts';
import { derivedPath } from './paths.ts';
import { onceKey, sayOnce } from './say-once.ts';

/**
 * The built-in timelapse (Task 109): one H.264 MP4 from a run of interval shots, made by ffmpeg's concat demuxer. It is the first
 * grouped transform (R538): the stage hands it one group of consecutive shots per call, the merged file sits on the group's first
 * file's row, and with `keep_original` off the frames it uses (and no other file of the run) are dropped for it. The group's gap is automatic (1.5 times the median
 * interval the card shows) unless the instance sets one, and a group needs 24 files (`min_files`, the type's default).
 *
 * Frames are the group's JPEG, PNG, TIFF, BMP or WebP files, one per stem (the JPEG of a RAW+JPEG pair); a RAW with no such
 * sibling is not a frame (ffmpeg cannot decode RAW). Frames are taken to be one size (one camera, one orientation).
 */

export const TIMELAPSE_TYPE = 'timelapse';
export const TIMELAPSE_VARIANT = 'timelapse';

export const TimelapseConfigSchema = z.object({
  fps: z.number().int().min(1).max(120).default(24).meta({ title: 'Frame rate', description: 'Frames per second of the video: 24 turns a shot every 10 seconds into one second of video per 240 s.' }),
  max_height: z.number().int().min(240).default(2160).meta({ title: 'Largest height', description: 'Frames taller than this are scaled down (never up) to it; 2160 is 4K.' }),
  min_frames: z.number().int().min(2).default(24).meta({
    title: 'Fewest frames',
    description: 'A run with fewer decodable frames is left as it is. The group settings\' "Fewest files" decides first whether a run is a group at all; the larger of the two wins.',
  }),
});
export type TimelapseConfig = z.infer<typeof TimelapseConfigSchema>;

/** The formats ffmpeg decodes as a frame. */
const FRAME_EXTENSIONS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'png', 'tif', 'tiff', 'bmp', 'webp']);

/** The group's frames in order: photos ffmpeg can decode, one per stem (the JPEG of a RAW+JPEG pair; the helper is `frames.ts`'s, shared with the HDR merge). */
export const framesOf = (files: readonly MediaFile[]): MediaFile[] => onePerStem(files, FRAME_EXTENSIONS);

// --- The arguments ---------------------------------------------------------------------------------------

/** `'a path'` for a concat list: a single quote inside is closed, escaped and reopened; a backslash is literal inside quotes. */
const quoted = (file: string): string => "'" + file.replaceAll("'", String.raw`'\''`) + "'";

/** ffmpeg reads the concat list line by line, so a line break in a path would split its entry and the rest be read as a directive (C4-06). */
const LINE_BREAK = /[\r\n]/;

/** The path as ffmpeg's list wants it: forward slashes on Windows (the list's quotes make a backslash literal, and a drive letter's colon is no problem to the demuxer). */
const listed = (file: string, platform: Platform): string => (platform === 'win32' ? file.replaceAll('\\', '/') : file);

/**
 * The concat list: every frame shown for one frame period, so a constant `-r` finds exactly one video frame per entry (proven with
 * Debian's ffmpeg 5.1: 30 entries give 30 frames; repeating the last entry would add a 31st).
 */
export function concatList(frames: readonly string[], fps: number, platform: Platform = currentPlatform()): string {
  const lines = ['ffconcat version 1.0'];
  for (const frame of frames) lines.push(`file ${quoted(listed(frame, platform))}`, `duration ${(1 / fps).toFixed(6)}`);
  return `${lines.join('\n')}\n`;
}

/** The scale filter: never taller than `maxHeight`, an even width and height (yuv420p needs both), the aspect kept. */
export const scaleFilter = (maxHeight: number): string => String.raw`scale=-2:trunc(min(ih\,${maxHeight})/2)*2`;

/** What the container says about the shot (R688): when the first frame was taken and by which camera. */
export interface ContainerTags {
  creation_time?: string;
  make?: string;
  model?: string;
}

/**
 * The instant of the first frame as ffmpeg's `creation_time` wants it: the frame's capture wall clock (the camera's clock, no zone)
 * read in the worker's zone `tz` (the process zone when undefined), as ISO-8601 UTC with a `Z`. QuickTime stores a creation time
 * as a UTC instant, and AIM's own reader (`dates.ts`) renders a video's zoneless date in `tz`, so the value read back is the
 * first frame's wall clock again (RX-01; R694, which wrote the wall clock with a `Z`, is retired). Computed here, never left to
 * ffmpeg's process zone.
 */
function creationTimeOf(frame: MediaFile, tz: string | undefined): string | undefined {
  const wall = frame.taken ?? (frame.taken_at === undefined ? undefined : wallClockFromIso(frame.taken_at));
  if (wall === undefined) return undefined;
  return new Date(instantOf(wall, tz)).toISOString().replace('.000Z', 'Z');
}

/**
 * The container tags of a timelapse (R688, RX-01): the first frame's capture time as the true UTC instant (`creationTimeOf`), and
 * its make and model. The first frame's own Make and Model win; a JPEG that has
 * none (a phone export, a program's JPEG) takes them from the best source of its shot (R687), the RAW among `group`.
 */
export function containerTagsOf(frames: readonly MediaFile[], group: readonly MediaFile[], tz?: string): ContainerTags {
  const start = frames[0];
  if (start === undefined) return {};
  const shot = group.filter((f) => stemKey(f.relpath) === stemKey(start.relpath));
  const members = [start, bestSourceOf(shot.length > 0 ? shot : [start]), ...shot];
  const make = members.find((f) => f.make !== undefined)?.make;
  const model = members.find((f) => f.camera !== undefined)?.camera;
  const when = creationTimeOf(start, tz);
  return { ...(when === undefined ? {} : { creation_time: when }), ...(make === undefined ? {} : { make }), ...(model === undefined ? {} : { model }) };
}

/**
 * The `-metadata` arguments for the container tags. Make and model go under the QuickTime keys a phone or a camera writes (exiftool
 * reads them as `Keys:Make` and `Keys:Model`); the MP4 muxer writes a key of its own only under `use_metadata_tags` (proven with
 * Debian's ffmpeg 5.1: a bare `make=` is dropped).
 */
const metadataArgs = (tags: ContainerTags): string[] => [
  ...(tags.creation_time === undefined ? [] : ['-metadata', `creation_time=${tags.creation_time}`]),
  ...(tags.make === undefined ? [] : ['-metadata', `com.apple.quicktime.make=${tags.make}`]),
  ...(tags.model === undefined ? [] : ['-metadata', `com.apple.quicktime.model=${tags.model}`]),
];

/** What `ffmpegArgs` knows of the machine and the run: the platform it encodes on (default: this one) and how many frames the list holds. */
export interface EncodeTarget {
  platform?: Platform;
  frames?: number;
}

/**
 * ffmpeg's arguments: the list in, an H.264 MP4 at a constant `fps` out, the container dated and attributed (R688), progress on stdout.
 *
 * On Windows (the fetched build is ffmpeg 9, the Linux image's is Debian's 5.1; Task 198) two things differ, measured with the real ffmpeg and
 * fixed there only, so the Linux arguments stay as they were: JPEG frames are full range and 9's `format=yuv420p` no longer converts the range, so
 * the video would be tagged full range (`yuvj420p`) where 5.1 makes limited-range `yuv420p`: `scale=out_range=tv` makes the range explicit; and
 * `-fps_mode cfr` adds one more frame at some rates (45 pictures at 30 fps gave 46 frames, because a duration of 0.033333 s is a hair
 * under a period): `-frames:v` holds the video to one frame per picture, which the rule "one video frame per picture" always meant.
 */
export const ffmpegArgs = (list: string, out: string, config: TimelapseConfig, tags: ContainerTags = {}, target: EncodeTarget = {}): string[] => {
  const windows = (target.platform ?? currentPlatform()) === 'win32';
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-progress',
    'pipe:1',
    '-nostats',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    list,
    '-vf',
    `${scaleFilter(config.max_height)}${windows ? ',scale=out_range=tv' : ''},format=yuv420p`,
    '-fps_mode',
    'cfr',
    '-r',
    String(config.fps),
    ...(windows && target.frames !== undefined ? ['-frames:v', String(target.frames)] : []),
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '18',
    ...metadataArgs(tags),
    '-movflags',
    tags.make === undefined && tags.model === undefined ? '+faststart' : '+faststart+use_metadata_tags',
    out,
  ];
};

// --- The transformer -------------------------------------------------------------------------------------

/** What one transformer instance, which lives for one job, shares between its groups. */
interface Job {
  instanceId: string;
  config: TimelapseConfig;
  /** The log lines already said this job. */
  said: Set<string>;
}

/** The merged file's relpath: the first file's folder and stem, `.timelapse.mp4` (the exporters and layouts name it by this). */
const relpathOf = (first: MediaFile): string => `${stemKeyOf(first.relpath)}.timelapse.mp4`;
const stemKeyOf = (relpath: string): string => relpath.slice(0, relpath.length - path.posix.extname(relpath).length);

/** Runs ffmpeg over the frames into `out`; a cancel or a failure leaves nothing behind. */
async function encode(job: Job, frames: readonly MediaFile[], tags: ContainerTags, paths: { list: string; out: string }, ctx: ExportContext): Promise<void> {
  const { list, out } = paths;
  await writeFile(list, concatList(frames.map((f) => f.path), job.config.fps));
  const bytes = frames.reduce((sum, f) => sum + f.size, 0);
  const durationMs = (frames.length / job.config.fps) * 1000;
  let finished = false;
  try {
    await runTool('ffmpeg', ffmpegArgs(list, out, job.config, tags, { frames: frames.length }), { ctx, onProgress: ffmpegLines(bytesReporter(ctx, bytes, durationMs, frames[0]!.relpath)) });
    finished = true;
  } finally {
    await rm(list, { force: true });
    if (!finished) await rm(out, { force: true });
  }
}

/** The timelapse of the group's frames, or undefined when there are too few to make one. */
async function derive(job: Job, group: readonly MediaFile[], ctx: ExportContext): Promise<MediaFile | undefined> {
  const frames = framesOf(group);
  const first = group[0]!;
  if (frames.length < job.config.min_frames) {
    sayOnce(job, ctx, onceKey('few'), `Timelapse: a run of ${frames.length} decodable frame${frames.length === 1 ? '' : 's'} (${first.relpath}…) is under ${job.config.min_frames}, left as it is`);
    for (const file of group) ctx.progress(file.size, file.relpath);
    return undefined;
  }
  const broken = frames.find((f) => LINE_BREAK.test(f.path));
  if (broken !== undefined) {
    sayOnce(job, ctx, onceKey('line-break', first.relpath), `Timelapse: ${broken.relpath} has a line break in its path, which a concat list cannot hold, so the run (${first.relpath}…) is left as it is`);
    for (const file of group) ctx.progress(file.size, file.relpath);
    return undefined;
  }
  // ffmpeg's concat demuxer skips a missing entry and exits 0 (proven in the Linux lane): a run with a frame gone fails here instead.
  await Promise.all(frames.map((f) => access(f.path, constants.R_OK)));
  const out = derivedPath(ctx, TIMELAPSE_TYPE, job.instanceId, first, '.timelapse.mp4');
  await mkdir(path.dirname(out), { recursive: true });
  await rm(out, { force: true });
  await encode(job, frames, containerTagsOf(frames, group, ctx.tz), { list: out.replace(/\.mp4$/, '.txt'), out }, ctx);
  // The stage counts every file of the group as input: what the video is not made of (a RAW, a clip, a picture ffmpeg cannot decode) is counted here (ledger 328).
  const used = new Set<MediaFile>(frames);
  for (const file of group) if (!used.has(file)) ctx.progress(file.size, file.relpath);
  const { size } = await stat(out);
  const start = frames[0]!;
  return { ...first, path: out, relpath: relpathOf(first), size, kind: 'video', variant: TIMELAPSE_VARIANT, taken: start.taken, taken_at: start.taken_at };
}

/**
 * The group's frames first (the originals the video is made of: its consumed set, R570), then its timelapse; a failure after the
 * frames still leaves them flowing on. A member that is no frame (a RAW, a video, a picture ffmpeg cannot decode) is not yielded:
 * the stage leaves it as it is, whatever `keep_original` says.
 */
async function* transformGroup(job: Job, group: MediaFile[], ctx: ExportContext): AsyncGenerator<MediaFile> {
  yield* framesOf(group);
  if (group.length === 0 || ctx.cancelled()) return;
  const made = await derive(job, group, ctx);
  if (made !== undefined) yield made;
}

function makeTransformer(instanceId: string, config: TimelapseConfig): Transformer {
  const job: Job = { instanceId, config, said: new Set() };
  return {
    transform: (files, ctx) => transformGroup(job, files, ctx),
  };
}

export type TimelapseTransformerType = TransformerType<typeof TimelapseConfigSchema>;

export const timelapseTransformer: TimelapseTransformerType = {
  pluginKind: 'transformer',
  typeId: TIMELAPSE_TYPE,
  displayName: 'Timelapse',
  config: TimelapseConfigSchema,
  groups: { by: 'sequence', min_files: 24 },
  create: (instanceId, config) => makeTransformer(instanceId, config),
};
