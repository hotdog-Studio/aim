import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaFile, Transformer } from '@aim/core/plugins';
import { setStreamRunner, SysError } from '../sys.ts';
import type { StreamOptions, StreamResult } from '../sys.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { z } from 'zod';
import { createVideoTransformer, LUT_EXTENSION, videoTransformer, VideoConfigSchema } from './video.ts';
import { canCopyVideo, ffmpegArgs, filterPathOf, HDR_CHAIN, HDR_FALLBACK_CHAIN, isRawVideo, parseProbe, QUALITIES, RENDER_NODE } from './video-args.ts';
import type { ArgsInput, VideoInfo } from './video-args.ts';
import { derivedPath } from './paths.ts';

/** The ways any folder is allowed on this machine: `*`, and, on every system but macOS (where the desktop app does not run), an unset list in desktop mode. */
const ANY_FOLDER_STUBS = [
  () => vi.stubEnv('AIM_ALLOWED_ROOTS', '*'),
  ...(process.platform === 'darwin' ? [] : [() => { vi.stubEnv('AIM_ALLOWED_ROOTS', ''); vi.stubEnv('AIM_DESKTOP', '1'); }]),
];

/** One ffprobe answer: an H.264 1080p30 clip with stereo AAC, changed by `over`. */
function probeJson(over: { video?: Record<string, unknown>; audio?: Record<string, unknown> | null; format?: Record<string, unknown>; extra?: unknown[] } = {}): string {
  const video = { codec_type: 'video', codec_name: 'h264', codec_tag_string: 'avc1', height: 1080, pix_fmt: 'yuv420p', r_frame_rate: '30/1', avg_frame_rate: '30/1', ...over.video };
  const audio = over.audio === null ? [] : [{ codec_type: 'audio', codec_name: 'aac', channels: 2, ...over.audio }];
  return JSON.stringify({ streams: [video, ...audio, ...(over.extra ?? [])], format: { duration: '2.000000', ...over.format } });
}

const infoOf = (over: Parameters<typeof probeJson>[0] = {}): VideoInfo => parseProbe(probeJson(over));

const config = (over: Partial<ArgsInput['config']> = {}): ArgsInput['config'] => ({ preset: 'proxy', max_height: 1080, quality: 'balanced', ...over });

const argsFor = (info: VideoInfo, over: Partial<ArgsInput> = {}): string[] =>
  ffmpegArgs({ src: '/in/C0001.MP4', out: '/work/C0001.mp4', config: config(), info, hardware: 'off', zscale: true, ...over });

const HEAD = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats'];
const MAPS = ['-map', '0:v:0', '-map', '0:a?', '-map_metadata', '0'];
const TAIL = ['-movflags', '+faststart', '/work/C0001.mp4'];

describe('parseProbe', () => {
  it('reads the video, the audio, the duration and a constant rate', () => {
    expect(infoOf()).toEqual({
      durationMs: 2000,
      video: { codec: 'h264', tag: 'avc1', height: 1080, pixFmt: 'yuv420p', hdr: false, rate: '30/1', variableRate: false },
      audio: { codec: 'aac', channels: 2 },
      timecode: undefined,
    });
  });

  it('calls a clip whose average rate is below its nominal one variable and snaps the rate to a standard one', () => {
    const info = infoOf({ video: { r_frame_rate: '30/1', avg_frame_rate: '29600/1000' } });
    expect(info.video).toMatchObject({ variableRate: true, rate: '30000/1001' });
  });

  it('keeps an odd variable rate as the stream wrote it', () => {
    expect(infoOf({ video: { r_frame_rate: '60/1', avg_frame_rate: '600/19' } }).video).toMatchObject({ variableRate: true, rate: '600/19' });
  });

  it('reads HDR from the transfer and from Dolby Vision side data', () => {
    expect(infoOf({ video: { color_transfer: 'arib-std-b67' } }).video.hdr).toBe(true);
    expect(infoOf({ video: { color_transfer: 'smpte2084' } }).video.hdr).toBe(true);
    expect(infoOf({ video: { side_data_list: [{ side_data_type: 'DOVI configuration record' }] } }).video.hdr).toBe(true);
    expect(infoOf({ video: { color_transfer: 'bt709' } }).video.hdr).toBe(false);
  });

  it('finds the timecode on a stream or the container, and ignores a malformed one', () => {
    expect(infoOf({ extra: [{ codec_type: 'data', tags: { timecode: '01:02:03:04' } }] }).timecode).toBe('01:02:03:04');
    expect(infoOf({ format: { tags: { timecode: '10:00:00;02' } } }).timecode).toBe('10:00:00;02');
    expect(infoOf({ video: { tags: { timecode: '-i evil' } } }).timecode).toBeUndefined();
  });

  it('skips cover art, has no audio when there is none, and rejects a file with no video', () => {
    const cover = { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } };
    expect(parseProbe(JSON.stringify({ streams: [cover, { codec_type: 'video', codec_name: 'h264', height: 10 }], format: {} })).video.codec).toBe('h264');
    expect(infoOf({ audio: null }).audio).toBeUndefined();
    expect(() => parseProbe(JSON.stringify({ streams: [{ codec_type: 'audio' }], format: {} }))).toThrow('no video stream');
    expect(() => parseProbe('not json')).toThrow('no usable answer');
  });

  it('names RAW video by its codec or tag', () => {
    expect(isRawVideo(infoOf({ video: { codec_name: 'unknown' } }))).toBe(true);
    expect(isRawVideo(infoOf({ video: { codec_name: 'prores', codec_tag_string: 'aprh' } }))).toBe(true);
    expect(isRawVideo(infoOf())).toBe(false);
  });
});

