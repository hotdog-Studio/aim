import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { TINY_JPEG } from '../../../../test/helpers/media.ts';
import { describeTransformer } from '../../test/contract/describeTransformer.ts';
import type { TransformerFixture } from '../../test/contract/describeTransformer.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { createPreviewJpegTransformer } from './preview-jpeg.ts';

/**
 * The previews come from a fake (the sources are no real RAWs): every "RAW" holds a 1x1 JPEG as its preview, and reading
 * one that is gone fails as exiftool's does. The long edge is lowered to 1 so the 1x1 preview is used.
 */
const type = createPreviewJpegTransformer({
  previews: {
    list: async (src) => {
      await readFile(src); // rejects for a source that is gone
      return [{ tag: 'PreviewImage', bytes: TINY_JPEG.length }];
    },
    extract: async (_tag, _src, dest) => {
      await writeFile(dest, TINY_JPEG);
      return true;
    },
  },
  orientationOf: () => Promise.resolve(undefined),
  exiftoolWrite: () => Promise.resolve(),
});

async function setup(): Promise<TransformerFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-preview-jpeg-contract-'));
  const files: MediaFile[] = [];
  for (const [i, name] of ['DSC00001.ARW', 'DSC00002.ARW'].entries()) {
    const relpath = `DCIM/100MSDCF/${name}`;
    const file = path.join(dir, 'card', ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `raw ${i}`);
    files.push({ path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: i + 1 });
  }
  const ctx = makeTestContext();
  return {
    type,
    config: { min_long_edge: 1 },
    files,
    ctx,
    teardown: async () => {
      await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeTransformer('preview-jpeg', setup);

// A direct case in this file (the contract's own cases live inside describeTransformer): the fixture is what the contract assumes.
it('sets up two RAW photos the transform applies to, each on disk', async () => {
  const fixture = await setup();
  try {
    expect(fixture.files.map((f) => [path.extname(f.relpath), f.kind])).toEqual([
      ['.ARW', 'photo'],
      ['.ARW', 'photo'],
    ]);
    expect((await Promise.all(fixture.files.map((f) => stat(f.path)))).every((s) => s.size > 0)).toBe(true);
    expect(fixture.type.typeId).toBe('preview-jpeg');
  } finally {
    await fixture.teardown();
  }
});
