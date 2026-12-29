import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExporterType, FileResult, MediaFile } from '@aim/core/plugins';
import { describeExporter } from '../../test/contract/describeExporter.ts';
import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { loadDropIns } from './load.ts';
import { PluginRegistry } from './registry.ts';

/** The drop-in fixtures, `slow-exporter.mjs` among them: loaded as the e2e stack's worker loads /config/plugins. */
const PLUGINS = fileURLToPath(new URL('../../test/fixtures/plugins', import.meta.url));
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'];

async function slowExporter(): Promise<ExporterType> {
  const reg = new PluginRegistry();
  await loadDropIns(PLUGINS, reg);
  const type = reg.exporters.get('slow-exporter');
  if (type === undefined) throw new Error('slow-exporter.mjs did not load as a drop-in exporter');
  return type;
}

async function setup(delayMs = 5): Promise<ExporterFixture & { root: string }> {
  const card = await mkdtemp(path.join(tmpdir(), 'aim-slow-card-'));
  const root = await mkdtemp(path.join(tmpdir(), 'aim-slow-root-'));
  const files: MediaFile[] = await Promise.all(
    NAMES.map(async (name, i) => {
      const relpath = `DCIM/100MSDCF/${name}`;
      const file = path.join(card, ...relpath.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, Buffer.alloc(100 + i, i));
      return { path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: i + 1 };
    }),
  );
  const ctx = makeTestContext();
  return {
    type: await slowExporter(),
    config: { root, delay_ms: delayMs },
    files,
    ctx,
    root,
    teardown: async () => {
      await Promise.all([
        rm(card, { recursive: true, force: true }),
        rm(root, { recursive: true, force: true }),
        ctx.cleanup(),
      ]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeExporter('slow-exporter (the e2e drop-in fixture)', () => setup());

describe('the slow-exporter drop-in', () => {
  it('waits delay_ms before each file and copies it to <root>/<relpath>', async () => {
    const fixture = await setup(60);
    try {
      const exporter = fixture.type.create('slow', fixture.type.config.parse(fixture.config));
      const started = Date.now();
      const results: FileResult[] = [];
      for await (const r of exporter.export(fixture.files, fixture.ctx)) results.push(r);
      expect(Date.now() - started).toBeGreaterThanOrEqual(3 * 60);
      expect(results.map((r) => [r.status, path.relative(fixture.root, r.location!)])).toEqual(
        NAMES.map((name) => ['done', path.join('DCIM', '100MSDCF', name)]),
      );
    } finally {
      await fixture.teardown();
    }
  });

  it('ends its wait as soon as the job is cancelled, and copies nothing more', async () => {
    const fixture = await setup(10_000);
    try {
      const exporter = fixture.type.create('slow', fixture.type.config.parse(fixture.config));
      setTimeout(() => fixture.ctx.cancel(), 50);
      const results: FileResult[] = [];
      // Each file waits 10 s, longer than the runner's bound: a cancel that did not end the wait fails the test there.
      for await (const r of exporter.export(fixture.files, fixture.ctx)) results.push(r);
      expect(results).toEqual([]);
      expect(await readdir(fixture.root)).toEqual([]);
    } finally {
      await fixture.teardown();
    }
  });
});
