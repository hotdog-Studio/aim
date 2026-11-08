import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * Media for the transforms' Linux lane, made by the lane's own ffmpeg (R535): nothing here is committed as a binary.
 * Task 130 collects the generators of the other transforms beside these.
 */
const execFileAsync = promisify(execFile);

const QUIET = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
const MAX_BUFFER = 16 * 1024 * 1024;

/** Runs the lane's ffmpeg with `args` (after the quiet options); rejects with its stderr. */
export async function ffmpeg(args: string[]): Promise<void> {
  await execFileAsync('ffmpeg', [...QUIET, ...args], { maxBuffer: MAX_BUFFER });
}

/** One stream of `ffprobe -show_streams`, the fields the lane checks. */
export interface ProbedStream {
  codec_type: string;
  codec_name: string;
  height?: number;
  pix_fmt?: string;
  r_frame_rate: string;
  avg_frame_rate: string;
  channels?: number;
  color_transfer?: string;
  tags?: Record<string, string>;
}
export interface Probed {
  streams: ProbedStream[];
  format: { format_name: string; duration: string; tags?: Record<string, string> };
}

/** `ffprobe` on a file: its streams and container. */
export async function ffprobe(file: string): Promise<Probed> {
  const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { maxBuffer: MAX_BUFFER });
  return JSON.parse(stdout) as Probed;
}

/** The size of every video packet of a file, in order: two files with equal lists hold the same encoded video. */
export async function videoPacketSizes(file: string): Promise<number[]> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=size', '-of', 'csv=p=0', file],
    { maxBuffer: MAX_BUFFER },
  );
  // A transport stream prints `size,` and blank lines between packets: keep the leading digits of the lines that have any.
  return stdout
    .split('\n')
    .map((line) => /^\d+/.exec(line.trim())?.[0])
    .filter((digits) => digits !== undefined)
    .map(Number);
}

/** A 1280x720 test pattern of `rate` fps and a sine tone, `seconds` long. */
const pattern = (rate: number, seconds: number, tone = 'sample_rate=44100'): string[] => [
  '-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=${rate}:duration=${seconds}`,
  '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}:${tone}`,
];

const X265_QUIET = ['-x265-params', 'log-level=error'];
const HLG = ['-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc'];

/** The kinds of clip the video transform is proven on. */
export const CLIP_NAMES = ['h264', 'hevc10', 'hlg', 'vfr', 'timecode', 'mjpeg', 'avchd'] as const;
export type ClipName = (typeof CLIP_NAMES)[number];

/** The ffmpeg arguments that make each clip (output last). */
const CLIPS: Record<ClipName, { file: string; args: string[] }> = {
  // 8-bit H.264 and stereo AAC at 30 fps.
  h264: { file: 'h264.mp4', args: [...pattern(30, 2), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2'] },
  // 10-bit HEVC.
  hevc10: { file: 'hevc10.mp4', args: [...pattern(30, 2), '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', ...X265_QUIET, '-c:a', 'aac', '-ac', '2'] },
  // HLG: the HEVC clip tagged BT.2020 with the hybrid log-gamma transfer.
  hlg: { file: 'hlg.mp4', args: [...pattern(30, 2), '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', ...X265_QUIET, ...HLG, '-c:a', 'aac', '-ac', '2'] },
  // A variable frame rate: 60 fps for the first second, then every fourth frame, timestamps kept.
  vfr: {
    file: 'vfr.mp4',
    args: [...pattern(60, 3), '-vf', String.raw`select=expr='lt(n\,60)+not(mod(n\,4))'`, '-fps_mode', 'passthrough', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2'],
  },
  // A timecode track.
  timecode: { file: 'timecode.mp4', args: [...pattern(30, 2), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-timecode', '01:02:03:04'] },
  // The 3DS's Motion-JPEG AVI with mono PCM.
  mjpeg: {
    file: 'mjpeg.AVI',
    args: ['-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=16:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2:sample_rate=16000', '-c:v', 'mjpeg', '-q:v', '5', '-c:a', 'pcm_s16le', '-ac', '1'],
  },
  // An AVCHD stream: H.264 and AC-3 in an MPEG transport stream.
  avchd: { file: 'avchd.MTS', args: [...pattern(25, 2), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-ac', '2', '-f', 'mpegts'] },
};

/** Makes one clip in `dir` and returns its path. */
export async function makeClip(dir: string, name: ClipName): Promise<string> {
  const { file, args } = CLIPS[name];
  await mkdir(dir, { recursive: true });
  const out = path.join(dir, file);
  await ffmpeg([...args, out]);
  return out;
}

/** Makes every clip in `dir` (in parallel), by name. */
export async function makeClips(dir: string): Promise<Record<ClipName, string>> {
  const made = await Promise.all(CLIP_NAMES.map(async (name) => [name, await makeClip(dir, name)] as const));
  return Object.fromEntries(made) as Record<ClipName, string>;
}

/** A `.cube` that changes nothing (a 2x2x2 identity table). */
export async function writeIdentityLut(file: string): Promise<void> {
  const rows = [0, 1].flatMap((b) => [0, 1].flatMap((g) => [0, 1].map((r) => `${r} ${g} ${b}`)));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, ['LUT_3D_SIZE 2', ...rows, ''].join('\n'));
}
