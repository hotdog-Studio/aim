import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { describeTransformer } from '../../test/contract/describeTransformer.ts';
import type { TransformerFixture } from '../../test/contract/describeTransformer.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { setStreamRunner } from '../sys.ts';
import { createPanoramaTransformer } from './panorama.ts';

/** The tools "work" by writing what the real ones write: a project that joins every neighbour, then the stitched JPEG where hugin_executor is told. */
beforeAll(() => {
  setStreamRunner(async (cmd, args) => {
    const output = args[args.indexOf('-o') + 1]!;
    if (cmd === 'pto_gen') {
      const images = args.slice(2);
      const joins = images.slice(1).flatMap((_, i) => [1, 2].map(() => `c n${i} N${i + 1} x1 y2 X3 Y4 t0`));
      await writeFile(output, ['p f2 w1000 h500 v360 k0', ...images.map((image) => `i w800 h600 n"${image}"`), ...joins].join('\n'));
    } else if (cmd === 'hugin_executor') {
      const prefix = args.find((a) => a.startsWith('--prefix='))!.slice('--prefix='.length);
      await writeFile(`${prefix}.jpg`, 'a stub panorama');
    } else {
      await writeFile(output, await readFile(args.at(-1)!, 'utf8'));
    }
    return { code: 0, stderrTail: [] };
  });
});

afterAll(() => {
  setStreamRunner(null);
});

const panorama = createPanoramaTransformer({ exiftoolWrite: async () => undefined, preview: async () => undefined });

async function setup(): Promise<TransformerFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-panorama-contract-'));
  const files: MediaFile[] = [];
  for (let i = 0; i < 3; i++) {
    const relpath = `DCIM/100CANON/IMG_000${i + 1}.JPG`;
    const file = path.join(dir, 'card', ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `shot ${i}`);
    files.push({
      path: file,
      relpath,
      size: (await stat(file)).size,
      mtime: 0,
      kind: 'photo',
      fileRowId: i + 1,
      taken: { year: 2026, month: 5, day: 1, hour: 10, minute: 0, second: i },
    });
  }
  const ctx = makeTestContext();
  return {
    type: panorama,
    config: {},
    files,
    ctx,
    groups: true,
    teardown: async () => {
      await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeTransformer('panorama', setup);

// A direct case in this file (the contract's own cases live inside describeTransformer): the fixture is what the contract assumes.
it('sets up one sequence of three overlapping pictures a second apart, each a photo on disk', async () => {
  const fixture = await setup();
  try {
    expect(fixture.groups).toBe(true);
    expect(fixture.type.typeId).toBe('panorama');
    expect(fixture.files.map((f) => f.taken?.second)).toEqual([0, 1, 2]);
    expect((await Promise.all(fixture.files.map((f) => stat(f.path)))).every((s) => s.size > 0)).toBe(true);
  } finally {
    await fixture.teardown();
  }
});
