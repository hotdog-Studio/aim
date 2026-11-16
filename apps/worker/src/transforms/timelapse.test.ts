import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MediaFile, Transformer } from '@aim/core/plugins';
import { resolveGroup } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { writeTinyMp4 } from '../../../../test/helpers/media.ts';
import { endExiftool, getExiftool, readDates } from '../dates.ts';
import { setStreamRunner, SysError } from '../sys.ts';
import type { StreamOptions, StreamResult } from '../sys.ts';
import { formGroups } from './groups.ts';
import { concatList, containerTagsOf, ffmpegArgs, framesOf, scaleFilter, TimelapseConfigSchema, timelapseTransformer } from './timelapse.ts';
import { derivedPath } from './paths.ts';

const config = (given: Record<string, unknown> = {}) => TimelapseConfigSchema.parse(given);

describe('the settings', () => {
  it('defaults to 24 fps, 2160 pixels and 24 frames', () => {
    expect(config()).toEqual({ fps: 24, max_height: 2160, min_frames: 24 });
  });

  it('refuses a frame rate, height or frame count out of range', () => {
    for (const bad of [{ fps: 0 }, { fps: 121 }, { fps: 24.5 }, { max_height: 100 }, { min_frames: 1 }]) {
      expect(TimelapseConfigSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('is the built-in "timelapse" type, grouped by sequence with the automatic gap and 24 files (R538)', () => {
    expect(timelapseTransformer).toMatchObject({ typeId: 'timelapse', displayName: 'Timelapse', pluginKind: 'transformer', groups: { by: 'sequence', min_files: 24 } });
    expect(resolveGroup(timelapseTransformer.groups!)).toEqual({ by: 'sequence', min_files: 24, same_camera: true });
  });
});

describe('the arguments', () => {
  it('lists each frame for one frame period, so ffmpeg makes one video frame per entry', () => {
    expect(concatList(['/in/a.jpg', '/in/b.jpg'], 24)).toBe(
      "ffconcat version 1.0\nfile '/in/a.jpg'\nduration 0.041667\nfile '/in/b.jpg'\nduration 0.041667\n",
    );
  });

  it('writes forward slashes into the list for a Windows target, and a POSIX path as it is, whatever machine builds it', () => {
    expect(concatList([String.raw`C:\in\a.jpg`, String.raw`D:\x y\b.jpg`], 24, 'win32')).toBe(
      "ffconcat version 1.0\nfile 'C:/in/a.jpg'\nduration 0.041667\nfile 'D:/x y/b.jpg'\nduration 0.041667\n",
    );
    expect(concatList([String.raw`/in/a\b.jpg`], 24, 'linux')).toContain(String.raw`file '/in/a\b.jpg'`);
  });

  it('quotes a single quote in a path for the concat demuxer', () => {
    expect(concatList(["/in/it's.jpg"], 25)).toContain(String.raw`file '/in/it'\''s.jpg'`);
  });

  it('scales down to the largest height with an even size, never up', () => {
    expect(scaleFilter(2160)).toBe(String.raw`scale=-2:trunc(min(ih\,2160)/2)*2`);
    expect(scaleFilter(1080)).toContain('min(ih');
  });

  it('builds the encode: concat in, constant frame rate, H.264 yuv420p, no audio, the output last', () => {
    expect(ffmpegArgs('/work/a.txt', '/work/a.mp4', config({ fps: 30, max_height: 1080 }), {}, { platform: 'linux', frames: 45 })).toEqual([
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats',
      '-f', 'concat', '-safe', '0', '-i', '/work/a.txt',
      '-vf', String.raw`scale=-2:trunc(min(ih\,1080)/2)*2,format=yuv420p`,
      '-fps_mode', 'cfr', '-r', '30', '-an',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-movflags', '+faststart', '/work/a.mp4',
    ]);
  });

  it('dates and attributes the container (R688): creation_time, then the camera as QuickTime keys, which needs use_metadata_tags', () => {
    const args = ffmpegArgs('/work/a.txt', '/work/a.mp4', config(), { creation_time: '2026-05-01T10:00:00Z', make: 'Canon', model: 'EOS R5' }, { platform: 'linux' });
    expect(args.slice(-9)).toEqual([
      '-metadata', 'creation_time=2026-05-01T10:00:00Z',
      '-metadata', 'com.apple.quicktime.make=Canon',
      '-metadata', 'com.apple.quicktime.model=EOS R5',
      '-movflags', '+faststart+use_metadata_tags', '/work/a.mp4',
    ]);
    // Without a camera there is nothing for the QuickTime keys: plain +faststart, only the date.
    const dated = ffmpegArgs('/work/a.txt', '/work/a.mp4', config(), { creation_time: '2026-05-01T10:00:00Z' }, { platform: 'linux' });
    expect(dated.slice(-5)).toEqual(['-metadata', 'creation_time=2026-05-01T10:00:00Z', '-movflags', '+faststart', '/work/a.mp4']);
  });
});

// Task 198: measured with the real ffmpeg of each machine (timelapse.lane.test.ts proves the result against it). Only Windows' ffmpeg 9 needs the two
// additions, and the arguments of every other platform are what they always were.
describe('ffmpegArgs: what ffmpeg 9 on Windows needs beyond the Linux arguments', () => {
  const linux = ffmpegArgs('/work/a.txt', '/work/a.mp4', config({ fps: 30, max_height: 1080 }), {}, { platform: 'linux', frames: 45 });
  const vf = (args: string[]): string => args[args.indexOf('-vf') + 1]!;

  it.each(['linux', 'darwin'] as const)('%s: no range conversion and no frame cap, whatever the frame count', (platform) => {
    const args = ffmpegArgs('/work/a.txt', '/work/a.mp4', config({ fps: 30, max_height: 1080 }), {}, { platform, frames: 45 });
    expect(args).toEqual(linux);
    expect(args).not.toContain('-frames:v');
    expect(vf(args)).not.toContain('out_range');
    expect(ffmpegArgs('/work/a.txt', '/work/a.mp4', config(), {}, { platform })).toEqual(ffmpegArgs('/work/a.txt', '/work/a.mp4', config(), {}, { platform, frames: 7 }));
  });

  it('win32: the range is made limited before the pixel format, and the video holds one frame per picture', () => {
    const args = ffmpegArgs('/work/a.txt', '/work/a.mp4', config({ fps: 30, max_height: 1080 }), {}, { platform: 'win32', frames: 45 });
    expect(vf(args)).toBe(String.raw`scale=-2:trunc(min(ih\,1080)/2)*2,scale=out_range=tv,format=yuv420p`);
    expect(args.slice(args.indexOf('-r'), args.indexOf('-an') + 1)).toEqual(['-r', '30', '-frames:v', '45', '-an']);
    // Everything else is the Linux argument list, in the same order: the two additions are the only difference.
    const without = [...args];
    without.splice(without.indexOf('-frames:v'), 2);
    without[without.indexOf('-vf') + 1] = vf(linux);
    expect(without).toEqual(linux);
  });

  it('win32 without a frame count caps nothing (a caller that has none)', () => {
    expect(ffmpegArgs('/work/a.txt', '/work/a.mp4', config(), {}, { platform: 'win32' })).not.toContain('-frames:v');
  });
});

describe('containerTagsOf (R688)', () => {
  const at = (relpath: string, patch: Partial<MediaFile> = {}): MediaFile => shot(relpath, { taken_at: '2026-05-01T10:00:00', camera: 'EOS R5', make: 'Canon', ...patch });

  it("takes the first frame's capture time and camera", () => {
    const frames = [at('D/A.JPG'), at('D/B.JPG', { taken_at: '2026-05-01T10:00:10', camera: 'Other' })];
    expect(containerTagsOf(frames, frames, 'UTC')).toEqual({ creation_time: '2026-05-01T10:00:00Z', make: 'Canon', model: 'EOS R5' });
  });

  it('writes the time from the wall-clock parts when only they are known, and nothing for what is unknown', () => {
    const frame = shot('D/A.JPG', { taken: { year: 2026, month: 5, day: 1, hour: 9, minute: 8, second: 7 } });
    expect(containerTagsOf([frame], [frame], 'UTC')).toEqual({ creation_time: '2026-05-01T09:08:07Z' });
    expect(containerTagsOf([shot('D/A.JPG')], [shot('D/A.JPG')], 'UTC')).toEqual({});
  });

  it('writes the TRUE UTC instant of the first frame, its wall clock read in the worker zone (RX-01; R694 retired)', () => {
    const frames = [at('D/A.JPG'), at('D/B.JPG', { taken_at: '2026-05-01T10:00:10' })];
    // 10:00 on 1 May 2026: BST (UTC+1) in London, EDT (UTC-4) in New York, +12 in Auckland, nothing in UTC.
    expect(containerTagsOf(frames, frames, 'Europe/London').creation_time).toBe('2026-05-01T09:00:00Z');
    expect(containerTagsOf(frames, frames, 'America/New_York').creation_time).toBe('2026-05-01T14:00:00Z');
    expect(containerTagsOf(frames, frames, 'Pacific/Auckland').creation_time).toBe('2026-04-30T22:00:00Z');
    expect(containerTagsOf(frames, frames, 'UTC').creation_time).toBe('2026-05-01T10:00:00Z');
    // In winter London is on GMT and the two readings meet; a DST change is settled by the zone's rules, not a fixed offset.
    const winter = [at('D/A.JPG', { taken_at: '2026-01-15T10:00:00' })];
    expect(containerTagsOf(winter, winter, 'Europe/London').creation_time).toBe('2026-01-15T10:00:00Z');
    expect(containerTagsOf(winter, winter, 'America/New_York').creation_time).toBe('2026-01-15T15:00:00Z');
  });

  it("uses the process zone when the context has no TZ, and reads the 'taken' parts as the wall clock", () => {
    const frame = shot('D/A.JPG', { taken: { year: 2026, month: 5, day: 1, hour: 10, minute: 0, second: 0 } });
    const before = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      expect(containerTagsOf([frame], [frame], undefined).creation_time).toBe('2026-05-01T14:00:00Z');
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("reads back as the first frame's wall clock through AIM's own reader, whatever the zone (RX-01)", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-tl-time-'));
    try {
      for (const tz of ['Europe/London', 'America/New_York', 'Pacific/Auckland', 'UTC']) {
        const frame = at('D/A.JPG');
        const stored = containerTagsOf([frame], [frame], tz).creation_time!;
        const clip = path.join(dir, `clip-${tz.replace('/', '-')}.mp4`);
        await writeTinyMp4(clip);
        // The container holds the UTC instant, zoneless, as ffmpeg's muxer stores a creation_time with a Z.
        await getExiftool().write(clip, { CreateDate: stored.replace('T', ' ').replace('Z', '').replaceAll('-', ':') }, { writeArgs: ['-overwrite_original'] });
        const [read] = await readDates([{ path: clip, mtime: 0 }], { clockOffsetMs: 0, tz });
        expect(read?.taken).toEqual({ year: 2026, month: 5, day: 1, hour: 10, minute: 0, second: 0 });
      }
    } finally {
      await endExiftool();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("fills the camera from the RAW of the first frame's shot when its JPEG carries none (R687)", () => {
    const jpg = at('D/A.JPG', { camera: undefined, make: undefined });
    const raw = at('D/A.NEF', { camera: 'Z 6', make: 'NIKON' });
    expect(containerTagsOf([jpg], [jpg, raw, at('D/B.NEF', { camera: 'Else', make: 'Else' })], 'UTC')).toEqual({ creation_time: '2026-05-01T10:00:00Z', make: 'NIKON', model: 'Z 6' });
  });
});

// --- The frames ------------------------------------------------------------------------------------------

const shot = (relpath: string, patch: Partial<MediaFile> = {}): MediaFile => ({ path: `/card/${relpath}`, relpath, size: 100, mtime: 0, kind: 'photo', fileRowId: 1, ...patch });

describe('framesOf', () => {
  it('takes the pictures ffmpeg decodes, one per stem: the JPEG of a RAW+JPEG pair, never the RAW', () => {
    const files = [shot('D/A.ARW'), shot('D/A.JPG'), shot('D/B.ARW'), shot('D/C.png'), shot('D/C.tif'), shot('D/V.mp4', { kind: 'video' }), shot('D/E.HEIC')];
    expect(framesOf(files).map((f) => f.relpath)).toEqual(['D/A.JPG', 'D/C.png']);
  });

  it('keeps the same stem in two folders apart', () => {
    expect(framesOf([shot('A/1.JPG'), shot('B/1.JPG')]).map((f) => f.relpath)).toEqual(['A/1.JPG', 'B/1.JPG']);
  });
});

// --- The transformer, with a fake ffmpeg -----------------------------------------------------------------

interface Call {
  cmd: string;
  args: string[];
  opts: StreamOptions;
  /** The concat list as it was when ffmpeg ran. */
  list: string;
}

let dir: string;
let ctx: TestExportContext;
let calls: Call[];
let encode: (call: Call) => Promise<StreamResult>;
const ok: StreamResult = { code: 0, stderrTail: [] };

/** The default: ffmpeg writes the MP4 where it is told to. */
async function writeMp4(call: Call): Promise<StreamResult> {
  await writeFile(call.args.at(-1)!, 'mp4 bytes');
  return ok;
}

/** `n` JPEG frames `every` seconds apart in DCIM/100CANON, on disk, as the dates phase leaves them. */
async function frames(n: number, every = 10, ext = 'JPG'): Promise<MediaFile[]> {
  return Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const relpath = `DCIM/100CANON/IMG_${String(i + 1).padStart(4, '0')}.${ext}`;
      const file = path.join(dir, 'card', ...relpath.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `frame ${i}`);
      const at = i * every;
      return {
        path: file,
        relpath,
        size: (await stat(file)).size,
        mtime: 0,
        kind: 'photo' as const,
        fileRowId: 1 + i,
        taken: { year: 2026, month: 5, day: 1, hour: 10, minute: Math.floor(at / 60), second: at % 60 },
        taken_at: `2026-05-01T10:${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`,
        camera: 'EOS R5',
        make: 'Canon',
      };
    }),
  );
}

async function run(transformer: Transformer, group: MediaFile[]): Promise<Array<Partial<MediaFile>>> {
  const out: Array<Partial<MediaFile>> = [];
  for await (const made of transformer.transform(group.map((f) => structuredClone(f)), ctx)) out.push(made);
  return out;
}

const make = (given: Record<string, unknown> = {}, instance = 'tl-1'): Transformer => timelapseTransformer.create(instance, config(given));

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'aim-timelapse-'));
  ctx = makeTestContext();
  calls = [];
  encode = writeMp4;
  setStreamRunner(async (cmd, args, opts = {}) => {
    const list = await readFile(args[args.indexOf('-i') + 1]!, 'utf8').catch(() => '');
    const call = { cmd, args, opts, list };
    calls.push(call);
    return encode(call);
  });
});

afterEach(async () => {
  setStreamRunner(null);
  await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
});

describe('timelapse transformer', () => {
  it('turns 30 interval frames into one MP4 call with a 30-entry concat list at the instance\'s frame rate', async () => {
    const group = await frames(30);
    await run(make({ fps: 24 }), group);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe('ffmpeg');
    const entries = calls[0]!.list.split('\n').filter((l) => l.startsWith('file '));
    expect(entries).toHaveLength(30);
    expect(entries).toEqual(group.map((f) => `file '${f.path.replaceAll('\\', '/')}'`));
    expect(calls[0]!.list.match(/^duration 0\.041667$/gm)).toHaveLength(30);
    // The first frame dates the container and names the camera (R688).
    const tags = { creation_time: '2026-05-01T10:00:00Z', make: 'Canon', model: 'EOS R5' };
    expect(calls[0]!.args).toEqual(ffmpegArgs(calls[0]!.args[calls[0]!.args.indexOf('-i') + 1]!, calls[0]!.args.at(-1)!, config(), tags, { frames: 30 }));
    expect(calls[0]!.args).toContain('creation_time=2026-05-01T10:00:00Z');
  });

  it('yields every original first, then one video named after the first frame, dated at it, with the timelapse variant', async () => {
    const group = await frames(30);
    const out = await run(make(), group);
    expect(out).toHaveLength(31);
    expect(out.slice(0, 30).map((f) => f.path)).toEqual(group.map((f) => f.path));
    const video = out[30]!;
    expect(video).toMatchObject({
      relpath: 'DCIM/100CANON/IMG_0001.timelapse.mp4',
      variant: 'timelapse',
      kind: 'video',
      taken: group[0]!.taken,
      taken_at: group[0]!.taken_at,
    });
    expect(video.path).toBe(derivedPath(ctx, 'timelapse', 'tl-1', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.timelapse.mp4'));
    expect(video.size).toBe('mp4 bytes'.length);
    expect(await readFile(video.path!, 'utf8')).toBe('mp4 bytes');
  });

  it('dates the video at its first frame, even when the group opens with a RAW', async () => {
    const group = await frames(30);
    const raw: MediaFile = { ...group[0]!, relpath: 'DCIM/100CANON/IMG_0000.CR3', path: path.join(dir, 'raw.cr3'), taken_at: '2026-05-01T09:59:59', fileRowId: 99 };
    await writeFile(raw.path, 'raw');
    const out = await run(make(), [raw, ...group]);
    expect(out.at(-1)).toMatchObject({ relpath: 'DCIM/100CANON/IMG_0000.timelapse.mp4', taken_at: group[0]!.taken_at });
    expect(calls[0]!.list.match(/^file /gm)).toHaveLength(30);
  });

  it('leaves a run alone that has fewer decodable frames than min_frames: originals only, no ffmpeg, one log line', async () => {
    const group = await frames(10);
    const transformer = make({ min_frames: 24 });
    expect(await run(transformer, group)).toHaveLength(10);
    expect(await run(transformer, group)).toHaveLength(10);
    expect(calls).toEqual([]);
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toMatch(/under 24, left as it is/);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(2 * group.reduce((sum, f) => sum + f.size, 0));
  });

  it('passes a run through with one log line when a frame path holds a line break, as the panorama does (C4-06)', async () => {
    const group = await frames(30);
    const odd = { ...group[7]!, path: group[7]!.path.replace('IMG_0008', 'IMG_0008\nfile') };
    const withBreak = group.map((f, i) => (i === 7 ? odd : f));
    const transformer = make();
    const out = await run(transformer, withBreak);
    expect(out).toHaveLength(30);
    expect(calls).toEqual([]);
    expect(ctx.logs).toHaveLength(1);
    expect(ctx.logs[0]).toMatch(/line break/);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(withBreak.reduce((sum, f) => sum + f.size, 0));
    // A carriage return is refused the same way, and the rest of the job's groups still run.
    const cr = group.map((f, i) => (i === 3 ? { ...f, path: f.path.replace('IMG_0004', 'IMG_0004\r') } : f));
    expect(await run(transformer, cr)).toHaveLength(30);
    expect(calls).toEqual([]);
    expect(await run(transformer, group)).toHaveLength(31);
    expect(calls).toHaveLength(1);
  });

  it('counts RAW+JPEG pairs once toward min_frames and leaves a RAW-only run alone', async () => {
    const jpegs = await frames(30);
    const pairs = jpegs.flatMap((f) => [f, { ...f, relpath: f.relpath.replace('.JPG', '.CR3'), path: f.path.replace('.JPG', '.CR3') }]);
    expect(framesOf(pairs)).toHaveLength(30);
    const raws = await frames(30, 10, 'CR3');
    // No frame, nothing yielded: the stage leaves every RAW as it is (R570).
    expect(await run(make(), raws)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('yields only the frames it uses and the video: a RAW, a video or a picture it cannot decode is left to the stage (R570)', async () => {
    const group = await frames(30);
    const raw: MediaFile = { ...group[0]!, relpath: 'DCIM/100CANON/IMG_0001.CR3', path: path.join(dir, 'raw.cr3'), fileRowId: 98 };
    const clip: MediaFile = { ...group[1]!, relpath: 'DCIM/100CANON/MVI_0001.MP4', path: path.join(dir, 'clip.mp4'), kind: 'video', fileRowId: 99 };
    const heic: MediaFile = { ...group[2]!, relpath: 'DCIM/100CANON/IMG_0003.HEIC', path: path.join(dir, 'x.heic'), fileRowId: 97 };
    const out = await run(make(), [raw, clip, heic, ...group]);
    expect(out.slice(0, 30).map((f) => f.path)).toEqual(group.map((f) => f.path));
    expect(out).toHaveLength(31);
    expect(out.some((f) => [raw.path, clip.path, heic.path].includes(f.path!))).toBe(false);
  });

  it('forms no group of three stray shots in the first place (the stage’s default of 24 files)', async () => {
    const strays = await frames(3, 400);
    expect(formGroups(strays, resolveGroup(timelapseTransformer.groups!))).toEqual([]);
  });

  it('forms one group of 30 interval frames among stray shots, with the automatic gap', async () => {
    const run30 = await frames(30, 10);
    const stray = (await frames(2, 900)).map((f, i) => ({ ...f, relpath: `DCIM/100CANON/STRAY_${i}.JPG`, taken: { ...f.taken!, hour: 15 } }));
    const groups = formGroups([...stray, ...run30], resolveGroup(timelapseTransformer.groups!));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveLength(30);
  });

  it('reports progress as the video is made, summing to the frames\' size', async () => {
    const group = await frames(30);
    const total = group.reduce((sum, f) => sum + f.size, 0);
    encode = async (call) => {
      for (const line of ['out_time_us=500000', 'progress=continue', 'out_time_us=1250000', 'progress=end']) call.opts.onStdoutLine?.(line);
      return writeMp4(call);
    };
    await run(make(), group);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(total);
    expect(ctx.progressCalls.every(([, current]) => current === group[0]!.relpath)).toBe(true);
    expect(ctx.progressCalls.length).toBeGreaterThan(1);
  });

  it('also counts the members that are no frame, so the whole group\'s input size is reached (ledger 328)', async () => {
    const group = await frames(30);
    const raw: MediaFile = { ...group[0]!, relpath: 'DCIM/100CANON/IMG_0001.CR3', path: path.join(dir, 'raw.cr3'), size: 5000, fileRowId: 98 };
    const clip: MediaFile = { ...group[1]!, relpath: 'DCIM/100CANON/MVI_0001.MP4', path: path.join(dir, 'clip.mp4'), size: 7000, kind: 'video', fileRowId: 99 };
    await Promise.all([writeFile(raw.path, 'raw'), writeFile(clip.path, 'clip')]);
    encode = async (call) => {
      call.opts.onStdoutLine?.('progress=end');
      return writeMp4(call);
    };
    await run(make(), [raw, clip, ...group]);
    expect(ctx.progressCalls.reduce((sum, [bytes]) => sum + bytes, 0)).toBe(12_000 + group.reduce((sum, f) => sum + f.size, 0));
    expect(ctx.progressCalls.filter(([, current]) => current === raw.relpath || current === clip.relpath).map(([bytes]) => bytes)).toEqual([5000, 7000]);
  });

  it('keeps two instances, two folders and two variants of one stem apart', async () => {
    const a = await frames(30);
    const b = a.map((f) => ({ ...f, relpath: f.relpath.replace('100CANON', '101CANON') }));
    const c = a.map((f) => ({ ...f, variant: 'stamped' }));
    const paths = [
      (await run(make(), a)).at(-1)!.path,
      (await run(make(), b)).at(-1)!.path,
      (await run(make({}, 'tl-2'), a)).at(-1)!.path,
      (await run(make(), c)).at(-1)!.path,
    ];
    expect(new Set(paths).size).toBe(4);
    expect(paths[3]).toBe(derivedPath(ctx, 'timelapse', 'tl-1', { relpath: 'DCIM/100CANON/IMG_0001.JPG', variant: 'stamped' }, '.timelapse.mp4'));
  });

  it('removes the half-written video and the list when ffmpeg fails, and says why', async () => {
    encode = async (call) => {
      await writeFile(call.args.at(-1)!, 'half');
      throw new SysError('ffmpeg', call.args, 1, 'Invalid data found when processing input');
    };
    const group = await frames(30);
    await expect(run(make(), group)).rejects.toThrow(/ffmpeg exited with code 1: Invalid data found/);
    const out = derivedPath(ctx, 'timelapse', 'tl-1', { relpath: 'DCIM/100CANON/IMG_0001.JPG' }, '.timelapse.mp4');
    await expect(stat(out)).rejects.toThrow();
    await expect(stat(out.replace(/\.mp4$/, '.txt'))).rejects.toThrow();
  });

  it('fails the run when a frame is gone, without running ffmpeg (the concat demuxer would skip it)', async () => {
    const group = await frames(30);
    await rm(group[7]!.path);
    await expect(run(make(), group)).rejects.toThrow(/ENOENT/);
    expect(calls).toEqual([]);
  });

  it('yields no video after the job was cancelled, and leaves nothing behind', async () => {
    encode = async (call) => {
      await writeFile(call.args.at(-1)!, 'half');
      ctx.cancel();
      throw new SysError('ffmpeg', call.args, null, '', 'ffmpeg aborted');
    };
    const out: Array<Partial<MediaFile>> = [];
    await expect(
      (async () => {
        for await (const made of make().transform((await frames(30)).map((f) => structuredClone(f)), ctx)) out.push(made);
      })(),
    ).rejects.toThrow(/cancelled/);
    expect(out).toHaveLength(30);
    expect(out.every((f) => f.variant === undefined)).toBe(true);
  });

  it('makes no video when the job was cancelled before it started', async () => {
    ctx.cancel();
    expect(await run(make(), await frames(30))).toHaveLength(30);
    expect(calls).toEqual([]);
  });
});
