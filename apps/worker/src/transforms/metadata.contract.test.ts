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
import { metadataTransformer } from './metadata.ts';

afterAll(async () => {
  await endExiftool();
});

/** Two real JPEGs on a pretend card: the package's exiftool runs for real, on Windows too. */
async function setup(write: 'sidecar' | 'copy'): Promise<TransformerFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-metadata-contract-'));
  const files: MediaFile[] = [];
  for (const [i, name] of ['IMG_0001.JPG', 'IMG_0002.JPG'].entries()) {
    const relpath = `DCIM/100MSDCF/${name}`;
    const file = path.join(dir, 'card', ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, await srgbJpeg(64 + i, 48));
    files.push({
      path: file,
      relpath,
      size: (await stat(file)).size,
      mtime: 0,
      kind: 'photo',
      fileRowId: i + 1,
      taken: { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: i },
    });
  }
  const ctx = makeTestContext();
  return {
    type: metadataTransformer,
    config: { artist: 'Jane Doe', keywords: ['contract'], write },
    files,
    ctx,
    teardown: async () => {
      await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
    // The sidecar stamp must be seen to hand back sidecars; the copy stamp hands back files.
    expect: write === 'sidecar' ? { sidecars: true } : undefined,
  };
}

describeTransformer('metadata (sidecar)', () => setup('sidecar'));
describeTransformer('metadata (copy)', () => setup('copy'));

// A direct case in this file (the contract's own cases live inside describeTransformer): the fixture is what the contract assumes.
it('sets up two JPEG photos the transform applies to, each on disk, and registers as "metadata"', async () => {
  const fixture = await setup('sidecar');
  try {
    expect(fixture.files.map((f) => [path.extname(f.relpath), f.kind])).toEqual([
      ['.JPG', 'photo'],
      ['.JPG', 'photo'],
    ]);
    expect((await Promise.all(fixture.files.map((f) => stat(f.path)))).every((s) => s.size > 0)).toBe(true);
    expect(fixture.type.typeId).toBe('metadata');
  } finally {
    await fixture.teardown();
  }
});
