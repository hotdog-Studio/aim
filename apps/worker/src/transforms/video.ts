import { access, copyFile, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ConfigCheckContext, ExportContext, MediaFile, SourceConfigProblem, Transformer, TransformerType } from '@aim/core/plugins';
import { currentPlatform } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { existingSource, sidecarSources } from '../exporters/sidecar-paths.ts';
import { underAllowedFolders } from '../fsdirs.ts';
import { canCopyVideo, ffmpegArgs, isRawVideo, parseProbe, rawExtension, RENDER_NODE } from './video-args.ts';
import type { Hardware, VideoInfo } from './video-args.ts';
import { onceKey, sayOnce } from './say-once.ts';
import { bytesReporter, ffmpegLines, runTool } from './tools.ts';
import { derivedPath } from './paths.ts';

/**
 * The built-in video transform: one type with two presets, run through ffmpeg.
 * `proxy` makes an H.264/AAC copy scaled to `max_height` that keeps the source's timecode, frame
 * rate and audio channel count, so editing software relinks it; `compatible` makes a full-resolution
 * constant-frame-rate MP4 of a file a browser will not play, repackaging without re-encoding what is
 * already H.264 or AAC. HDR sources are tone-mapped to SDR Rec.709, RAW video is left alone, and a
 * camera-made proxy is copied instead of encoding one.
 */

export const VIDEO_TYPE = 'video';

/** The one extension a LUT file may have: the check below and the file field's dialog say the same thing. */
export const LUT_EXTENSION = '.cube';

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
      // A file field: the desktop app opens its file dialog filtered to this extension; a browser shows a text input.
      widget: 'file',
      extension: LUT_EXTENSION,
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
      description: 'Linux only: needs /dev/dri mapped into the container. Falls back to software with one log line when the device or the encoder is missing; on Windows and macOS AIM always encodes in software.',
    }),
});
export type VideoConfig = z.infer<typeof VideoConfigSchema>;

/** The proxy is never smaller than this: a thumbnail is not a proxy. */
export const MIN_PROXY_HEIGHT = 240;

// --- The transformer -------------------------------------------------------------------------------------

/** The things that differ between this machine and the next, injectable so a test needs no GPU. */
export interface VideoDeps {
  /** Whether the GPU's render node is there (the container mapped `/dev/dri`). */
  renderNodeExists(): Promise<boolean>;
  /** The platform the worker runs on: VAAPI and QSV are encoders of a Linux render device, so anywhere else the hardware option takes the software line. */
  platform: Platform;
}

const defaultDeps: VideoDeps = {
  renderNodeExists: () => access(RENDER_NODE).then(() => true, () => false),
  platform: currentPlatform(),
};

/** What a platform is called in a sentence a person reads. */
const PLATFORM_NAMES: Readonly<Record<Platform, string>> = { linux: 'Linux', win32: 'Windows', darwin: 'macOS' };

/** The config as the transformer uses it: an empty LUT field is no LUT. */
function normalised(config: VideoConfig): VideoConfig {
  const lut = config.lut?.trim();
  return { ...config, lut: lut === '' ? undefined : lut };
}

/**
 * Problems with a config that passed the schema that need no disk: the part `create()` checks again, which is synchronous.
 * Whether the LUT file is there is `lutFileProblem`'s, asked by the save-time hook and again once per job before the first encode.
 */
function configProblems(given: VideoConfig): SourceConfigProblem[] {
  const config = normalised(given);
  const problems: SourceConfigProblem[] = [];
  if (config.max_height < MIN_PROXY_HEIGHT) problems.push({ path: 'max_height', message: `Must be at least ${MIN_PROXY_HEIGHT}` });
  const problem = config.lut === undefined ? undefined : lutShapeProblem(config.lut);
  if (problem !== undefined) problems.push({ path: 'lut', message: problem });
  return problems;
}

/** Why `lut` cannot be used by its name and place alone (no disk), or undefined. */
function lutShapeProblem(lut: string): string | undefined {
  if (path.extname(lut).toLowerCase() !== LUT_EXTENSION) return 'Must be a .cube file';
  if (!path.isAbsolute(lut)) return 'Must be an absolute path';
  if (!underAllowedFolders(lut, process.env)) return 'Must be under AIM_ALLOWED_ROOTS';
  return undefined;
}

/** Why the file at `lut` cannot be read as a LUT, or undefined. Asynchronous: the event loop is not held for a slow share. */
async function lutFileProblem(lut: string): Promise<string | undefined> {
  try {
    return (await stat(lut)).isFile() ? undefined : 'Not a file';
  } catch {
    return 'File not found';
  }
}

/**
 * The save-time hook: the disk-free problems, then, when the LUT's name is fine and the transform is switched on, whether its file is
 * there. A switched-off transform is saved with a LUT that is not on this machine; the file is looked for when it is switched on.
 */
async function validate(given: VideoConfig, context: ConfigCheckContext | undefined): Promise<SourceConfigProblem[]> {
  const problems = configProblems(given);
  const { lut } = normalised(given);
  if (lut === undefined || problems.some((p) => p.path === 'lut') || context?.enabled === false) return problems;
  const missing = await lutFileProblem(lut);
  return missing === undefined ? problems : [...problems, { path: 'lut', message: missing }];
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
  /** Fails with a plain sentence when the configured LUT's file is gone (it was there when the instance was saved); asked once per job while it holds. */
  lutReady: (ctx: ExportContext) => Promise<void>;
}

/** Why the GPU encoder cannot be used, or undefined. */
async function whyNoHardware(deps: VideoDeps, encoder: string, ctx: ExportContext): Promise<string | undefined> {
  if (deps.platform !== 'linux') return `VAAPI and QSV need a Linux render device, which ${PLATFORM_NAMES[deps.platform]} does not have`;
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
  sayOnce(job, ctx, onceKey('hardware'), `Hardware encoding (${hardware}) is not available: ${reason}; encoding in software`, 'warn');
  return 'off';
}

/** A job for one instance; a config that fails the save-time checks throws, as `create()` must. */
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
    lutReady: once(async () => {
      const problem = config.lut === undefined ? undefined : await lutFileProblem(config.lut);
      if (problem !== undefined) throw new Error(`The LUT ${config.lut} cannot be used: ${problem.toLowerCase()}`);
    }),
  };
  return job;
}

/** The clip is left as it is: the original flows on, no failure. */
function passThrough(job: Job, file: MediaFile, ctx: ExportContext): undefined {
  sayOnce(job, ctx, onceKey('raw'), `RAW video passes through untouched (ffmpeg cannot decode it): ${file.relpath}`);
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
  // A LUT is only read by an encode; a clip that is repackaged as it is never meets it.
  if (encoding && config.lut !== undefined) await job.lutReady(ctx);
  const hardware = encoding ? await job.hardware(ctx) : 'off';
  const tonemap = info.video.hdr && config.lut === undefined;
  const zscale = tonemap ? await job.zscale(ctx) : true;
  if (!zscale) sayOnce(job, ctx, onceKey('zscale'), 'This ffmpeg has no zscale; HDR clips are converted to Rec.709 without a tone curve (colorspace filter)', 'warn');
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
  const out = derivedPath(ctx, VIDEO_TYPE, job.instanceId, file, '.mp4');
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
    validate: (config, _settings, context) => validate(config, context),
    create: (instanceId, config) => makeTransformer(instanceId, config, deps),
  };
}

export const videoTransformer: VideoTransformerType = createVideoTransformer();
