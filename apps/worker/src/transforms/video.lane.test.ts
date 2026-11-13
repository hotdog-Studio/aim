import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { ffprobe, makeClips, videoPacketSizes, writeIdentityLut } from '../../../../test/helpers/transform-media.ts';
import type { ClipName, Probed } from '../../../../test/helpers/transform-media.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { commandExists } from '../sys.ts';
import { videoTransformer } from './video.ts';

/**
 * The video transform against the real ffmpeg and ffprobe, over clips the lane generates (R534, R535). It runs where the
 * tools are (preflight:linux installs them and fails loudly without them) and is skipped on a box without ffmpeg.
 */
const HAS_FFMPEG = (await commandExists('ffmpeg')) && (await commandExists('ffprobe'));

/** Generating and encoding take seconds each; the default 5 s would flake. */
const SLOW = 180_000;

describe.skipIf(!HAS_FFMPEG)('the video transform against the real ffmpeg', { timeout: SLOW }, () => {
  let dir: string;
  let clips: Record<ClipName, string>;
  let ctx: TestExportContext;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-video-lane-'));
    clips = await makeClips(path.join(dir, 'card'));
    ctx = makeTestContext();
  }, SLOW);

  afterAll(async () => {
    await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
  });

  /** Runs the transform over a generated clip and probes the MP4 it derives. */
  async function derive(name: ClipName, config: Record<string, unknown>): Promise<{ file: MediaFile; mp4: Probed; derived: Partial<MediaFile>; path: string }> {
    const source = clips[name];
    const file: MediaFile = { path: source, relpath: `DCIM/100/${path.basename(source)}`, size: (await stat(source)).size, mtime: 0, kind: 'video', fileRowId: 1 };
    const transformer = videoTransformer.create(`lane-${name}`, videoTransformer.config.parse(config));
    const out: Array<Partial<MediaFile>> = [];
    for await (const made of transformer.transform([structuredClone(file)], ctx)) out.push(made);
    expect(out).toHaveLength(2);
    const derived = out[1]!;
    expect(path.extname(derived.path!)).toBe('.mp4');
    return { file, mp4: await ffprobe(derived.path!), derived, path: derived.path! };
  }

  const videoOf = (p: Probed) => p.streams.find((s) => s.codec_type === 'video')!;
  const audioOf = (p: Probed) => p.streams.find((s) => s.codec_type === 'audio')!;
  /** The clip's rate is constant: the nominal and the average agree. */
  const isConstantRate = (p: Probed): boolean => videoOf(p).r_frame_rate === videoOf(p).avg_frame_rate;

  describe('the proxy preset at 480 px', () => {
    const proxy = { preset: 'proxy', max_height: 480, quality: 'small' };

    it('turns an H.264 clip into an H.264 and AAC MP4 of the right height, rate and channels', async () => {
      const { mp4, derived } = await derive('h264', proxy);
      expect(derived.variant).toBe('proxy');
      expect(mp4.format.format_name).toContain('mp4');
      expect(videoOf(mp4)).toMatchObject({ codec_name: 'h264', height: 480, r_frame_rate: '30/1', pix_fmt: 'yuv420p' });
      expect(audioOf(mp4)).toMatchObject({ codec_name: 'aac', channels: 2 });
    });

    it('turns 10-bit HEVC into 8-bit H.264', async () => {
      const { mp4 } = await derive('hevc10', proxy);
      expect(videoOf(mp4)).toMatchObject({ codec_name: 'h264', height: 480, pix_fmt: 'yuv420p' });
    });

    it('tone-maps HLG to SDR Rec.709', async () => {
      const { mp4 } = await derive('hlg', proxy);
      expect(videoOf(mp4)).toMatchObject({ codec_name: 'h264', height: 480, pix_fmt: 'yuv420p', color_transfer: 'bt709' });
    });

    it('gives a variable-frame-rate clip a constant rate', async () => {
      const source = await ffprobe(clips.vfr);
      expect(isConstantRate(source)).toBe(false);
      const { mp4 } = await derive('vfr', proxy);
      expect(isConstantRate(mp4)).toBe(true);
      expect(videoOf(mp4).height).toBe(480);
    });

    it('keeps the timecode', async () => {
      const { mp4 } = await derive('timecode', proxy);
      const tags = mp4.streams.map((s) => s.tags?.timecode);
      expect(tags).toContain('01:02:03:04');
    });

    it('never scales a clip up', async () => {
      const { mp4 } = await derive('mjpeg', { ...proxy, max_height: 1080 });
      expect(videoOf(mp4).height).toBe(480);
    });

    it('applies a LUT whose path needs filtergraph escaping', async () => {
      // The characters the filtergraph syntax treats specially: a Windows folder cannot hold the colon, but its drive letter and backslashes are already in the path.
      const lut = path.join(dir, process.platform === 'win32' ? "import, it's;[here]" : "import, it's:here", 'identity.cube');
      await writeIdentityLut(lut);
      vi.stubEnv('AIM_ALLOWED_ROOTS', dir);
      try {
        const { mp4 } = await derive('h264', { ...proxy, lut });
        expect(videoOf(mp4)).toMatchObject({ codec_name: 'h264', height: 480 });
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('the compatible preset', () => {
    const compatible = { preset: 'compatible' };

    it('repackages an H.264 and AAC clip without re-encoding it', async () => {
      const { mp4, derived, path: out } = await derive('h264', compatible);
      expect(derived.variant).toBe('mp4');
      expect(videoOf(mp4)).toMatchObject({ codec_name: 'h264', height: 720 });
      expect(audioOf(mp4)).toMatchObject({ codec_name: 'aac', channels: 2 });
      expect(await videoPacketSizes(out)).toEqual(await videoPacketSizes(clips.h264));
    });

    it('copies the video of an AVCHD .MTS and transcodes its AC-3 audio to AAC', async () => {
      const { mp4, path: out } = await derive('avchd', compatible);
      expect(videoOf(mp4)).toMatchObject({ codec_name: 'h264', height: 720, r_frame_rate: '25/1' });
      expect(audioOf(mp4)).toMatchObject({ codec_name: 'aac', channels: 2 });
      // Copied, not re-encoded: the same frames at the same sizes (the MP4 container drops a few bytes of stream headers).
      const [copied, source] = [await videoPacketSizes(out), await videoPacketSizes(clips.avchd)];
      expect(copied).toHaveLength(source.length);
      const total = (sizes: number[]): number => sizes.reduce((sum, size) => sum + size, 0);
      expect(total(copied) / total(source)).toBeCloseTo(1, 2);
    });

    it('turns the 3DS Motion-JPEG AVI into a full-size H.264 MP4 with its mono sound', async () => {
      const { mp4 } = await derive('mjpeg', compatible);
      expect(videoOf(mp4)).toMatchObject({ codec_name: 'h264', height: 480, r_frame_rate: '16/1' });
      expect(audioOf(mp4)).toMatchObject({ codec_name: 'aac', channels: 1 });
    });

    it('encodes a variable-frame-rate clip at a constant rate and full resolution', async () => {
      const { mp4 } = await derive('vfr', compatible);
      expect(isConstantRate(mp4)).toBe(true);
      expect(videoOf(mp4).height).toBe(720);
    });

    it('re-encodes 10-bit HEVC to 8-bit H.264', async () => {
      const { mp4 } = await derive('hevc10', compatible);
      expect(videoOf(mp4)).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', height: 720 });
    });

    it('keeps the timecode', async () => {
      const { mp4 } = await derive('timecode', compatible);
      expect(mp4.streams.map((s) => s.tags?.timecode)).toContain('01:02:03:04');
    });
  });
});