describe('ffmpegArgs: the proxy preset', () => {
  it('encodes H.264 and AAC at 1080p, keeping the audio channels, with the balanced quality', () => {
    expect(argsFor(infoOf())).toEqual([
      ...HEAD, '-i', '/in/C0001.MP4', ...MAPS,
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-pix_fmt', 'yuv420p', '-vf', String.raw`scale=-2:min(ih\,1080)`,
      '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
      ...TAIL,
    ]);
  });

  it.each([
    ['small', 'medium', '28', '96k'],
    ['balanced', 'medium', '23', '128k'],
    ['high', 'slow', '18', '192k'],
  ] as const)('maps the %s quality to preset %s, CRF %s and %s of audio', (quality, preset, crf, audio) => {
    const args = argsFor(infoOf(), { config: config({ quality }) });
    expect(args.slice(args.indexOf('-preset'), args.indexOf('-preset') + 4)).toEqual(['-preset', preset, '-crf', crf]);
    expect(args[args.indexOf('-b:a') + 1]).toBe(audio);
    expect(QUALITIES[quality].proxyCrf).toBe(Number(crf));
  });

  it('scales to max_height with a filter that never upscales', () => {
    const args = argsFor(infoOf({ video: { height: 480 } }), { config: config({ max_height: 720 }) });
    expect(args[args.indexOf('-vf') + 1]).toBe(String.raw`scale=-2:min(ih\,720)`);
  });

  it('keeps a mono clip mono and gives a 5.1 clip a bitrate for six channels', () => {
    const mono = argsFor(infoOf({ audio: { channels: 1 } }));
    expect(mono.slice(mono.indexOf('-c:a'))).toEqual(['-c:a', 'aac', '-b:a', '64k', '-ac', '1', ...TAIL]);
    const surround = argsFor(infoOf({ audio: { channels: 6, codec_name: 'ac3' } }));
    expect(surround.slice(surround.indexOf('-b:a'), surround.indexOf('-b:a') + 4)).toEqual(['-b:a', '384k', '-ac', '6']);
  });

  it('maps no audio and sets no audio option for a clip without sound', () => {
    const args = argsFor(infoOf({ audio: null }));
    expect(args).not.toContain('-c:a');
    expect(args).not.toContain('-ac');
  });

  it('forces a constant frame rate only for a variable-rate source', () => {
    expect(argsFor(infoOf())).not.toContain('-fps_mode');
    const args = argsFor(infoOf({ video: { r_frame_rate: '60/1', avg_frame_rate: '29600/1000' } }));
    expect(args.slice(args.indexOf('-fps_mode'), args.indexOf('-fps_mode') + 4)).toEqual(['-fps_mode', 'cfr', '-r', '30000/1001']);
  });

  it('carries the timecode', () => {
    const args = argsFor(infoOf({ extra: [{ codec_type: 'data', tags: { timecode: '01:02:03:04' } }] }));
    expect(args.slice(-5)).toEqual(['-timecode', '01:02:03:04', ...TAIL]);
  });

  it('applies a LUT before the scale', () => {
    const args = argsFor(infoOf(), { config: config({ lut: '/import/luts/slog3.cube' }) });
    expect(args[args.indexOf('-vf') + 1]).toBe(String.raw`lut3d=file=/import/luts/slog3.cube,scale=-2:min(ih\,1080)`);
  });
});

