import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setupServer } from 'msw/node';
import type { MediaFile } from '@aim/core/plugins';
import { describeExporter } from '../../test/contract/describeExporter.ts';
import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { immichHandlers, immichState } from '../../test/msw/immich.ts';
import { immichExporter } from './immich.ts';

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'];

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterAll(() => server.close());

/** A fresh in-memory Immich per case: the second export finds the first one's uploads. */
async function setup(): Promise<ExporterFixture> {
  const dir = await mkdtemp(path.join(tmpdir(), 'aim-contract-card-'));
  const state = immichState({ apiKey: 'contract-key' });
  server.resetHandlers(...immichHandlers(state));
  const files: MediaFile[] = [];
  for (const [i, name] of NAMES.entries()) {
    const relpath = `DCIM/100MSDCF/${name}`;
    const file = path.join(dir, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.alloc(i + 1, i + 1));
    files.push({ path: file, relpath, size: (await stat(file)).size, mtime: MTIME, kind: 'photo', fileRowId: i + 1 });
  }
  const ctx = makeTestContext({ bytesTotal: files.reduce((sum, f) => sum + f.size, 0) });
  return {
    type: immichExporter,
    config: { url: 'http://immich.test', api_key: 'contract-key', album_template: '{card} import' },
    files,
    ctx,
    teardown: async () => {
      await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
      expect(state.violations).toEqual([]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeExporter('immich', setup);

describe('the immich contract fixture', () => {
  it('builds three files of distinct sizes and its teardown removes the card and finds no stub violation', async () => {
    const fixture = await setup();
    const sizes = fixture.files.map((f) => f.size);
    expect(sizes).toEqual([1, 2, 3]);
    const card = path.resolve(fixture.files[0]!.path, '..', '..', '..');
    expect(await stat(card)).toBeDefined();

    await fixture.teardown();
    await expect(stat(card)).rejects.toThrow();
  });
});
