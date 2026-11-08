import { statSync } from 'node:fs';
import { access, copyFile, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ExportContext, MediaFile, SourceConfigProblem, Transformer, TransformerType } from '@aim/core/plugins';
import { existingSource, sidecarSources } from '../exporters/sidecar-paths.ts';
import { allowedRoots, underAllowedRoots } from '../fsdirs.ts';
import { bytesReporter, ffmpegLines, runTool } from './tools.ts';

/**
 * The built-in video transform (Task 103): one type with two presets, run through ffmpeg.
 * `proxy` makes an H.264/AAC copy scaled to `max_height` that keeps the source's timecode, frame
 * rate and audio channel count, so editing software relinks it; `compatible` makes a full-resolution
 * constant-frame-rate MP4 of a file a browser will not play, repackaging without re-encoding what is
 * already H.264 or AAC. HDR sources are tone-mapped to SDR Rec.709, RAW video is left alone, and a
 * camera-made proxy is copied instead of encoding one.
 */

export const VIDEO_TYPE = 'video';

export const VideoConfigSchema = z.object({
  preset: z
    .enum(['proxy', 'compatible'])
    .default('proxy')
    .meta({
      title: 'Preset',
      description:
        'Proxy: an H.264 copy scaled down for editing and scrubbing. Compatible: a full-resolution constant-frame-rate MP4 of files browsers will not play (.MTS, .AVI, .3GP).',
    }),
  max_height: z
    .number()
    .int()
    .default(1080)
    .meta({ title: 'Proxy height (px)', description: 'Proxy only: the tallest a proxy gets, at least 240. A smaller clip is never scaled up.' }),
  quality: z
    .enum(['small', 'balanced', 'high'])
    .default('balanced')
    .meta({ title: 'Quality', description: 'Small makes the smallest files, high the cleanest picture and the slowest encode.' }),
  lut: z
    .string()
    .optional()
    .meta({
      title: 'LUT (.cube)',
      description:
        'A .cube file under AIM_ALLOWED_ROOTS, applied before scaling (for log footage). With a LUT, HDR sources are not tone-mapped: the LUT is the conversion.',
    }),
  use_camera_proxy: z
    .boolean()
    .default(true)
    .meta({ title: 'Use the camera proxy', description: 'Proxy only: copy the proxy the camera made (GoPro .LRV, DJI .LRF, Sony SUB, P2 PROXY) instead of encoding one.' }),
  hardware: z
    .enum(['off', 'vaapi', 'qsv'])
    .default('off')
    .meta({
      title: 'Hardware encoding',
      description: 'Needs /dev/dri mapped into the container. Falls back to software with one log line when the device or the encoder is missing.',
    }),
});
export type VideoConfig = z.infer<typeof VideoConfigSchema>;

/** The proxy is never smaller than this: a thumbnail is not a proxy. */
export const MIN_PROXY_HEIGHT = 240;

interface QualityTable {
  /** x264's speed preset. */
  preset: string;
  /** x264's CRF (and the hardware encoders' quality number) for a proxy and for a compatible MP4. */
  proxyCrf: number;
  compatibleCrf: number;
  /** AAC kbit/s per channel, so stereo is 96 / 128 / 192. */
  audioKbpsPerChannel: number;
}

export const QUALITIES: Record<VideoConfig['quality'], QualityTable> = {
  small: { preset: 'medium', proxyCrf: 28, compatibleCrf: 23, audioKbpsPerChannel: 48 },
  balanced: { preset: 'medium', proxyCrf: 23, compatibleCrf: 18, audioKbpsPerChannel: 64 },
  high: { preset: 'slow', proxyCrf: 18, compatibleCrf: 15, audioKbpsPerChannel: 96 },
};

/** Where the render node of the Intel/AMD GPU sits when `/dev/dri` is mapped. */
export const RENDER_NODE = '/dev/dri/renderD128';

