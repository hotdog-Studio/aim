import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { containerTags, makeFrames, videoFacts } from '../../../../test/helpers/transform-media.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { endExiftool, readDates } from '../dates.ts';
import { commandExists } from '../sys.ts';
import { timelapseTransformer } from './timelapse.ts';
import { derivedPath } from './paths.ts';

/**
 * The timelapse against the real ffmpeg (Debian's 5.1, the image's own). It runs where ffmpeg is (preflight:linux installs it
 * and fails loudly without it) and is skipped on a box without it. Frames are generated in `beforeAll`: nothing is committed.
 */
const HAS_FFMPEG = await commandExists('ffmpeg');

let dir: string;
const contexts: TestExportContext[] = [];

/** The group's files as the dates phase leaves them: photos in DCIM/100CANON, `every` seconds apart. */
async function group(paths: string[], every = 10): Promise<MediaFile[]> {
  return Promise.all(
    paths.map(async (file, i) => ({
      path: file,
      relpath: `DCIM/100CANON/${path.basename(file)}`,
      size: (await stat(file)).size,
      mtime: 0,
      kind: 'photo' as const,
      fileRowId: i + 1,
      taken: { year: 2026, month: 5, day: 1, hour: 10, minute: Math.floor((i * every) / 60), second: (i * every) % 60 },
    })),
  );
}

async function timelapse(files: MediaFile[], config: Record<string, unknown> = {}, tz?: string): Promise<{ video: Partial<MediaFile> | undefined; ctx: TestExportContext }> {
  const ctx = makeTestContext(tz === undefined ? {} : { tz });
  contexts.push(ctx);
  const transformer = timelapseTransformer.create('lane', timelapseTransformer.config.parse(config));
  const made: Array<Partial<MediaFile>> = [];
  for await (const out of transformer.transform(files.map((f) => structuredClone(f)), ctx)) made.push(out);
  return { video: made.find((m) => m.variant === 'timelapse'), ctx };
}

