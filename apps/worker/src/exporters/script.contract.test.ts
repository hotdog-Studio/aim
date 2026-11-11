import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaFile } from '@aim/core/plugins';
import { describeExporter } from '../../test/contract/describeExporter.ts';
import type { ExporterFixture } from '../../test/contract/describeExporter.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { scriptExporter } from './script.ts';

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);

/**
 * An idempotent script, as a script author writes one: it remembers the keys it has done (`AIM_IDEMPOTENCY_KEY`) and answers
 * `skipped` for a repeat, and it fails the files listed in `broken.txt` through a per-file line while exit stays 0.
 */
const SCRIPT = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const manifest = JSON.parse(readFileSync(0, 'utf8'));
const key = process.env.AIM_IDEMPOTENCY_KEY;
const done = existsSync('done.json') ? JSON.parse(readFileSync('done.json', 'utf8')) : [];
const broken = existsSync('broken.txt') ? readFileSync('broken.txt', 'utf8').split('\\n') : [];
const repeat = done.includes(key);
if (!repeat) writeFileSync('done.json', JSON.stringify([...done, key]));
for (const f of manifest.files) {
  const line = broken.includes(f.relpath)
    ? { relpath: f.relpath, status: 'failed', error: 'refused ' + f.relpath }
    : { relpath: f.relpath, status: repeat ? 'skipped' : 'done', location: 'contract://' + f.relpath };
  console.log(JSON.stringify(line));
}
`;

async function setup(): Promise<ExporterFixture> {
  const configDir = await mkdtemp(path.join(tmpdir(), 'aim-script-contract-'));
  await mkdir(path.join(configDir, 'scripts'));
  await writeFile(path.join(configDir, 'scripts', 'contract.mjs'), SCRIPT);
  vi.stubEnv('AIM_CONFIG_DIR', configDir);
  const files: MediaFile[] = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'].map((name, i) => ({
    path: `/card/${name}`,
    relpath: `DCIM/100MSDCF/${name}`,
    size: (i + 1) * 100,
    mtime: MTIME,
    kind: 'photo' as const,
    fileRowId: i + 1,
  }));
  const ctx = makeTestContext({ bytesTotal: files.reduce((sum, f) => sum + f.size, 0) });
  return {
    type: scriptExporter,
    config: { script: 'contract.mjs' },
    files,
    ctx,
    teardown: async () => {
      vi.unstubAllEnvs();
      await Promise.all([ctx.cleanup(), rm(configDir, { recursive: true, force: true })]);
    },
    breakFile: (f) => writeFile(path.join(configDir, 'scripts', 'broken.txt'), f.relpath),
  };
}

describeExporter('script', setup, { spawnsChildren: true });

describe('the script contract fixture', () => {
  it('fails only the file it is told to break, with exit 0, and skips them all on a repeat', async () => {
    const fixture = await setup();
    const exporter = scriptExporter.create('contract', scriptExporter.config.parse(fixture.config));
    await fixture.breakFile?.(fixture.files[1]!);
    const run = async () => {
      const out: string[] = [];
      for await (const r of exporter.export(fixture.files, fixture.ctx)) out.push(`${r.status}:${r.location ?? r.error}`);
      return out;
    };
    expect(await run()).toEqual(['done:contract://DCIM/100MSDCF/DSC00001.JPG', 'failed:refused DCIM/100MSDCF/DSC00002.JPG', 'done:contract://DCIM/100MSDCF/DSC00003.JPG']);
    expect(await run()).toEqual(['skipped:contract://DCIM/100MSDCF/DSC00001.JPG', 'failed:refused DCIM/100MSDCF/DSC00002.JPG', 'skipped:contract://DCIM/100MSDCF/DSC00003.JPG']);
    expect(JSON.parse(await readFile(path.join(process.env.AIM_CONFIG_DIR!, 'scripts', 'done.json'), 'utf8'))).toHaveLength(1);
    await fixture.teardown();
  });
});