describe('ffmpegArgs: HDR', () => {
  const hlg = infoOf({ video: { color_transfer: 'arib-std-b67', pix_fmt: 'yuv420p10le', codec_name: 'hevc' } });

  it('tone-maps to Rec.709 through zscale and tonemap after the scale, and tags the result', () => {
    const args = argsFor(hlg);
    expect(args[args.indexOf('-vf') + 1]).toBe(String.raw`scale=-2:min(ih\,1080),${HDR_CHAIN}`);
    expect(HDR_CHAIN).toContain('tonemap=tonemap=hable');
    expect(args.slice(args.indexOf('-colorspace'), args.indexOf('-colorspace') + 6)).toEqual(['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709']);
  });

  it('falls back to the colorspace filter when zscale is missing', () => {
    const args = argsFor(hlg, { zscale: false });
    expect(args[args.indexOf('-vf') + 1]).toBe(String.raw`scale=-2:min(ih\,1080),${HDR_FALLBACK_CHAIN}`);
    expect(args.join(' ')).not.toContain('zscale');
  });

  it('tone-maps before the GPU upload when a hardware encoder is in use, and still tags the result', () => {
    const vaapi = argsFor(hlg, { hardware: 'vaapi' });
    expect(vaapi[vaapi.indexOf('-vf') + 1]).toBe(String.raw`scale=-2:min(ih\,1080),${HDR_CHAIN},format=nv12,hwupload`);
    expect(vaapi).toContain('h264_vaapi');
    const qsv = argsFor(hlg, { hardware: 'qsv', zscale: false });
    expect(qsv[qsv.indexOf('-vf') + 1]).toBe(String.raw`scale=-2:min(ih\,1080),${HDR_FALLBACK_CHAIN},format=nv12`);
    for (const args of [vaapi, qsv]) {
      expect(args.slice(args.indexOf('-colorspace'), args.indexOf('-colorspace') + 6)).toEqual(['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709']);
    }
  });

  it('leaves the conversion to the LUT when one is set', () => {
    const args = argsFor(hlg, { config: config({ lut: '/import/hlg.cube' }) });
    expect(args[args.indexOf('-vf') + 1]).not.toContain('tonemap');
    expect(args).not.toContain('-color_trc');
  });
});

describe('ffmpegArgs: the compatible preset', () => {
  const compat = { config: config({ preset: 'compatible' }) };

  it('repackages H.264 and AAC without re-encoding', () => {
    expect(argsFor(infoOf(), compat)).toEqual([...HEAD, '-i', '/in/C0001.MP4', ...MAPS, '-c', 'copy', ...TAIL]);
  });

  it('copies the video and transcodes AC-3 audio to AAC (an AVCHD .MTS)', () => {
    const args = argsFor(infoOf({ audio: { codec_name: 'ac3' } }), compat);
    expect(args.slice(args.indexOf('-c:v'))).toEqual(['-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', ...TAIL]);
  });

  it('encodes full resolution at a constant frame rate when the video cannot be copied', () => {
    const args = argsFor(infoOf({ video: { codec_name: 'mjpeg', pix_fmt: 'yuvj422p', r_frame_rate: '16/1', avg_frame_rate: '16/1' }, audio: { codec_name: 'pcm_s16le', channels: 1 } }), compat);
    expect(args).toEqual([
      ...HEAD, '-i', '/in/C0001.MP4', ...MAPS,
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', '16/1',
      '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
      ...TAIL,
    ]);
    expect(args).not.toContain('-vf');
  });

  it.each([
    ['10-bit HEVC', { codec_name: 'hevc', pix_fmt: 'yuv420p10le' }],
    ['variable-rate H.264', { r_frame_rate: '60/1', avg_frame_rate: '29600/1000' }],
    ['HDR H.264', { color_transfer: 'smpte2084' }],
    ['4:2:2 H.264', { pix_fmt: 'yuv422p' }],
  ])('does not copy %s', (_name, video) => {
    expect(canCopyVideo(infoOf({ video }))).toBe(false);
    expect(argsFor(infoOf({ video }), compat)).toContain('libx264');
  });
});

describe('ffmpegArgs: hardware encoding', () => {
  it('uploads to the GPU after the software filters for VAAPI', () => {
    const args = argsFor(infoOf(), { hardware: 'vaapi' });
    expect(args.slice(args.indexOf('-vaapi_device'), args.indexOf('-vaapi_device') + 2)).toEqual(['-vaapi_device', RENDER_NODE]);
    expect(args.slice(args.indexOf('-c:v'), args.indexOf('-c:v') + 6)).toEqual(['-c:v', 'h264_vaapi', '-qp', '23', '-vf', String.raw`scale=-2:min(ih\,1080),format=nv12,hwupload`]);
    expect(args).not.toContain('libx264');
  });

  it('encodes with Quick Sync for QSV', () => {
    const args = argsFor(infoOf(), { hardware: 'qsv' });
    expect(args.slice(args.indexOf('-c:v'), args.indexOf('-c:v') + 4)).toEqual(['-c:v', 'h264_qsv', '-global_quality', '23']);
    expect(args).not.toContain('-vaapi_device');
  });

  it('uses no GPU when the video is only copied', () => {
    const args = argsFor(infoOf(), { hardware: 'vaapi', config: config({ preset: 'compatible' }) });
    expect(args).not.toContain('-vaapi_device');
  });
});

describe('filterPathOf', () => {
  it('escapes a path at both levels of the filtergraph syntax', () => {
    expect(filterPathOf("/a/it's, b;c[1]:d\\e.cube")).toBe(String.raw`/a/it\\\'s\, b\;c\[1\]\\:d\\\\e.cube`);
  });
});