describe.skipIf(!HAS_FFMPEG)('the timelapse transform against the real ffmpeg', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-timelapse-lane-'));
  });

  afterAll(async () => {
    await Promise.all([rm(dir, { recursive: true, force: true }), ...contexts.map((c) => c.cleanup())]);
  });

  it('makes one H.264 MP4 of 30 frames at 24 fps from 30 interval frames', async () => {
    const frames = await group(await makeFrames(path.join(dir, 'thirty'), 30));
    const { video } = await timelapse(frames);
    expect(video).toBeDefined();
    expect(path.extname(video!.path!)).toBe('.mp4');
    expect(await videoFacts(video!.path!)).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', color_range: 'tv', r_frame_rate: '24/1', nb_read_frames: 30, width: 640, height: 480 });
  });

  it('dates the container at the first frame and names its camera (R688)', async () => {
    const frames = (await group(await makeFrames(path.join(dir, 'tags'), 30))).map((f) => ({ ...f, taken_at: '2026-05-01T10:00:00', make: 'Canon', camera: 'EOS R5' }));
    const tags = await containerTags((await timelapse(frames)).video!.path!);
    expect(tags['creation_time']).toMatch(/^2026-05-01T10:00:00/);
    expect(tags['com.apple.quicktime.make']).toBe('Canon');
    expect(tags['com.apple.quicktime.model']).toBe('EOS R5');
  });

  it("stores the first frame's TRUE UTC instant whatever the process zone, and AIM reads it back as the frame's wall clock (RX-01; R694 retired)", async () => {
    // The frame was taken at 10:00 on the camera's wall clock; the worker's TZ decides which instant that is. ffmpeg runs under a
    // different process zone (Tokyo), which must change nothing: the worker writes the instant with a Z.
    const frames = (await group(await makeFrames(path.join(dir, 'zone'), 30))).map((f) => ({ ...f, taken_at: '2026-05-01T10:00:00' }));
    const before = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
    try {
      for (const [tz, utc] of [['America/New_York', '14:00:00'], ['Europe/London', '09:00:00'], ['UTC', '10:00:00']] as const) {
        const { video } = await timelapse(frames, {}, tz);
        const tags = await containerTags(video!.path!);
        expect(tags['creation_time']).toMatch(new RegExp(`^2026-05-01T${utc}`));
        const [read] = await readDates([{ path: video!.path!, mtime: 0 }], { clockOffsetMs: 0, tz });
        expect(read?.taken).toMatchObject({ year: 2026, month: 5, day: 1, hour: 10, minute: 0, second: 0 });
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
      await endExiftool();
    }
  });

  it('follows the frame rate, one video frame per picture', async () => {
    const frames = await group(await makeFrames(path.join(dir, 'fps'), 45));
    const { video } = await timelapse(frames, { fps: 30 });
    expect(await videoFacts(video!.path!)).toMatchObject({ r_frame_rate: '30/1', nb_read_frames: 45, color_range: 'tv' });
  });

  it('scales frames taller than max_height down, to an even size, and never scales up', async () => {
    const frames = await group(await makeFrames(path.join(dir, 'odd'), 30, { width: 641, height: 479 }));
    const odd = await videoFacts((await timelapse(frames)).video!.path!);
    expect([odd.width % 2, odd.height % 2]).toEqual([0, 0]);
    expect(odd.height).toBeLessThanOrEqual(480);
    const small = await videoFacts((await timelapse(frames, { max_height: 240 })).video!.path!);
    expect(small.height).toBe(240);
    expect(small.width % 2).toBe(0);
  });

  it('counts the JPEG of a RAW+JPEG pair once and ignores the RAW', async () => {
    const frames = await group(await makeFrames(path.join(dir, 'pairs'), 30));
    const raws = frames.map((f) => ({ ...f, relpath: f.relpath.replace('.JPG', '.CR3'), path: f.path.replace('.JPG', '.CR3'), fileRowId: f.fileRowId + 100 }));
    const { video } = await timelapse([...frames, ...raws]);
    expect((await videoFacts(video!.path!)).nb_read_frames).toBe(30);
  });

  it('reads frames from a folder whose name has spaces and a quote in it', async () => {
    const frames = await group(await makeFrames(path.join(dir, "it's a card"), 30));
    const { video } = await timelapse(frames);
    expect((await videoFacts(video!.path!)).nb_read_frames).toBe(30);
  });

  // Task 198: the concat list and ffmpeg's own argument for the frames' folder, with letters outside ASCII and a path past the 260 characters of MAX_PATH.
  it('reads frames from a folder with non-ASCII letters whose path runs past 260 characters', async () => {
    const deep = path.join(dir, 'Ünï cödé 日本', ...Array.from({ length: 6 }, (_, i) => `${i}-${'long folder name '.repeat(3).trim()}`));
    expect(deep.length).toBeGreaterThan(260);
    const frames = await group(await makeFrames(deep, 30));
    const { video } = await timelapse(frames);
    expect((await videoFacts(video!.path!)).nb_read_frames).toBe(30);
  });

  it('leaves a run below min_frames alone: no video, the frames come back', async () => {
    const frames = await group(await makeFrames(path.join(dir, 'few'), 10));
    const { video, ctx } = await timelapse(frames);
    expect(video).toBeUndefined();
    expect(ctx.logs.some((l) => l.includes('left as it is'))).toBe(true);
  });

  it('fails when a frame is gone, and leaves no video (ffmpeg\'s concat demuxer alone would skip it and exit 0)', async () => {
    const paths = await makeFrames(path.join(dir, 'broken'), 30);
    const frames = await group(paths);
    await rm(paths[3]!, { force: true });
    const ctx = makeTestContext();
    contexts.push(ctx);
    const transformer = timelapseTransformer.create('lane', timelapseTransformer.config.parse({}));
    await expect(
      (async () => {
        for await (const out of transformer.transform(frames, ctx)) void out;
      })(),
    ).rejects.toThrow(/ENOENT|no such file/i);
    await expect(stat(derivedPath(ctx, 'timelapse', 'lane', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.timelapse.mp4'))).rejects.toThrow();
  });
});