/** Video codecs ffmpeg cannot decode; their makers ship SDKs. The extension says so before ffprobe is asked. */
const RAW_EXTENSIONS: ReadonlySet<string> = new Set(['braw', 'r3d', 'crm', 'nev']);
/** What ffprobe calls a video stream it has no decoder for (ProRes RAW in a .mov), and ProRes RAW's own tags. */
const RAW_CODECS: ReadonlySet<string> = new Set(['prores_raw', 'braw', 'redcode', 'unknown', 'none']);
const RAW_TAGS: ReadonlySet<string> = new Set(['aprn', 'aprh']);
const HDR_TRANSFERS: ReadonlySet<string> = new Set(['smpte2084', 'arib-std-b67']);
/** Frame rates a camera or an editor means, as ffmpeg writes them. */
const STANDARD_RATES: ReadonlyArray<readonly [string, number]> = [
  ['24000/1001', 24000 / 1001],
  ['24', 24],
  ['25', 25],
  ['30000/1001', 30000 / 1001],
  ['30', 30],
  ['48', 48],
  ['50', 50],
  ['60000/1001', 60000 / 1001],
  ['60', 60],
];
/** A rate within this much of a standard one is that standard rate. */
const STANDARD_RATE_TOLERANCE = 0.02;
/** `r_frame_rate` and `avg_frame_rate` further apart than this make a variable frame rate. */
const VFR_TOLERANCE = 0.005;
const TIMECODE = /^\d{2}:\d{2}:\d{2}[:;.]\d{2}$/;

// --- The probe -------------------------------------------------------------------------------------------

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  height?: number;
  pix_fmt?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  channels?: number;
  color_transfer?: string;
  disposition?: { attached_pic?: number };
  tags?: Record<string, string>;
  side_data_list?: Array<{ side_data_type?: string }>;
}
interface ProbeOutput {
  streams?: ProbeStream[];
  format?: { duration?: string; tags?: Record<string, string> };
}

/** What the plan needs to know about a clip. */
export interface VideoInfo {
  durationMs: number;
  video: {
    codec: string;
    tag: string;
    height: number;
    pixFmt: string;
    hdr: boolean;
    /** The clip's frame rate as ffmpeg writes it (`30000/1001`): exact for a constant rate, the nearest standard one for a variable rate. */
    rate: string | undefined;
    variableRate: boolean;
  };
  audio: { codec: string; channels: number } | undefined;
  /** The `timecode` tag of the clip (a stream's or the container's), in ffmpeg's `-timecode` syntax. */
  timecode: string | undefined;
}

