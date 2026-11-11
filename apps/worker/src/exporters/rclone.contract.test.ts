import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaFile } from '@aim/core/plugins';
import { TINY_JPEG } from '../../../../test/helpers/media.ts';
import { describeExporter } from '../../test/contract/describeExporter.ts';
import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { freeAddr } from '../../test/helpers/net.ts';
import { Rcd } from '../rclone/rcd.ts';
import { commandExists } from '../sys.ts';
import { rcloneExporter, setRcdProvider } from './rclone.ts';

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'];

describe.skipIf(!(await commandExists('rclone')))('rclone on a local remote', () => {
  let dir: string;
  let rcd: Rcd;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-rclone-contract-'));
    const configPath = path.join(dir, 'rclone.conf');
    await writeFile(configPath, '[local]\ntype = local\n');
    rcd = new Rcd({ configPath, addr: freeAddr });
    setRcdProvider(() => rcd);
  });

  afterAll(async () => {
    setRcdProvider(null);
    await rcd?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  /** Three files of distinct sizes on a fresh card, and a fresh destination under the local remote. */
  async function setup(): Promise<ExporterFixture> {
    const card = await mkdtemp(path.join(dir, 'card-'));
    const root = await mkdtemp(path.join(dir, 'root-'));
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
      type: rcloneExporter,
      config: { remote: 'local', path: root },
      files,
      ctx,
      teardown: async () => {
        await Promise.all([rm(card, { recursive: true, force: true }), rm(root, { recursive: true, force: true }), ctx.cleanup()]);
      },
      breakFile: (f) => rm(f.path, { force: true }),
    };
  }

  describeExporter('rclone', setup, { spawnsChildren: true });
});
