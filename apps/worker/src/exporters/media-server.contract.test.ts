import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setupServer } from 'msw/node';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { describeExporter } from '../../test/contract/describeExporter.ts';
import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { fakeEmbyFamily } from '../../test/msw/media-server.ts';
import { mediaServerExporter } from './media-server.ts';

const BASE = 'http://jellyfin.contract.test:8096';
const KEY = 'contract-key';
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const NAMES = ['C0001.MP4', 'C0002.MP4', 'C0003.MP4'];

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterAll(() => server.close());

/** Three videos on a temp card, copied into a temp root, with a fake Jellyfin answering the rescan. */
async function setup(): Promise<ExporterFixture & { root: string; card: string; ctx: TestExportContext }> {
  const card = await mkdtemp(path.join(tmpdir(), 'aim-media-contract-card-'));
  const root = await mkdtemp(path.join(tmpdir(), 'aim-media-contract-root-'));
  const files: MediaFile[] = [];
  for (const [i, name] of NAMES.entries()) {
    const relpath = `PRIVATE/M4ROOT/CLIP/${name}`;
    const file = path.join(card, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.alloc(100 + i, i + 1));
    await utimes(file, MTIME / 1000, MTIME / 1000);
    files.push({ path: file, relpath, size: (await stat(file)).size, mtime: MTIME, kind: 'video', fileRowId: i + 1 });
  }
  server.resetHandlers(...fakeEmbyFamily(BASE, 'jellyfin', { key: KEY, libraries: [{ id: 'lib1', name: 'Home videos' }] }).handlers);
  const ctx = makeTestContext({ bytesTotal: files.reduce((sum, f) => sum + f.size, 0) });
  return {
    type: mediaServerExporter,
    config: { server: 'jellyfin', url: BASE, api_key: KEY, library: 'lib1', root, verify: 'stream' },
    files,
    ctx,
    root,
    card,
    teardown: async () => {
      server.resetHandlers();
      await Promise.all([rm(card, { recursive: true, force: true }), rm(root, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeExporter('media-server', setup);

describe('the media-server contract fixture', () => {
  it('copies into the temp root, then skips every file on a second export with the rescan still answered, and leaves no temp dirs (R559)', async () => {
    const fixture = await setup();
    const exporter = mediaServerExporter.create('contract', mediaServerExporter.config.parse(fixture.config));
    const run = async (): Promise<FileResult[]> => {
      const out: FileResult[] = [];
      for await (const r of exporter.export(fixture.files, fixture.ctx)) out.push(r);
      await exporter.afterJob?.(fixture.ctx, out);
      return out;
    };

    const first = await run();
    const second = await run();

    expect(first.map((r) => r.status)).toEqual(['done', 'done', 'done']);
    expect(second.map((r) => r.status)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(second.map((r) => r.location)).toEqual(first.map((r) => r.location));
    expect(first.every((r) => existsSync(r.location!))).toBe(true);
    expect(fixture.ctx.logs).toEqual([]);

    await fixture.teardown();
    expect([fixture.root, fixture.card].map((dir) => existsSync(dir))).toEqual([false, false]);
  });
});