/** `30000/1001` or `25` as a number; 0 for `0/0`, nonsense or a missing value. */
function rationalOf(text: string | undefined): number {
  if (text === undefined) return 0;
  const [num = '', den = '1'] = text.split('/');
  const value = Number(num) / Number(den);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** The standard rate that `rate` is within the tolerance of, else `fallback` (the stream's own spelling). */
function snapRate(rate: number, fallback: string): string {
  const distance = ([, value]: readonly [string, number]): number => Math.abs(rate - value) / value;
  const near = STANDARD_RATES.reduce((best, entry) => (distance(entry) < distance(best) ? entry : best));
  return distance(near) <= STANDARD_RATE_TOLERANCE ? near[0] : fallback;
}

function rateOf(stream: ProbeStream): Pick<VideoInfo['video'], 'rate' | 'variableRate'> {
  const nominal = rationalOf(stream.r_frame_rate);
  const average = rationalOf(stream.avg_frame_rate);
  if (nominal === 0 && average === 0) return { rate: undefined, variableRate: false };
  if (nominal === 0) return { rate: snapRate(average, stream.avg_frame_rate!), variableRate: false };
  if (average === 0 || Math.abs(nominal - average) / nominal <= VFR_TOLERANCE) return { rate: stream.r_frame_rate, variableRate: false };
  return { rate: snapRate(average, stream.avg_frame_rate!), variableRate: true };
}

const isHdr = (stream: ProbeStream): boolean =>
  HDR_TRANSFERS.has(stream.color_transfer ?? '') || (stream.side_data_list ?? []).some((d) => (d.side_data_type ?? '').startsWith('DOVI'));

function timecodeOf(probe: ProbeOutput): string | undefined {
  const tags = [...(probe.streams ?? []).map((s) => s.tags?.timecode), probe.format?.tags?.timecode];
  return tags.find((t): t is string => t !== undefined && TIMECODE.test(t));
}

/** Reads `ffprobe -print_format json -show_streams -show_format`; a clip with no video stream is an error. */
export function parseProbe(json: string): VideoInfo {
  let probe: ProbeOutput;
  try {
    probe = JSON.parse(json) as ProbeOutput;
  } catch {
    throw new Error('ffprobe gave no usable answer');
  }
  const streams = probe.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  if (video === undefined) throw new Error('The file has no video stream');
  const audio = streams.find((s) => s.codec_type === 'audio');
  const seconds = Number(probe.format?.duration);
  return {
    durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0,
    video: {
      codec: video.codec_name ?? 'unknown',
      tag: video.codec_tag_string ?? '',
      height: video.height ?? 0,
      pixFmt: video.pix_fmt ?? '',
      hdr: isHdr(video),
      ...rateOf(video),
    },
    audio: audio === undefined ? undefined : { codec: audio.codec_name ?? 'unknown', channels: audio.channels ?? 0 },
    timecode: timecodeOf(probe),
  };
}

/** Whether the clip is RAW video that ffmpeg cannot decode (by what ffprobe found; the extension is checked before). */
export function isRawVideo(info: VideoInfo): boolean {
  return RAW_CODECS.has(info.video.codec) || RAW_TAGS.has(info.video.tag.toLowerCase());
}

const rawExtension = (relpath: string): boolean => RAW_EXTENSIONS.has(path.posix.extname(relpath).slice(1).toLowerCase());

// --- The arguments ---------------------------------------------------------------------------------------

export type Hardware = VideoConfig['hardware'];

/** Everything `ffmpegArgs` decides from. */
export interface ArgsInput {
  src: string;
  out: string;
  config: Pick<VideoConfig, 'preset' | 'max_height' | 'quality'> & { lut?: string };
  info: VideoInfo;
  /** The hardware encoder in use: `off` after a fallback. */
  hardware: Hardware;
  /** Whether this ffmpeg has the `zscale` filter (HDR tone-mapping needs it). */
  zscale: boolean;
}

/** A value inside a filter option, escaped at both levels of ffmpeg's filtergraph syntax ("Notes on filtergraph escaping"). */
export function filterPathOf(file: string): string {
  const option = file.replaceAll(/[\\':]/g, String.raw`\$&`);
  return option.replaceAll(/[\\',;[\]]/g, String.raw`\$&`);
}

/** SDR Rec.709 from HDR (PQ, HLG, Dolby Vision): through linear light and a tone curve when zscale is there, a plain colour-space conversion otherwise. */
export const HDR_CHAIN =
  'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';
export const HDR_FALLBACK_CHAIN = 'colorspace=all=bt709:iall=bt2020:fast=1,format=yuv420p';

const isCompatible = (input: ArgsInput): boolean => input.config.preset === 'compatible';

/** Whether the video stream can go into the MP4 as it is: 8-bit 4:2:0 H.264 at a constant frame rate, not HDR. */
export function canCopyVideo(info: VideoInfo): boolean {
  return info.video.codec === 'h264' && info.video.pixFmt === 'yuv420p' && !info.video.hdr && !info.video.variableRate;
}

/** The filters before the encoder, in order: the LUT or the HDR conversion, then the scale. */
function videoFilters(input: ArgsInput): string[] {
  const { config, info } = input;
  const filters: string[] = [];
  if (config.lut !== undefined) filters.push(`lut3d=file=${filterPathOf(config.lut)}`);
  // A proxy is never scaled up: the scale keeps the clip's own height when that is smaller.
  if (!isCompatible(input)) filters.push(String.raw`scale=-2:min(ih\,${config.max_height})`);
  if (info.video.hdr && config.lut === undefined) filters.push(input.zscale ? HDR_CHAIN : HDR_FALLBACK_CHAIN);
  return filters;
}

function softwareVideoArgs(input: ArgsInput, crf: number, filters: string[]): string[] {
  const args = ['-c:v', 'libx264', '-preset', QUALITIES[input.config.quality].preset, '-crf', String(crf), '-pix_fmt', 'yuv420p'];
  return filters.length > 0 ? [...args, '-vf', filters.join(',')] : args;
}

function hardwareVideoArgs(input: ArgsInput, crf: number, filters: string[]): string[] {
  const vaapi = input.hardware === 'vaapi';
  // Decoding and every filter stay in software (any codec, any LUT), only the encode is on the GPU.
  const chain = [...filters, vaapi ? 'format=nv12,hwupload' : 'format=nv12'].join(',');
  return vaapi
    ? ['-c:v', 'h264_vaapi', '-qp', String(crf), '-vf', chain]
    : ['-c:v', 'h264_qsv', '-global_quality', String(crf), '-vf', chain];
}

/** Input options: the GPU a hardware encode runs on. */
function hardwareInputArgs(hardware: Hardware): string[] {
  return hardware === 'vaapi' ? ['-vaapi_device', RENDER_NODE] : [];
}

/** The constant frame rate the output gets: always for a compatible MP4, only for a variable-rate source in a proxy. */
function frameRateArgs(input: ArgsInput): string[] {
  const { rate, variableRate } = input.info.video;
  if (rate === undefined || !(isCompatible(input) || variableRate)) return [];
  return ['-fps_mode', 'cfr', '-r', rate];
}

function audioArgs(input: ArgsInput, copyAudio: boolean): string[] {
  const { audio } = input.info;
  if (audio === undefined) return [];
  if (copyAudio) return ['-c:a', 'copy'];
  const channels = audio.channels > 0 ? ['-ac', String(audio.channels)] : [];
  const kbps = QUALITIES[input.config.quality].audioKbpsPerChannel * Math.max(1, Math.min(audio.channels, 8));
  return ['-c:a', 'aac', '-b:a', `${kbps}k`, ...channels];
}

/** The picture a tone-mapped clip says it has. */
const SDR_TAGS = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'];

/**
 * The whole ffmpeg command for one clip. Pure: the transformer decides the inputs (probe, capabilities,
 * hardware) and this only lays out the arguments. Maps the first video and every audio stream (a camera's
 * data tracks cannot go into an MP4), carries the timecode, and writes `-progress` to stdout.
 */
export function ffmpegArgs(input: ArgsInput): string[] {
  const { info, config } = input;
  const compatible = isCompatible(input);
  const copyVideo = compatible && canCopyVideo(info);
  const copyAudio = compatible && info.audio?.codec === 'aac';
  const hardware = copyVideo ? 'off' : input.hardware;
  const crf = compatible ? QUALITIES[config.quality].compatibleCrf : QUALITIES[config.quality].proxyCrf;
  const filters = videoFilters(input);
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats', ...hardwareInputArgs(hardware), '-i', input.src];
  args.push('-map', '0:v:0', '-map', '0:a?', '-map_metadata', '0');
  if (copyVideo && (copyAudio || info.audio === undefined)) return [...args, '-c', 'copy', ...timecodeArgs(info), ...outputTail(input.out)];
  if (copyVideo) args.push('-c:v', 'copy');
  else {
    const make = hardware === 'off' ? softwareVideoArgs : hardwareVideoArgs;
    args.push(...make({ ...input, hardware }, crf, filters), ...frameRateArgs(input));
    if (info.video.hdr && config.lut === undefined) args.push(...SDR_TAGS);
  }
  return [...args, ...audioArgs(input, copyAudio), ...timecodeArgs(info), ...outputTail(input.out)];
}

const timecodeArgs = (info: VideoInfo): string[] => (info.timecode === undefined ? [] : ['-timecode', info.timecode]);
const outputTail = (out: string): string[] => ['-movflags', '+faststart', out];

// --- The transformer -------------------------------------------------------------------------------------

/** The things that differ between this machine and the next, injectable so a test needs no GPU. */
export interface VideoDeps {
  /** Whether the GPU's render node is there (the container mapped `/dev/dri`). */
  renderNodeExists(): Promise<boolean>;
}

const defaultDeps: VideoDeps = {
  renderNodeExists: () => access(RENDER_NODE).then(() => true, () => false),
};

/** The config as the transformer uses it: an empty LUT field is no LUT. */
function normalised(config: VideoConfig): VideoConfig {
  const lut = config.lut?.trim();
  return { ...config, lut: lut === '' ? undefined : lut };
}

/** Problems with a config that passed the schema; used by the save-time hook and again by `create()` (R533). */
function configProblems(given: VideoConfig): SourceConfigProblem[] {
  const config = normalised(given);
  const problems: SourceConfigProblem[] = [];
  if (config.max_height < MIN_PROXY_HEIGHT) problems.push({ path: 'max_height', message: `Must be at least ${MIN_PROXY_HEIGHT}` });
  const problem = config.lut === undefined ? undefined : lutProblem(config.lut);
  if (problem !== undefined) problems.push({ path: 'lut', message: problem });
  return problems;
}

/** Why `lut` cannot be used, or undefined. Synchronous so `create()` can check it too. */
function lutProblem(lut: string): string | undefined {
  if (path.extname(lut).toLowerCase() !== '.cube') return 'Must be a .cube file';
  if (!path.isAbsolute(lut)) return 'Must be an absolute path';
  if (!underAllowedRoots(path.resolve(lut), allowedRoots(process.env))) return 'Must be under AIM_ALLOWED_ROOTS';
  try {
    return statSync(lut).isFile() ? undefined : 'Not a file';
  } catch {
    return 'File not found';
  }
}

/** A path segment safe inside the work dir. */
const slug = (text: string): string => text.replaceAll(/[^\w.-]+/g, '_');

/**
 * Where the output goes: `<workDir>/video-<instance>/<the source's folders>/<EXT>/<stem>.mp4`. The same every run (overwritten,
 * never suffixed), apart per instance (a proxy and a compatible MP4 of one clip both exist), per folder (two cards' `0001.MP4`)
 * and per source extension (`CLIP.MOV` and `CLIP.AVI` in one folder), while the file keeps the clip's stem for relinking.
 */
function outputPath(file: MediaFile, ctx: ExportContext, instanceId: string): string {
  const parts = file.relpath.split('/').filter((p) => p !== '' && p !== '.' && p !== '..');
  const { name: stem, ext } = path.parse(parts.pop() ?? 'clip');
  return path.join(ctx.workDir, `video-${slug(instanceId)}`, ...parts.map(slug), slug(ext.slice(1)) || 'noext', `${stem}.mp4`);
}

/** A tool's stdout, joined: for the answers that are read whole (ffprobe's JSON, ffmpeg's lists). */
async function capture(tool: string, args: string[], ctx: ExportContext): Promise<string> {
  const lines: string[] = [];
  await runTool(tool, args, { ctx, onProgress: (line) => lines.push(line) });
  return lines.join('\n');
}

const probeClip = async (file: MediaFile, ctx: ExportContext): Promise<VideoInfo> =>
  parseProbe(await capture('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file.path], ctx));

/** One answer per transformer instance (a job), worked out on first use; a failure is not remembered. */
function once<T>(make: (ctx: ExportContext) => Promise<T>): (ctx: ExportContext) => Promise<T> {
  let pending: Promise<T> | undefined;
  return (ctx) => {
    pending ??= make(ctx).catch((e: unknown) => {
      pending = undefined;
      throw e;
    });
    return pending;
  };
}

const ENCODERS: Record<'vaapi' | 'qsv', string> = { vaapi: 'h264_vaapi', qsv: 'h264_qsv' };

/** The derived MP4 as the stage takes it (it fills in the relpath, kind and capture time from the source). */
const derivedFrom = (source: MediaFile, out: string, size: number, variant: string): MediaFile => ({ ...source, path: out, size, variant });

/** What one transformer instance, which lives for one job, shares between its files. */
interface Job {
  instanceId: string;
  config: VideoConfig;
  compatible: boolean;
  variant: string;
  /** The log lines already said this job. */
  said: Set<string>;
  /** The hardware encoder to use (`off` after a fallback) and whether this ffmpeg has `zscale`: each asked once. */
  hardware: (ctx: ExportContext) => Promise<Hardware>;
  zscale: (ctx: ExportContext) => Promise<boolean>;
}

/** Says `line` once for the job. */
function sayOnce(job: Job, ctx: ExportContext, level: 'info' | 'warn', key: string, line: string): void {
  if (job.said.has(key)) return;
  job.said.add(key);
  ctx.log(level, line);
}

/** Why the GPU encoder cannot be used, or undefined. */
async function whyNoHardware(deps: VideoDeps, encoder: string, ctx: ExportContext): Promise<string | undefined> {
  if (!(await deps.renderNodeExists())) return `${RENDER_NODE} is not there (map /dev/dri into the container)`;
  const encoders = await capture('ffmpeg', ['-hide_banner', '-encoders'], ctx);
  return new RegExp(String.raw`\b${encoder}\b`).test(encoders) ? undefined : `this ffmpeg has no ${encoder}`;
}

/** The hardware encoder for this job: the configured one, or `off` after one log line saying why not. */
async function chooseHardware(job: Job, deps: VideoDeps, ctx: ExportContext): Promise<Hardware> {
  const { hardware } = job.config;
  if (hardware === 'off') return 'off';
  const reason = await whyNoHardware(deps, ENCODERS[hardware], ctx);
  if (reason === undefined) return hardware;
  sayOnce(job, ctx, 'warn', 'hardware', `Hardware encoding (${hardware}) is not available: ${reason}; encoding in software`);
  return 'off';
}

/** A job for one instance; a config that fails the save-time checks throws (R533), as `create()` must. */
function newJob(instanceId: string, given: VideoConfig, deps: VideoDeps): Job {
  const config = normalised(given);
  const problems = configProblems(config);
  if (problems.length > 0) throw new Error(problems.map((p) => `${p.path}: ${p.message}`).join('; '));
  const compatible = config.preset === 'compatible';
  const job: Job = {
    instanceId,
    config,
    compatible,
    variant: compatible ? 'mp4' : 'proxy',
    said: new Set(),
    hardware: once((ctx) => chooseHardware(job, deps, ctx)),
    zscale: once(async (ctx) => /\bzscale\b/.test(await capture('ffmpeg', ['-hide_banner', '-filters'], ctx))),
  };
  return job;
}

/** The clip is left as it is: the original flows on, no failure. */
function passThrough(job: Job, file: MediaFile, ctx: ExportContext): undefined {
  sayOnce(job, ctx, 'info', 'raw', `RAW video passes through untouched (ffmpeg cannot decode it): ${file.relpath}`);
  ctx.progress(file.size, file.relpath);
  return undefined;
}

/** Copies the camera's own proxy as `out`; false when it is not on disk (the clip is encoded then). */
async function copyCameraProxy(file: MediaFile, out: string, ctx: ExportContext): Promise<boolean> {
  if (file.cameraProxy === undefined) return false;
  const found = await existingSource(sidecarSources(file, file.cameraProxy));
  if (found === undefined) {
    ctx.log('info', `The camera proxy ${file.cameraProxy} of ${file.relpath} is not on disk; encoding a proxy`);
    return false;
  }
  try {
    await copyFile(found.path, out);
  } catch (e) {
    await rm(out, { force: true });
    throw e;
  }
  ctx.progress(file.size, file.relpath);
  return true;
}

async function encode(job: Job, file: MediaFile, out: string, info: VideoInfo, ctx: ExportContext): Promise<void> {
  const { config } = job;
  const encoding = !(job.compatible && canCopyVideo(info));
  const hardware = encoding ? await job.hardware(ctx) : 'off';
  const tonemap = info.video.hdr && config.lut === undefined;
  const zscale = tonemap ? await job.zscale(ctx) : true;
  if (!zscale) sayOnce(job, ctx, 'warn', 'zscale', 'This ffmpeg has no zscale; HDR clips are converted to Rec.709 without a tone curve (colorspace filter)');
  const args = ffmpegArgs({ src: file.path, out, config, info, hardware, zscale });
  let finished = false;
  try {
    await runTool('ffmpeg', args, { ctx, onProgress: ffmpegLines(bytesReporter(ctx, file.size, info.durationMs, file.relpath)) });
    finished = true;
  } finally {
    // A cancel or a failure leaves a half-written file; it is never offered to the exporters.
    if (!finished) await rm(out, { force: true });
  }
}

/** The derived MP4 of `file`, or undefined when it is left alone. */
async function derive(job: Job, file: MediaFile, ctx: ExportContext): Promise<MediaFile | undefined> {
  if (rawExtension(file.relpath)) return passThrough(job, file, ctx);
  const out = outputPath(file, ctx, job.instanceId);
  await mkdir(path.dirname(out), { recursive: true });
  const copied = !job.compatible && job.config.use_camera_proxy && (await copyCameraProxy(file, out, ctx));
  if (!copied) {
    const info = await probeClip(file, ctx);
    if (isRawVideo(info)) return passThrough(job, file, ctx);
    await encode(job, file, out, info, ctx);
  }
  return derivedFrom(file, out, (await stat(out)).size, job.variant);
}

/** The original first, then its MP4: a failure after the original still leaves the original flowing on. */
async function* transformOne(job: Job, file: MediaFile, ctx: ExportContext): AsyncGenerator<MediaFile> {
  yield file;
  // Only a video is encoded: the default "applies to" of a new instance takes photos too.
  if (file.kind !== 'video' || ctx.cancelled()) return;
  const made = await derive(job, file, ctx);
  if (made !== undefined) yield made;
}

function makeTransformer(instanceId: string, given: VideoConfig, deps: VideoDeps): Transformer {
  const job = newJob(instanceId, given, deps);
  return {
    async *transform(files, ctx) {
      for (const file of files) yield* transformOne(job, file, ctx);
    },
  };
}

export type VideoTransformerType = TransformerType<typeof VideoConfigSchema>;

/** The video transform; `overrides` replace what a test cannot have (a GPU). */
export function createVideoTransformer(overrides: Partial<VideoDeps> = {}): VideoTransformerType {
  const deps: VideoDeps = { ...defaultDeps, ...overrides };
  return {
    pluginKind: 'transformer',
    typeId: VIDEO_TYPE,
    displayName: 'Video proxy / compatible MP4',
    config: VideoConfigSchema,
    validate: (config) => configProblems(config),
    create: (instanceId, config) => makeTransformer(instanceId, config, deps),
  };
}

export const videoTransformer: VideoTransformerType = createVideoTransformer();