describe('the config schema', () => {
  it('defaults to the balanced 1080p proxy that uses the camera proxy, in software', () => {
    expect(VideoConfigSchema.parse({})).toEqual({ preset: 'proxy', max_height: 1080, quality: 'balanced', use_camera_proxy: true, hardware: 'off' });
  });

  it('describes the LUT as a file field with its extension, for the desktop app\'s file dialog', () => {
    const schema = z.toJSONSchema(VideoConfigSchema, { io: 'input' }) as { properties: Record<string, Record<string, unknown>> };
    expect(schema.properties.lut).toMatchObject({ type: 'string', widget: 'file', extension: LUT_EXTENSION, title: 'LUT (.cube)' });
    expect(LUT_EXTENSION).toBe('.cube');
    // Only the LUT is a file field, and the descriptor changes nothing about what is accepted: a path is a string, as before.
    expect(Object.entries(schema.properties).filter(([, prop]) => prop.widget === 'file').map(([key]) => key)).toEqual(['lut']);
    expect(VideoConfigSchema.parse({ lut: '/luts/film.cube' }).lut).toBe('/luts/film.cube');
    expect(VideoConfigSchema.parse({ lut: String.raw`D:\Luts\film.cube` }).lut).toBe(String.raw`D:\Luts\film.cube`);
  });
});

// --- The transformer, with a fake ffmpeg ----------------------------------------------------------------------

interface Call { cmd: string; args: string[]; opts: StreamOptions }

let dir: string;
let ctx: TestExportContext;
let calls: Call[];
/** What the fake tools answer. */
let answers: { probe: string; filters: string; encoders: string; encode: (call: Call) => Promise<StreamResult> };

const ok: StreamResult = { code: 0, stderrTail: [] };

/** The default encode: writes the output (a copy of the input), reporting progress as ffmpeg does. */
async function copyEncode(call: Call): Promise<StreamResult> {
  const input = call.args[call.args.indexOf('-i') + 1]!;
  await copyFile(input, call.args.at(-1)!);
  for (const line of ['out_time_ms=1000000', 'progress=continue', 'out_time_ms=2000000', 'progress=end']) call.opts.onStdoutLine?.(line);
  return ok;
}

function install(): void {
  setStreamRunner(async (cmd, args, opts = {}) => {
    const call = { cmd, args, opts };
    calls.push(call);
    const lines = (text: string): StreamResult => {
      for (const line of text.split('\n')) opts.onStdoutLine?.(line);
      return ok;
    };
    if (cmd === 'ffprobe') {
      await readFile(args.at(-1)!); // a clip that is not there fails the probe, as ffprobe would
      return lines(answers.probe);
    }
    if (args.includes('-filters')) return lines(answers.filters);
    if (args.includes('-encoders')) return lines(answers.encoders);
    return answers.encode(call);
  });
}

const encodes = (): Call[] => calls.filter((c) => c.cmd === 'ffmpeg' && c.args.includes('-i'));

async function clip(relpath: string, kind: MediaFile['kind'] = 'video', content = 'clip-bytes'): Promise<MediaFile> {
  const file = path.join(dir, 'card', ...relpath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return { path: file, relpath, size: (await stat(file)).size, mtime: 0, kind, fileRowId: 1 };
}

async function run(transformer: Transformer, file: MediaFile): Promise<Array<Partial<MediaFile>>> {
  const out: Array<Partial<MediaFile>> = [];
  for await (const made of transformer.transform([structuredClone(file)], ctx)) out.push(made);
  return out;
}

const make = (given: Record<string, unknown> = {}, type = videoTransformer): Transformer => type.create('video-1', type.config.parse(given));

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-video-'));
  ctx = makeTestContext();
  calls = [];
  answers = {
    probe: probeJson(),
    filters: ' ... zscale V->V Apply resizing\n ... tonemap V->V',
    encoders: ' V....D h264_vaapi  H.264/AVC (VAAPI)',
    encode: copyEncode,
  };
  install();
});

