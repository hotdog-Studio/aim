import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaFile } from '@aim/core/plugins';
import { describeExporter } from '../../test/contract/describeExporter.ts';
import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { manifestExporter } from './manifest.ts';

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);

/**
 * A temp folder as the root (and as the only allowed root), three files. No `breakFile`: a manifest lists all of a job's files or
 * none, so it has no per-file failure path (R593).
 */
async function setup(): Promise<ExporterFixture & { root: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'aim-manifest-contract-'));
  vi.stubEnv('AIM_ALLOWED_ROOTS', root);
  const files: MediaFile[] = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'].map((name, i) => ({
    path: `/card/${name}`,
    relpath: `DCIM/100MSDCF/${name}`,
    size: (i + 1) * 100,
    mtime: MTIME,
    taken_at: '2026-10-23T14:30:12',
    kind: 'photo' as const,
    fileRowId: i + 1,
  }));
  const ctx = makeTestContext({ bytesTotal: files.reduce((sum, f) => sum + f.size, 0) });
  return {
    type: manifestExporter,
    config: { root, format: 'both' },
    files,
    ctx,
    root,
    teardown: async () => {
      await ctx.cleanup();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describeExporter('manifest', setup);

describe('the manifest contract fixture', () => {
  it('writes the JSON and the CSV once, then skips every file of the same job at the JSON path (R559)', async () => {
    const fixture = await setup();
    const exporter = manifestExporter.create('contract', manifestExporter.config.parse(fixture.config));
    const run = async () => {
      const out: string[] = [];
      for await (const r of exporter.export(fixture.files, fixture.ctx)) out.push(`${r.status}:${path.basename(r.location ?? '')}`);
      return out;
    };
    const name = '2026-10-23 TEST job-1.json';
    expect(await run()).toEqual(fixture.files.map(() => `done:${name}`));
    expect(await run()).toEqual(fixture.files.map(() => `skipped:${name}`));
    expect((await readdir(fixture.root)).sort()).toEqual(['2026-10-23 TEST job-1.csv', name]);
    await fixture.teardown();
  });
});
