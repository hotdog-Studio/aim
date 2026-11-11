import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { TINY_JPEG } from '../../../../test/helpers/media.ts';
import { describeExporter } from '../../test/contract/describeExporter.ts';
import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { commandExists } from '../sys.ts';
import { resticExporter } from './restic.ts';

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
/** Restic's cases (init, snapshots) took 18.7 s and 11.6 s in a quiet Linux gate: they keep the 60 s they had. */
const RESTIC_TIMEOUT_MS = 60_000;
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'];

describe.skipIf(!(await commandExists('restic')))('restic on a local repository', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-restic-contract-'));
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  /** Three files of distinct sizes on a fresh card, and a repository of its own that the exporter creates. */
  async function setup(): Promise<ExporterFixture> {
    const card = await mkdtemp(path.join(dir, 'card-'));
    const repository = path.join(await mkdtemp(path.join(dir, 'root-')), 'repo');
    vi.stubEnv('AIM_ALLOWED_ROOTS', dir);
    // restic's cache lives under the config volume (`/config` by default, which an unprivileged lane user cannot create).
    vi.stubEnv('AIM_CONFIG_DIR', await mkdtemp(path.join(dir, 'config-')));
    const files: MediaFile[] = [];
    for (const [i, name] of NAMES.entries()) {
      const relpath = `DCIM/100MSDCF/${name}`;
      const file = path.join(card, ...relpath.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, Buffer.concat([TINY_JPEG, Buffer.alloc(i + 1, i + 1)]));
      await utimes(file, MTIME / 1000, MTIME / 1000);
      files.push({ path: file, relpath, size: (await stat(file)).size, mtime: MTIME, kind: 'photo', fileRowId: i + 1 });
    }
    const ctx = makeTestContext({ bytesTotal: files.reduce((sum, f) => sum + f.size, 0) });
    return {
      type: resticExporter,
      config: { repository, password: 'contract password', init_if_missing: true },
      files,
      ctx,
      teardown: async () => {
        vi.unstubAllEnvs();
        await Promise.all([rm(card, { recursive: true, force: true }), rm(path.dirname(repository), { recursive: true, force: true }), ctx.cleanup()]);
      },
      breakFile: (f) => rm(f.path, { force: true }),
    };
  }

  describeExporter('restic', setup, { spawnsChildren: { timeoutMs: RESTIC_TIMEOUT_MS } });

  it('makes the repository itself, snapshots the files done, and skips them in the next snapshot', async () => {
    const fixture = await setup();
    const exporter = resticExporter.create('direct', resticExporter.config.parse(fixture.config));
    const run = async () => {
      const results: FileResult[] = [];
      for await (const r of exporter.export(fixture.files, fixture.ctx)) results.push(r);
      return results;
    };
    expect(await exporter.validate(fixture.ctx)).toEqual([]);
    const first = await run();
    const second = await run();
    expect(first.map((r) => r.status)).toEqual(['done', 'done', 'done']);
    expect(second.map((r) => r.status)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(second.map((r) => r.location?.split(':')[0])).not.toEqual(first.map((r) => r.location?.split(':')[0]));
    await fixture.teardown();
  }, RESTIC_TIMEOUT_MS);
});
