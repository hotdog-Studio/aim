import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaFile } from '@aim/core/plugins';
import { TINY_JPEG } from '../../../../test/helpers/media.ts';
import { describeExporter } from '../../test/contract/describeExporter.ts';
import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { folderExporter } from './folder.ts';

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'];

async function setup(): Promise<ExporterFixture> {
  const dir = await mkdtemp(path.join(tmpdir(), 'aim-contract-card-'));
  const root = await mkdtemp(path.join(tmpdir(), 'aim-contract-root-'));
  const files: MediaFile[] = [];
  for (const [i, name] of NAMES.entries()) {
    const relpath = `DCIM/100MSDCF/${name}`;
    const file = path.join(dir, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.concat([TINY_JPEG, Buffer.alloc(i + 1, i + 1)]));
    await utimes(file, MTIME / 1000, MTIME / 1000);
    files.push({
      path: file,
      relpath,
      size: (await stat(file)).size,
      mtime: MTIME,
      kind: 'photo',
      fileRowId: i + 1,
    });
  }
  const ctx = makeTestContext({ bytesTotal: files.reduce((sum, f) => sum + f.size, 0) });
  return {
    type: folderExporter,
    config: { root, verify: 'stream' },
    files,
    ctx,
    teardown: async () => {
      await Promise.all([
        rm(dir, { recursive: true, force: true }),
        rm(root, { recursive: true, force: true }),
        ctx.cleanup(),
      ]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeExporter('folder', setup);

describe('the folder contract fixture', () => {
  it('builds at least three files of distinct sizes and its teardown leaves no temp dirs', async () => {
    const fixture = await setup();
    const sizes = fixture.files.map((f) => f.size);
    expect(sizes.length).toBeGreaterThanOrEqual(3);
    expect(new Set(sizes).size).toBe(sizes.length);
    const card = path.resolve(fixture.files[0]!.path, '..', '..', '..');
    const { root } = fixture.config as { root: string };
    expect([card, root, fixture.ctx.workDir].map((dir) => existsSync(dir))).toEqual([true, true, true]);

    await fixture.teardown();
    expect([card, root, fixture.ctx.workDir].map((dir) => existsSync(dir))).toEqual([false, false, false]);
  });
});
