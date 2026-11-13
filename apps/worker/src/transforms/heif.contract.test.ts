import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { TINY_JPEG } from '../../../../test/helpers/media.ts';
import { describeTransformer } from '../../test/contract/describeTransformer.ts';
import type { TransformerFixture } from '../../test/contract/describeTransformer.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { setStreamRunner } from '../sys.ts';
import { createHeifTransformer } from './heif.ts';
import { RESULT_PREFIX } from './heif-wasm.ts';

/**
 * heif-convert "decodes" by writing a JPEG where it is told to, and so does the built-in decoder's child (AIM's own Node: the .part it
 * is given, then its one result line); exiftool and the colour read are faked (the sources are no HEICs).
 */
beforeAll(() => {
  setStreamRunner(async (cmd, args, opts) => {
    if (cmd === 'heif-convert') {
      await readFile(args.at(-2)!); // fails for a source that is gone, as heif-convert does
      await writeFile(args.at(-1)!, TINY_JPEG);
    } else if (cmd === process.execPath) {
      await readFile(args[2]!); // the child's source argument; fails for a source that is gone
      await writeFile(args[3]!, TINY_JPEG);
      opts?.onStdoutLine?.(`${RESULT_PREFIX}${JSON.stringify({ width: 4, height: 3, images: 1, primary: 1 })}`);
    }
    return { code: 0, stderrTail: [] };
  });
});

afterAll(() => {
  setStreamRunner(null);
});

const fakes = { exiftoolWrite: () => Promise.resolve(), transferOf: () => Promise.resolve(undefined) };
/** The same transform made for two platforms, so the contract holds for the tools and for the built-in decoder on every machine. */
const heifs = { linux: createHeifTransformer(fakes, 'linux'), win32: createHeifTransformer(fakes, 'win32') };

async function setup(heif: ReturnType<typeof createHeifTransformer>): Promise<TransformerFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-heif-contract-'));
  const files: MediaFile[] = [];
  for (const [i, name] of ['IMG_0001.HEIC', 'IMG_0002.HIF'].entries()) {
    const relpath = `DCIM/100APPLE/${name}`;
    const file = path.join(dir, 'card', ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `photo ${i}`);
    files.push({ path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: i + 1 });
  }
  const ctx = makeTestContext();
  return {
    type: heif,
    config: {},
    files,
    ctx,
    teardown: async () => {
      await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeTransformer('heif', () => setup(heifs.linux));
describeTransformer('heif (the built-in decoder)', () => setup(heifs.win32));

// A direct case in this file (the contract's own cases live inside describeTransformer): the fixture is what the contract assumes.
it('sets up two HEIF photos the transform applies to, each on disk', async () => {
  const fixture = await setup(heifs.linux);
  try {
    expect(fixture.files.map((f) => [path.extname(f.relpath), f.kind])).toEqual([
      ['.HEIC', 'photo'],
      ['.HIF', 'photo'],
    ]);
    expect((await Promise.all(fixture.files.map((f) => stat(f.path)))).every((s) => s.size > 0)).toBe(true);
  } finally {
    await fixture.teardown();
  }
});
