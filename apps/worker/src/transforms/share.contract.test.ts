import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { describeTransformer } from '../../test/contract/describeTransformer.ts';
import type { TransformerFixture } from '../../test/contract/describeTransformer.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { srgbJpeg } from '../../test/helpers/share-fixtures.ts';
import { endExiftool } from '../dates.ts';
import { shareTransformer } from './share.ts';

afterAll(async () => {
  await endExiftool();
});

/** Two real JPEGs on a pretend card: sharp and the package's exiftool run for real, on Windows too. */
async function setup(): Promise<TransformerFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-share-contract-'));
  const files: MediaFile[] = [];
  for (const [i, name] of ['IMG_0001.JPG', 'IMG_0002.JPG'].entries()) {
    const relpath = `DCIM/100APPLE/${name}`;
    const file = path.join(dir, 'card', ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, await srgbJpeg(64 + i, 48));
    files.push({ path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: i + 1 });
  }
  const ctx = makeTestContext();
  return {
    type: shareTransformer,
    config: {},
    files,
    ctx,
    teardown: async () => {
      await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeTransformer('share', setup);

// A direct case in this file (the contract's own cases live inside describeTransformer): the fixture is what the contract assumes.
it('sets up two JPEG photos the transform applies to, each on disk', async () => {
  const fixture = await setup();
  try {
    expect(fixture.files.map((f) => [path.extname(f.relpath), f.kind])).toEqual([
      ['.JPG', 'photo'],
      ['.JPG', 'photo'],
    ]);
    expect((await Promise.all(fixture.files.map((f) => stat(f.path)))).every((s) => s.size > 0)).toBe(true);
  } finally {
    await fixture.teardown();
  }
});
