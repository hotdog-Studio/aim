import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { describeTransformer } from '../../test/contract/describeTransformer.ts';
import type { TransformerFixture } from '../../test/contract/describeTransformer.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { setStreamRunner } from '../sys.ts';
import { timelapseTransformer } from './timelapse.ts';

/** ffmpeg "encodes" by reading the frames its concat list names (exit 1 when one is gone, as the real one) and writing a stub MP4. */
beforeAll(() => {
  setStreamRunner(async (cmd, args) => {
    if (cmd === 'ffmpeg') {
      const list = await readFile(args[args.indexOf('-i') + 1]!, 'utf8');
      const frames = [...list.matchAll(/^file '(.+)'$/gm)].map((m) => m[1]!);
      await Promise.all(frames.map((f) => readFile(f)));
      await writeFile(args.at(-1)!, 'a stub mp4');
    }
    return { code: 0, stderrTail: [] };
  });
});

afterAll(() => {
  setStreamRunner(null);
});

async function setup(): Promise<TransformerFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-timelapse-contract-'));
  const files: MediaFile[] = [];
  for (let i = 0; i < 3; i++) {
    const relpath = `DCIM/100CANON/IMG_000${i + 1}.JPG`;
    const file = path.join(dir, 'card', ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `frame ${i}`);
    files.push({ path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: i + 1, taken: { year: 2026, month: 5, day: 1, hour: 10, minute: 0, second: i * 5 } });
  }
  const ctx = makeTestContext();
  return {
    type: timelapseTransformer,
    // Three frames make a run here: the stage's group settings decide what a group is, this is the transformer's own floor.
    config: { min_frames: 2 },
    files,
    ctx,
    groups: true,
    teardown: async () => {
      await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeTransformer('timelapse', setup);

// A direct case in this file (the contract's own cases live inside describeTransformer): the fixture is what the contract assumes.
it('sets up one group of three frames, each a photo on disk', async () => {
  const fixture = await setup();
  try {
    expect(fixture.groups).toBe(true);
    expect(fixture.type.typeId).toBe('timelapse');
    expect(fixture.files.map((f) => f.kind)).toEqual(['photo', 'photo', 'photo']);
    expect((await Promise.all(fixture.files.map((f) => stat(f.path)))).every((s) => s.size > 0)).toBe(true);
  } finally {
    await fixture.teardown();
  }
});
