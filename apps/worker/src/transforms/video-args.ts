import path from 'node:path';
import type { VideoConfig } from './video.ts';

/**
 * What the video transform decides from a clip, apart from running anything (split out of `video.ts`, ledger 192): the ffprobe
 * answer read into a `VideoInfo`, and the whole ffmpeg command line for it. Pure: the transformer decides the inputs (probe,
 * capabilities, hardware) and this lays out the arguments.
 */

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

/** Whether the extension alone says the clip is RAW video (checked before ffprobe is asked). */
export const rawExtension = (relpath: string): boolean => RAW_EXTENSIONS.has(path.posix.extname(relpath).slice(1).toLowerCase());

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
