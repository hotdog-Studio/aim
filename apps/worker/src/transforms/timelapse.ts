import { constants } from 'node:fs';
import { access, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ExportContext, MediaFile, Transformer, TransformerType } from '@aim/core/plugins';
import { bytesReporter, ffmpegLines, runTool } from './tools.ts';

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

const extOf = (relpath: string): string => path.posix.extname(relpath).slice(1).toLowerCase();

/** The key of a frame's stem: its folder and name without the extension, so a RAW+JPEG pair is one picture. */
const stemKey = (relpath: string): string => relpath.slice(0, relpath.length - path.posix.extname(relpath).length).toLowerCase();

/** The group's frames in order: photos ffmpeg can decode, one per stem. */
export function framesOf(files: readonly MediaFile[]): MediaFile[] {
  const seen = new Set<string>();
  return files.filter((f) => {
    if (f.kind !== 'photo' || !FRAME_EXTENSIONS.has(extOf(f.relpath))) return false;
    const key = stemKey(f.relpath);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// --- The arguments ---------------------------------------------------------------------------------------

/** `'a path'` for a concat list: a single quote inside is closed, escaped and reopened; a backslash is literal inside quotes. */
const quoted = (file: string): string => `'${file.replaceAll("'", String.raw`'\''`)}'`;

/** The path as ffmpeg's list wants it (forward slashes on Windows, where only tests run). */
const listed = (file: string): string => (path.sep === '\\' ? file.replaceAll('\\', '/') : file);

/**
 * The concat list: every frame shown for one frame period, so a constant `-r` finds exactly one video frame per entry (proven with
 * Debian's ffmpeg 5.1: 30 entries give 30 frames; repeating the last entry would add a 31st).
 */
export function concatList(frames: readonly string[], fps: number): string {
  const lines = ['ffconcat version 1.0'];
  for (const frame of frames) lines.push(`file ${quoted(listed(frame))}`, `duration ${(1 / fps).toFixed(6)}`);
  return `${lines.join('\n')}\n`;
}

/** The scale filter: never taller than `maxHeight`, an even width and height (yuv420p needs both), the aspect kept. */
export const scaleFilter = (maxHeight: number): string => String.raw`scale=-2:trunc(min(ih\,${maxHeight})/2)*2`;

/** ffmpeg's arguments: the list in, an H.264 MP4 at a constant `fps` out, progress on stdout. */
export const ffmpegArgs = (list: string, out: string, config: TimelapseConfig): string[] => [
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
  `${scaleFilter(config.max_height)},format=yuv420p`,
  '-fps_mode',
  'cfr',
  '-r',
  String(config.fps),
  '-an',
  '-c:v',
  'libx264',
  '-preset',
  'medium',
  '-crf',
  '18',
  '-movflags',
  '+faststart',
  out,
];

// --- The transformer -------------------------------------------------------------------------------------

/** What one transformer instance, which lives for one job, shares between its groups. */
interface Job {
  instanceId: string;
  config: TimelapseConfig;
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
 * Where the MP4 goes: `<workDir>/timelapse-<instance>/<the first file's folders>/<EXT>/<variant or original>/<stem>.timelapse.mp4`,
 * the same every run (overwritten), apart per instance, folder, source extension and variant (R564). The first file of the group names it.
 */
function outputPath(first: MediaFile, ctx: ExportContext, instanceId: string): string {
  const parts = first.relpath.split('/').filter((p) => p !== '' && p !== '.' && p !== '..');
  const { name: stem, ext } = path.parse(parts.pop() ?? 'frame');
  return path.join(ctx.workDir, `${TIMELAPSE_TYPE}-${slug(instanceId)}`, ...parts.map(slug), slug(ext.slice(1)) || 'noext', slug(first.variant ?? '') || 'original', `${stem}.timelapse.mp4`);
}

/** The merged file's relpath: the first file's folder and stem, `.timelapse.mp4` (the exporters and layouts name it by this). */
const relpathOf = (first: MediaFile): string => `${stemKeyOf(first.relpath)}.timelapse.mp4`;
const stemKeyOf = (relpath: string): string => relpath.slice(0, relpath.length - path.posix.extname(relpath).length);

/** Runs ffmpeg over the frames into `out`; a cancel or a failure leaves nothing behind. */
async function encode(job: Job, frames: readonly MediaFile[], list: string, out: string, ctx: ExportContext): Promise<void> {
  await writeFile(list, concatList(frames.map((f) => f.path), job.config.fps));
  const bytes = frames.reduce((sum, f) => sum + f.size, 0);
  const durationMs = (frames.length / job.config.fps) * 1000;
  let finished = false;
  try {
    await runTool('ffmpeg', ffmpegArgs(list, out, job.config), { ctx, onProgress: ffmpegLines(bytesReporter(ctx, bytes, durationMs, frames[0]!.relpath)) });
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
    sayOnce(job, ctx, 'few', `Timelapse: a run of ${frames.length} decodable frame${frames.length === 1 ? '' : 's'} (${first.relpath}…) is under ${job.config.min_frames}, left as it is`);
    for (const file of group) ctx.progress(file.size, file.relpath);
    return undefined;
  }
  // ffmpeg's concat demuxer skips a missing entry and exits 0 (proven in the Linux lane): a run with a frame gone fails here instead.
  await Promise.all(frames.map((f) => access(f.path, constants.R_OK)));
  const out = outputPath(first, ctx, job.instanceId);
  await mkdir(path.dirname(out), { recursive: true });
  await rm(out, { force: true });
  await encode(job, frames, out.replace(/\.mp4$/, '.txt'), out, ctx);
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
