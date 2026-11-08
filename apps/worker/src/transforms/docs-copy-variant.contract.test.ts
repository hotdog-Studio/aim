import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { MediaFile } from '@aim/core/plugins';
import { TINY_JPEG } from '../../../../test/helpers/media.ts';
import { describeTransformer } from '../../test/contract/describeTransformer.ts';
import type { TransformerFixture } from '../../test/contract/describeTransformer.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import { linkPluginModules, loadDropIns } from '../plugins/load.ts';
import { PluginRegistry } from '../plugins/registry.ts';

/** The guide the example lives in, and the worker's own packages the example imports (`zod`). */
const GUIDE = fileURLToPath(new URL('../../../../docs/plugins.md', import.meta.url));
const WORKER_MODULES = fileURLToPath(new URL('../../node_modules', import.meta.url));

/** The `copy-variant` example of `docs/plugins.md`, as written there: the one code block that declares that transformer type. */
async function exampleFromGuide(): Promise<string> {
  const guide = await readFile(GUIDE, 'utf8');
  const blocks = [...guide.matchAll(/```js\r?\n([\s\S]*?)```/g)].map((m) => m[1]!);
  const found = blocks.filter((block) => block.includes("typeId: 'copy-variant'"));
  expect(found).toHaveLength(1);
  return found[0]!;
}

/** The example is loaded the way the worker loads `/config/plugins`, so a default export AIM would refuse fails here too. */
async function setup(): Promise<TransformerFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aim-docs-transform-'));
  const plugins = path.join(dir, 'plugins');
  await mkdir(plugins);
  await writeFile(path.join(plugins, 'copy-transform.mjs'), await exampleFromGuide());
  await linkPluginModules(plugins, WORKER_MODULES, () => {});
  const reg = new PluginRegistry();
  await loadDropIns(plugins, reg);
  const type = reg.transformers.get('copy-variant');
  if (type === undefined) throw new Error(`the copy-variant example did not load: ${JSON.stringify(reg.errors)}`);

  const files: MediaFile[] = [];
  for (const [i, name] of ['IMG_0001.JPG', 'IMG_0002.JPG'].entries()) {
    const relpath = `DCIM/100TEST/${name}`;
    const file = path.join(dir, 'card', ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, Buffer.concat([TINY_JPEG, Buffer.alloc(i + 1, i + 1)]));
    files.push({ path: file, relpath, size: (await stat(file)).size, mtime: 0, kind: 'photo', fileRowId: i + 1 });
  }
  const ctx = makeTestContext();
  return {
    type,
    config: {},
    files,
    ctx,
    teardown: async () => {
      await Promise.all([rm(dir, { recursive: true, force: true }), ctx.cleanup()]);
    },
    breakFile: (f) => rm(f.path, { force: true }),
  };
}

describeTransformer('copy-variant (docs/plugins.md)', setup);

describe('the docs example fixture', () => {
  it("loads the guide's block as the copy-variant type, builds two files, and its teardown removes them", async () => {
    const fixture = await setup();
    expect(fixture.type.typeId).toBe('copy-variant');
    expect(fixture.files.length).toBeGreaterThanOrEqual(2);
    const places = [...fixture.files.map((f) => f.path), fixture.ctx.workDir];
    expect(places.map((p) => existsSync(p))).toEqual(places.map(() => true));

    await fixture.teardown();
    expect(places.map((p) => existsSync(p))).toEqual(places.map(() => false));
  });
});