afterEach(async () => {
  setStreamRunner(null);
  vi.unstubAllEnvs();
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

describe('video transformer', () => {
  it('yields the original, then a proxy named after the clip, in the work dir, with the proxy variant', async () => {
    const file = await clip('DCIM/100/C0001.MP4');
    const [original, proxy] = await run(make(), file);
    expect(original!.path).toBe(file.path);
    expect(proxy).toMatchObject({ relpath: file.relpath, variant: 'proxy', kind: 'video' });
    expect(proxy!.path).toBe(derivedPath(ctx, 'video', 'video-1', { relpath: 'DCIM/100/C0001.MP4' }, '.mp4'));
    expect((await stat(proxy!.path!)).size).toBe(proxy!.size);
    expect(encodes()).toHaveLength(1);
    expect(encodes()[0]!.args.at(-1)).toBe(proxy!.path);
  });

  it('puts the proxy of a derived clip under its variant, apart from the original\'s', async () => {
    const file = await clip('DCIM/100/C0001.MP4');
    const [, fromOriginal] = await run(make(), file);
    const [, fromDerived] = await run(make(), { ...file, variant: 'mp4' });
    expect(fromDerived!.path).toBe(derivedPath(ctx, 'video', 'video-1', { relpath: 'DCIM/100/C0001.MP4', variant: 'mp4' }, '.mp4'));
    expect(fromDerived!.path).not.toBe(fromOriginal!.path);
  });

  it('gives the compatible preset the mp4 variant', async () => {
    const [, made] = await run(make({ preset: 'compatible' }), await clip('AVCHD/00001.MTS'));
    expect(made).toMatchObject({ variant: 'mp4' });
    expect(encodes()[0]!.args).toContain('copy');
  });

  it('keeps two clips with one name apart, and two instances apart', async () => {
    const a = await clip('DCIM/100/0001.MP4');
    const b = await clip('DCIM/101/0001.MP4');
    const other = videoTransformer.create('video-2', videoTransformer.config.parse({}));
    const paths = [
      (await run(make(), a))[1]!.path,
      (await run(make(), b))[1]!.path,
      (await run(other, a))[1]!.path,
    ];
    expect(new Set(paths).size).toBe(3);
  });

  it('keeps two sources with one stem in one folder apart, each holding its own bytes', async () => {
    const mov = await clip('DCIM/100/CLIP.MOV', 'video', 'the mov bytes');
    const avi = await clip('DCIM/100/CLIP.AVI', 'video', 'the avi bytes');
    const transformer = make();
    const first = (await run(transformer, mov))[1]!;
    const second = (await run(transformer, avi))[1]!;
    expect(first.path).not.toBe(second.path);
    expect(path.basename(first.path!)).toBe('CLIP.mp4');
    expect(path.basename(second.path!)).toBe('CLIP.mp4');
    expect(await readFile(first.path!, 'utf8')).toBe('the mov bytes');
    expect(await readFile(second.path!, 'utf8')).toBe('the avi bytes');
  });

  it('reports the clip\'s bytes as the encode advances', async () => {
    const file = await clip('DCIM/100/C0001.MP4');
    await run(make(), file);
    const total = ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0);
    expect(total).toBe(file.size);
    expect(ctx.progressCalls.length).toBeGreaterThan(1);
    expect(ctx.progressCalls.every(([, current]) => current === file.relpath)).toBe(true);
  });

  it('probes the duration first and starts ffmpeg with the progress options', async () => {
    await run(make(), await clip('DCIM/100/C0001.MP4'));
    expect(calls[0]!.cmd).toBe('ffprobe');
    expect(calls[0]!.args).toEqual(['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', expect.any(String)]);
    expect(encodes()[0]!.args).toEqual(expect.arrayContaining(['-progress', 'pipe:1', '-nostats']));
  });

  it('does not touch a photo: only the original comes back and no tool runs', async () => {
    const photo = await clip('DCIM/100/IMG_1.JPG', 'photo');
    const out = await run(make(), photo);
    expect(out).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it('lets a failed probe fail the clip', async () => {
    const file = await clip('DCIM/100/C0001.MP4');
    await rm(file.path);
    await expect(run(make(), file)).rejects.toThrow();
  });

  it('turns an ffmpeg failure into an error naming the tool and removes the partial output', async () => {
    answers.encode = async (call) => {
      await writeFile(call.args.at(-1)!, 'half');
      throw new SysError('ffmpeg', call.args, 1, 'Invalid data found');
    };
    const file = await clip('DCIM/100/C0001.MP4');
    const target = derivedPath(ctx, 'video', 'video-1', { relpath: 'DCIM/100/C0001.MP4' }, '.mp4');
    await expect(run(make(), file)).rejects.toThrow('ffmpeg exited with code 1: Invalid data found');
    await expect(stat(target)).rejects.toThrow();
  });

  it('stops ffmpeg on a cancel and removes the half-written file', async () => {
    let written = '';
    answers.encode = async (call) => {
      written = call.args.at(-1)!;
      await writeFile(written, 'half');
      ctx.cancel();
      throw new SysError('ffmpeg', call.args, null, '', 'ffmpeg aborted');
    };
    const file = await clip('DCIM/100/C0001.MP4');
    await expect(run(make(), file)).rejects.toThrow('ffmpeg cancelled');
    expect(written).not.toBe('');
    await expect(stat(written)).rejects.toThrow();
  });

  it('starts nothing for a job already cancelled', async () => {
    const file = await clip('DCIM/100/C0001.MP4');
    ctx.cancel();
    const out = await run(make(), file);
    expect(out).toHaveLength(1);
    expect(calls).toEqual([]);
  });
});

describe('video transformer: RAW video', () => {
  it.each(['A001.braw', 'A001_C002.R3D', 'CLIP.crm', 'DSC_0001.NEV'])('passes %s through without probing, once per job', async (name) => {
    const transformer = make();
    const out = [...(await run(transformer, await clip(`RAW/${name}`))), ...(await run(transformer, await clip(`RAW/second-${name}`)))];
    expect(out).toHaveLength(2);
    expect(calls).toEqual([]);
    expect(ctx.logs.filter((l) => l.includes('RAW video passes through'))).toHaveLength(1);
  });

  it('passes through a .mov whose video ffprobe cannot name (ProRes RAW) without a failure', async () => {
    answers.probe = probeJson({ video: { codec_name: 'unknown', codec_tag_string: 'aprh' } });
    const out = await run(make(), await clip('XEVC/CLIP.MOV'));
    expect(out).toHaveLength(1);
    expect(encodes()).toEqual([]);
    expect(ctx.logs).toEqual([expect.stringContaining('RAW video passes through')]);
  });

  it('counts the clip in the progress even though nothing was encoded', async () => {
    const file = await clip('RAW/A001.braw');
    await run(make(), file);
    expect(ctx.progressCalls).toEqual([[file.size, file.relpath]]);
  });
});

describe('video transformer: the camera proxy', () => {
  async function withCameraProxy(): Promise<MediaFile> {
    const file = await clip('DCIM/100GOPRO/GX010001.MP4');
    await writeFile(path.join(path.dirname(file.path), 'GL010001.LRV'), 'camera-proxy-bytes');
    return { ...file, cameraProxy: 'DCIM/100GOPRO/GL010001.LRV' };
  }

  it('copies the camera proxy as <stem>.mp4 instead of encoding', async () => {
    const [, proxy] = await run(make(), await withCameraProxy());
    expect(path.basename(proxy!.path!)).toBe('GX010001.mp4');
    expect(proxy).toMatchObject({ variant: 'proxy' });
    expect(await readFile(proxy!.path!, 'utf8')).toBe('camera-proxy-bytes');
    expect(calls).toEqual([]);
  });

  it('encodes when use_camera_proxy is off', async () => {
    await run(make({ use_camera_proxy: false }), await withCameraProxy());
    expect(encodes()).toHaveLength(1);
  });

  it('encodes with one log line when the camera proxy is not on disk', async () => {
    const file = await withCameraProxy();
    await rm(path.join(path.dirname(file.path), 'GL010001.LRV'));
    const out = await run(make(), file);
    expect(out).toHaveLength(2);
    expect(encodes()).toHaveLength(1);
    expect(ctx.logs).toEqual([expect.stringMatching(/^info: The camera proxy .*GL010001\.LRV.* is not on disk/)]);
  });

  it('does not use the camera proxy for a compatible MP4, which is full resolution', async () => {
    await run(make({ preset: 'compatible' }), await withCameraProxy());
    expect(encodes()).toHaveLength(1);
  });
});

describe('video transformer: HDR and hardware', () => {
  const hdr = (): string => probeJson({ video: { codec_name: 'hevc', pix_fmt: 'yuv420p10le', color_transfer: 'arib-std-b67' } });

  it('chooses the tone-mapping chain from the probe', async () => {
    answers.probe = hdr();
    await run(make(), await clip('DCIM/100/C0001.MP4'));
    const args = encodes()[0]!.args;
    expect(args[args.indexOf('-vf') + 1]).toContain('tonemap=tonemap=hable');
    expect(calls.some((c) => c.args.includes('-filters'))).toBe(true);
  });

  it('does not look at the filter list for an SDR clip', async () => {
    await run(make(), await clip('DCIM/100/C0001.MP4'));
    expect(calls.some((c) => c.args.includes('-filters'))).toBe(false);
  });

  it('falls back to the colorspace filter with one log line when ffmpeg has no zscale', async () => {
    answers.probe = hdr();
    answers.filters = ' ... tonemap V->V\n ... colorspace V->V';
    const transformer = make();
    await run(transformer, await clip('DCIM/100/C0001.MP4'));
    await run(transformer, await clip('DCIM/100/C0002.MP4'));
    const args = encodes()[0]!.args;
    expect(args[args.indexOf('-vf') + 1]).toContain('colorspace=all=bt709:iall=bt2020');
    expect(ctx.logs.filter((l) => l.includes('no zscale'))).toHaveLength(1);
    expect(calls.filter((c) => c.args.includes('-filters'))).toHaveLength(1);
  });

  it('encodes on the GPU when the render node and the encoder are there', async () => {
    const transformer = make({ hardware: 'vaapi' }, createVideoTransformer({ renderNodeExists: () => Promise.resolve(true), platform: 'linux' }));
    await run(transformer, await clip('DCIM/100/C0001.MP4'));
    expect(encodes()[0]!.args).toContain('h264_vaapi');
    expect(ctx.logs).toEqual([]);
  });

  it('falls back to software with one log line when /dev/dri is not mapped', async () => {
    const transformer = make({ hardware: 'vaapi' }, createVideoTransformer({ renderNodeExists: () => Promise.resolve(false), platform: 'linux' }));
    await run(transformer, await clip('DCIM/100/C0001.MP4'));
    await run(transformer, await clip('DCIM/100/C0002.MP4'));
    expect(encodes().map((c) => c.args.includes('libx264'))).toEqual([true, true]);
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toMatch(/^warn: Hardware encoding \(vaapi\) is not available: .*\/dev\/dri/);
  });

  // VAAPI and QSV are encoders of a Linux render device; the hint about the container is the Linux image's. Whatever the render node
  // says, a worker that is not on Linux takes the software line with its own reason.
  it.each([
    ['win32', 'vaapi', 'Windows'],
    ['win32', 'qsv', 'Windows'],
    ['darwin', 'vaapi', 'macOS'],
  ] as const)('on %s the %s option takes the software fallback with a reason that names %s, never the /dev/dri advice', async (platform, hardware, name) => {
    const transformer = make({ hardware }, createVideoTransformer({ renderNodeExists: () => Promise.resolve(true), platform }));
    await run(transformer, await clip('DCIM/100/C0001.MP4'));
    await run(transformer, await clip('DCIM/100/C0002.MP4'));
    expect(encodes().map((c) => c.args.includes('libx264'))).toEqual([true, true]);
    expect(ctx.logs).toEqual([`warn: Hardware encoding (${hardware}) is not available: VAAPI and QSV need a Linux render device, which ${name} does not have; encoding in software`]);
    expect(ctx.logs.join('')).not.toContain('/dev/dri');
    expect(calls.some((c) => c.args.includes('-encoders'))).toBe(false);
  });

  it('on Linux the render node is still asked, and the container advice is still given', async () => {
    const transformer = make({ hardware: 'qsv' }, createVideoTransformer({ renderNodeExists: () => Promise.resolve(false), platform: 'linux' }));
    await run(transformer, await clip('DCIM/100/C0001.MP4'));
    expect(ctx.logs).toEqual([expect.stringContaining('map /dev/dri into the container')]);
  });

  it('falls back to software when this ffmpeg lacks the encoder', async () => {
    const transformer = make({ hardware: 'qsv' }, createVideoTransformer({ renderNodeExists: () => Promise.resolve(true), platform: 'linux' }));
    await run(transformer, await clip('DCIM/100/C0001.MP4'));
    expect(encodes()[0]!.args).toContain('libx264');
    expect(ctx.logs).toEqual([expect.stringContaining('no h264_qsv')]);
  });
});

describe('video transformer: the config checks', () => {
  let roots: string;
  const settings = {} as never;
  const problems = async (cfg: Record<string, unknown>) => videoTransformer.validate!(videoTransformer.config.parse(cfg), settings);

  beforeEach(async () => {
    roots = path.join(dir, 'import');
    await mkdir(path.join(roots, 'luts'), { recursive: true });
    vi.stubEnv('AIM_ALLOWED_ROOTS', roots);
  });

  it('accepts a .cube file under the allowed roots and no LUT at all', async () => {
    const lut = path.join(roots, 'luts', 'slog3.cube');
    await writeFile(lut, 'LUT_3D_SIZE 2');
    expect(await problems({ lut })).toEqual([]);
    expect(await problems({})).toEqual([]);
    expect(await problems({ lut: ' ' })).toEqual([]);
  });

  it('rejects a LUT outside the allowed roots', async () => {
    const lut = path.join(dir, 'elsewhere.cube');
    await writeFile(lut, 'LUT_3D_SIZE 2');
    expect(await problems({ lut })).toEqual([{ path: 'lut', message: 'Must be under AIM_ALLOWED_ROOTS' }]);
  });

  it('refuses a LUT inside the config folder when any folder is allowed', async () => {
    const configDir = path.join(dir, 'cfg');
    await mkdir(configDir, { recursive: true });
    const lut = path.join(configDir, 'in-config.cube');
    await writeFile(lut, 'LUT_3D_SIZE 2');
    vi.stubEnv('AIM_CONFIG_DIR', configDir);
    for (const stub of ANY_FOLDER_STUBS) {
      stub();
      expect(await problems({ lut })).toEqual([{ path: 'lut', message: 'Must be under AIM_ALLOWED_ROOTS' }]);
      expect(() => make({ lut })).toThrow('lut: Must be under AIM_ALLOWED_ROOTS');
    }
  });

  it('takes a LUT anywhere when any folder is allowed, and a "*" beside an entry is the entry alone', async () => {
    const lut = path.join(dir, 'elsewhere.cube');
    await writeFile(lut, 'LUT_3D_SIZE 2');
    vi.stubEnv('AIM_ALLOWED_ROOTS', '*');
    expect(await problems({ lut })).toEqual([]);
    expect(await problems({ lut: 'luts/a.cube' })).toEqual([{ path: 'lut', message: 'Must be an absolute path' }]);
    // An unset list is any folder in the desktop app, which runs on every system but macOS.
    if (process.platform !== 'darwin') {
      vi.stubEnv('AIM_ALLOWED_ROOTS', '');
      vi.stubEnv('AIM_DESKTOP', '1');
      expect(() => make({ lut })).not.toThrow();
      vi.stubEnv('AIM_DESKTOP', undefined);
    }
    vi.stubEnv('AIM_ALLOWED_ROOTS', `*${path.delimiter}${roots}`);
    expect(await problems({ lut })).toEqual([{ path: 'lut', message: 'Must be under AIM_ALLOWED_ROOTS' }]);
  });

  it('rejects a LUT that is missing, is not a .cube or is not an absolute path', async () => {
    expect(await problems({ lut: path.join(roots, 'luts', 'gone.cube') })).toEqual([{ path: 'lut', message: 'File not found' }]);
    const text = path.join(roots, 'luts', 'a.txt');
    await writeFile(text, 'x');
    expect(await problems({ lut: text })).toEqual([{ path: 'lut', message: 'Must be a .cube file' }]);
    expect(await problems({ lut: 'luts/a.cube' })).toEqual([{ path: 'lut', message: 'Must be an absolute path' }]);
  });

  it('saves a switched-off transform whose LUT file is missing, and tells a switched-on one it is not found', async () => {
    const gone = videoTransformer.config.parse({ lut: path.join(roots, 'luts', 'gone.cube') });
    expect(await videoTransformer.validate!(gone, settings, { enabled: false })).toEqual([]);
    expect(await videoTransformer.validate!(gone, settings, { enabled: true })).toEqual([{ path: 'lut', message: 'File not found' }]);
    // A folder named as the file is "Not a file" only once the transform is switched on.
    const folder = videoTransformer.config.parse({ lut: path.join(roots, 'luts', 'folder.cube') });
    await mkdir(path.join(roots, 'luts', 'folder.cube'));
    expect(await videoTransformer.validate!(folder, settings, { enabled: false })).toEqual([]);
    expect(await videoTransformer.validate!(folder, settings, { enabled: true })).toEqual([{ path: 'lut', message: 'Not a file' }]);
  });

  it('still refuses a LUT of the wrong kind, a relative one and one outside the roots while switched off', async () => {
    const off = { enabled: false };
    const check = (cfg: Record<string, unknown>) => videoTransformer.validate!(videoTransformer.config.parse(cfg), settings, off);
    expect(await check({ lut: path.join(roots, 'luts', 'a.txt') })).toEqual([{ path: 'lut', message: 'Must be a .cube file' }]);
    expect(await check({ lut: 'luts/a.cube' })).toEqual([{ path: 'lut', message: 'Must be an absolute path' }]);
    expect(await check({ lut: path.join(dir, 'elsewhere.cube') })).toEqual([{ path: 'lut', message: 'Must be under AIM_ALLOWED_ROOTS' }]);
    expect(await check({ max_height: 100 })).toEqual([{ path: 'max_height', message: 'Must be at least 240' }]);
  });

  it('rejects a max_height under 240', async () => {
    expect(await problems({ max_height: 239 })).toEqual([{ path: 'max_height', message: 'Must be at least 240' }]);
    expect(await problems({ max_height: 240 })).toEqual([]);
  });

  it('does not make a hardware choice a save-time problem', async () => {
    expect(await problems({ hardware: 'vaapi' })).toEqual([]);
  });

  it('checks the LUT again at create(), so a stored instance cannot escape the roots', async () => {
    const lut = path.join(dir, 'elsewhere.cube');
    await writeFile(lut, 'LUT_3D_SIZE 2');
    expect(() => make({ lut })).toThrow('lut: Must be under AIM_ALLOWED_ROOTS');
    expect(() => make({ max_height: 100 })).toThrow('max_height: Must be at least 240');
  });

  it('does not need the LUT file at create(): the file is checked at save time and again once per job', async () => {
    expect(() => make({ lut: path.join(roots, 'luts', 'later.cube') })).not.toThrow();
  });

  it('fails a clip with a plain sentence, before ffmpeg runs, when the LUT was deleted after the instance was saved', async () => {
    const lut = path.join(roots, 'luts', 'slog3.cube');
    await writeFile(lut, 'LUT_3D_SIZE 2');
    const transformer = make({ lut });
    await rm(lut);
    await expect(run(transformer, await clip('DCIM/100/C0001.MP4'))).rejects.toThrow(`The LUT ${lut} cannot be used: file not found`);
    expect(encodes()).toHaveLength(0);
  });

  it('does not look for the LUT when a compatible clip is only repackaged', async () => {
    const lut = path.join(roots, 'luts', 'slog3.cube');
    await writeFile(lut, 'LUT_3D_SIZE 2');
    const transformer = make({ lut, preset: 'compatible' });
    await rm(lut);
    expect(await run(transformer, await clip('AVCHD/00001.MTS'))).toHaveLength(2);
  });

  it('puts a LUT that passes into the filter chain', async () => {
    const lut = path.join(roots, 'luts', 'slog3.cube');
    await writeFile(lut, 'LUT_3D_SIZE 2');
    await run(make({ lut }), await clip('DCIM/100/C0001.MP4'));
    const args = encodes()[0]!.args;
    expect(args[args.indexOf('-vf') + 1]).toMatch(/^lut3d=file=.+,scale=/);
  });
});

describe('the docs of a switched-off video transform', () => {
  it('say that its LUT file may be missing when it is saved and is checked when it is switched on', async () => {
    const docs = (await readFile(new URL('../../../../docs/operations.md', import.meta.url), 'utf8')).replaceAll(/\s+/g, ' ');
    expect(docs).toContain('A switched-off transform is saved even when its LUT file is missing (the name and place are still checked); the check for the file runs when it is switched on.');
  });
});
