import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { describeTransformer } from '../../test/contract/describeTransformer.ts';
import type { TransformerFixture } from '../../test/contract/describeTransformer.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { setStreamRunner } from '../sys.ts';
import { videoTransformer } from './video.ts';

const PROBE = JSON.stringify({
  streams: [
    { codec_type: 'video', codec_name: 'h264', codec_tag_string: 'avc1', height: 1080, pix_fmt: 'yuv420p', r_frame_rate: '30/1', avg_frame_rate: '30/1' },
    { codec_type: 'audio', codec_name: 'aac', channels: 2 },
  ],
  format: { duration: '2.0' },
});

/** Tools that "encode" by copying the input to the output path, so the derived file exists on any platform. */
beforeAll(() => {
  setStreamRunner(async (cmd, args, opts = {}) => {
    if (cmd === 'ffprobe') {
      await readFile(args.at(-1)!); // fails for a clip that is gone, as ffprobe does
      for (const line of PROBE.split('\n')) opts.onStdoutLine?.(line);
    } else if (args.includes('-i')) {
      await copyFile(args[args.indexOf('-i') + 1]!, args.at(-1)!);
    }
    return { code: 0, stderrTail: [] };
  });
});

afterAll(() => {
  setStreamRunner(null);
});

async function setup(): Promise<TransformerFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-video-contract-'));
  const files: MediaFile[] = [];
  for (const [i, name] of ['C0001.MP4', 'C0002.MP4'].entries()) {
    const relpath = `PRIVATE/M4ROOT/CLIP/${name}`;
    const file = path.join(dir, 'card', ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `clip ${i}`);
    files.push({ path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'video', fileRowId: i + 1 });
  }
  const ctx = makeTestContext();
  return {
    type: videoTransformer,
    // The camera-made proxy is not on disk here, so the clip is encoded (the copy stands in for ffmpeg).
    config: {},
    files,
    ctx,
    teardown: async () => {
      await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeTransformer('video', setup);

describe('the video contract fixture', () => {
  it('builds two readable video files and a work dir, registers as "video", and its teardown removes them', async () => {
    const fixture = await setup();
    expect(fixture.type.typeId).toBe('video');
    expect(fixture.files.length).toBeGreaterThanOrEqual(2);
    const places = [...fixture.files.map((f) => f.path), fixture.ctx.workDir];
    expect(places.map((p) => existsSync(p))).toEqual(places.map(() => true));

    await fixture.teardown();
    expect(places.map((p) => existsSync(p))).toEqual(places.map(() => false));
  });
});
