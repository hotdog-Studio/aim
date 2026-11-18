import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { describeTransformer } from '../../test/contract/describeTransformer.ts';
import type { TransformerFixture } from '../../test/contract/describeTransformer.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { setStreamRunner } from '../sys.ts';
import { createFocusStackTransformer } from './focus-stack.ts';

/** The tools "work" by writing what the real ones write: one aligned TIFF per picture, then the merge where enfuse is told. */
beforeAll(() => {
  setStreamRunner(async (cmd, args) => {
    if (cmd === 'align_image_stack') {
      const prefix = args[args.indexOf('-a') + 1]!;
      // After `-c 16` and, on the retry, `-t 5`.
      const at = args.indexOf('-c') + 2;
      const inputs = args.slice(args[at] === '-t' ? at + 2 : at);
      await Promise.all(inputs.map((_, i) => writeFile(`${prefix}${String(i).padStart(4, '0')}.tif`, `aligned ${i}`)));
    } else if (cmd === 'enfuse') {
      await writeFile(args[args.indexOf('-o') + 1]!, 'a stub stack');
    }
    return { code: 0, stderrTail: [] };
  });
});

afterAll(() => {
  setStreamRunner(null);
});

const focusStack = createFocusStackTransformer({ exiftoolWrite: async () => undefined, preview: async () => undefined });

async function setup(): Promise<TransformerFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-focus-stack-contract-'));
  const files: MediaFile[] = [];
  for (let i = 0; i < 3; i++) {
    const relpath = `DCIM/100OLYMP/P000${i + 1}.JPG`;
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
      taken: { year: 2026, month: 5, day: 1, hour: 10, minute: 0, second: 7 },
      bracket: { kind: 'focus', index: i + 1, size: 3 },
    });
  }
  const ctx = makeTestContext();
  return {
    type: focusStack,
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

describeTransformer('focus-stack', setup);

// A direct case in this file (the contract's own cases live inside describeTransformer): the fixture is what the contract assumes.
it('sets up one focus bracket of three shots, each a photo on disk', async () => {
  const fixture = await setup();
  try {
    expect(fixture.groups).toBe(true);
    expect(fixture.type.typeId).toBe('focus-stack');
    expect(fixture.files.map((f) => f.bracket?.index)).toEqual([1, 2, 3]);
    expect((await Promise.all(fixture.files.map((f) => stat(f.path)))).every((s) => s.size > 0)).toBe(true);
  } finally {
    await fixture.teardown();
  }
});
